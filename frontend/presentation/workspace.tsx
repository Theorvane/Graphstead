import * as MD from "../domain/markdown";
import {
  accessFailure,
  citationLink,
  linkAction,
  losesContext,
  unresolvedTitle,
} from "./note-navigation";
import type {
  Annotations,
  Backlink,
  Citation,
  ClientFactory,
  EditorDocument,
  Graph,
  JevPolicy,
  Note,
  NoteSummary,
  Policy,
  Status,
  WikiClient,
} from "../contracts/wiki";
import type { Update } from "../domain/editor-state";
import { isComposing, errorMessage } from "./events";
import React, { useEffect, useRef, useState, useReducer, useMemo } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as Toggle from "@radix-ui/react-toggle-group";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as Toolbar from "@radix-ui/react-toolbar";
import * as Tabs from "@radix-ui/react-tabs";
import * as Switch from "@radix-ui/react-switch";
import { setNonce } from "get-nonce";
setNonce(document.querySelector<HTMLMetaElement>("meta[name=style-nonce]")?.content || "");
import { Blocks } from "./blocks";
import { resetNoteScroll } from "./note-scroll";
import { SidebarResize } from "./sidebar-resize";
import { pageRows } from "./page-tree";
import { DesignSystem } from "./design-system";
import { DEFAULT_PRESET, isPreset } from "./design-system/catalog";
import { createWorkspaceService } from "../application/workspace-service";
import { initialEditorState, editorReducer } from "../domain/editor-state";
import { canClearDirty, emptyHistory, recordEdit } from "../domain/document";
const T = {
  brand: "Graphstead",
  search: "Search",
  filter: "Filter pages",
  new: "New page",
  save: "Save",
  saved: "Saved",
  dirty: "Unsaved",
  saving: "Saving",
  conflict: "Conflict",
  block: "Editor",
  source: "Source",
  split: "Split",
  preview: "Preview",
  connections: "연결",
  toc: "목차",
  automatic: "자동 정리",
  local: "이 기기에서 자동 정리",
  jev: "Jev 제안",
  private: "이 원본의 비공개 내용 전송",
  import: "Import",
  export: "Export",
  close: "Close",
  none: "A little space for your next idea",
};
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
  titleLang = "ko",
  className = "dlg",
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  titleLang?: "en" | "ko";
  className?: string;
  children: React.ReactNode;
}) {
  const previous = useRef(false),
    focus = useRef<HTMLElement | null>(null);
  if (open && !previous.current) focus.current = document.activeElement as HTMLElement | null;
  previous.current = open;
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          lang="ko"
          className={"radix-content " + className}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            focus.current?.focus();
          }}
        >
          <Dialog.Title className="vh" lang={titleLang}>
            {title}
          </Dialog.Title>
          <Dialog.Description className="vh">
            <span lang={titleLang}>{title}</span> 패널. Escape로 닫습니다.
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
  if (!note?.id) return <p className="none">문서를 저장하면 연결이 나타납니다.</p>;
  const connected = (edges: Graph["edges"], endpoint: "source" | "target"): FlowItem[] =>
    edges.flatMap((e) => {
      const n = data.nodes.find((n) => n.id === e[endpoint]);
      return n ? [{ n, kind: e.kind }] : [];
    });
  const lanes: [string, string, FlowItem[]][] = [
    ["in", "들어온 링크", connected(incoming, "source")],
    ["me", "현재 문서", [{ n: { id: note.id, title: note.title } }]],
    ["out", "나간 링크", connected(outgoing, "target")],
  ];
  return (
    <div
      ref={root}
      className={"flow " + (big ? "big" : "mini")}
      aria-label="방향이 있는 연결 그래프"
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
          {!items.length && <p className="none">아직 없음</p>}
        </div>
      ))}
    </div>
  );
}
function Literal({ text, query, enabled }: { text: string; query: string; enabled?: boolean }) {
  let i = enabled && query ? text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()) : -1;
  return i < 0 ? (
    text
  ) : (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + query.length)}</mark>
      {text.slice(i + query.length)}
    </>
  );
}
export function App({ createClient }: { createClient: ClientFactory }) {
  const [editor, dispatch] = useReducer(editorReducer, initialEditorState),
    { note, raw, dirty, conflict } = editor;
  const setNote = (value: Update<EditorDocument | null>) => dispatch({ field: "note", value }),
    setRawState = (value: Update<string>) => dispatch({ field: "raw", value }),
    setDirty = (value: Update<boolean>) => dispatch({ field: "dirty", value }),
    setConflict = (value: Update<boolean>) => dispatch({ field: "conflict", value });
  const [csrf, setCsrf] = useState<string | null>(null),
    [setupEnabled, setSetupEnabled] = useState<boolean | null>(null),
    [authBusy, setAuthBusy] = useState(false),
    [loginError, setLoginError] = useState(""),
    [notes, setNotes] = useState<NoteSummary[]>([]),
    [saving, setSaving] = useState(false),
    [mode, setMode] = useState("block"),
    [view, setView] = useState("doc"),
    [preview, setPreview] = useState(""),
    [graph, setGraph] = useState<Graph>({ nodes: [], edges: [] }),
    [backlinks, setBacklinks] = useState<Backlink[]>([]),
    [annotations, setAnnotations] = useState<Annotations | null>(null),
    [policy, setPolicy] = useState<Policy>({ enabled: false, rev: 1 }),
    [jev, setJev] = useState<JevPolicy | null>(null),
    [status, setStatus] = useState<Status | null>(null),
    [filter, setFilter] = useState(""),
    [closedFolders, setClosedFolders] = useState(new Set<string>()),
    [closedPages, setClosedPages] = useState(new Set<string>()),
    [manualTags, setManualTags] = useState(""),
    [manualCategory, setManualCategory] = useState(""),
    [sideClosed, setSideClosed] = useState(false),
    [sideWidth, setSideWidth] = useState(260),
    [pinned, setPinned] = useState(new Set<string>()),
    [pinsClosed, setPinsClosed] = useState(false),
    [contextClosed, setContextClosed] = useState(true),
    [drawer, setDrawer] = useState(false),
    [sheet, setSheet] = useState(false),
    [searchOpen, setSearchOpen] = useState(false),
    [settingsOpen, setSettingsOpen] = useState(false),
    [query, setQuery] = useState(""),
    [searchMode, setSearchMode] = useState("hybrid"),
    [results, setResults] = useState<Citation[]>([]),
    [citation, setCitation] = useState<Citation | null>(null),
    [searchError, setSearchError] = useState(""),
    [semantic, setSemantic] = useState(true),
    [contextTab, setContextTab] = useState("links"),
    [section, setSection] = useState(""),
    [toast, setToast] = useState(""),
    [theme, setTheme] = useState(
      () =>
        localStorage.getItem("wiki-theme") ||
        (matchMedia("(prefers-color-scheme:dark)").matches ? "dark" : "light"),
    ),
    [preset, setPreset] = useState(() => {
      const saved = localStorage.getItem("wiki-theme-preset");
      return isPreset(saved) ? saved : DEFAULT_PRESET;
    });
  const state = useRef<{
      note: EditorDocument | null;
      raw: string;
      dirty: boolean;
      mode: string;
    }>({ note: null, raw: "", dirty: false, mode: "block" }),
    source = useRef<HTMLTextAreaElement>(null),
    timer = useRef<number | undefined>(undefined),
    deepHandled = useRef(false),
    jump = useRef<string | null>(null),
    toastTimer = useRef<number | undefined>(undefined),
    history = useRef(emptyHistory()),
    titleFocus = useRef(false),
    csrfRef = useRef(csrf),
    contextEpoch = useRef(0),
    clearEpoch = useRef(0),
    searchSequence = useRef(0);
  csrfRef.current = csrf;
  state.current = { note, raw, dirty, mode };
  function notify(text: string) {
    setToast(text);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(""), 6000);
  }
  const client = useRef<WikiClient | null>(null);
  if (!client.current)
    client.current = createClient({
      getCsrf: () => csrfRef.current,
      onUnauthorized: () => {
        setCsrf(null);
        clearContext();
      },
      onSemantic: setSemantic,
    });
  const api = client.current;
  const service = createWorkspaceService(api);
  function safe<Args extends unknown[]>(fn: (...args: Args) => unknown) {
    return (...args: Args) =>
      Promise.resolve()
        .then(() => fn(...args))
        .catch((e) => notify(errorMessage(e)));
  }
  function clearContext() {
    setPinned(new Set());
    setClosedPages(new Set());
    contextEpoch.current++;
    clearEpoch.current++;
    searchSequence.current++;
    state.current = { note: null, raw: "", dirty: false, mode: "block" };
    setNote(null);
    setRawState("");
    setDirty(false);
    setConflict(false);
    setPreview("");
    setNotes([]);
    setResults([]);
    setCitation(null);
    setGraph({ nodes: [], edges: [] });
    setBacklinks([]);
    setAnnotations(null);
    setStatus(null);
    setPolicy({ enabled: false, rev: 1 });
    setJev(null);
    setSection("");
    setMode("block");
    setView("doc");
    jump.current = null;
    history.current = emptyHistory();
  }
  async function refresh() {
    // Navigation must not discard the shared list; only a cleared context may.
    const epoch = clearEpoch.current;
    const { notes, status, policy, jev } = await service.refresh();
    if (epoch !== clearEpoch.current) return;
    setNotes(notes);
    setStatus(status);
    setPolicy(policy);
    setJev(jev);
  }
  useEffect(() => {
    api("/setup/status")
      .then((s) => setSetupEnabled(s.enabled))
      .catch(() => setLoginError("계정 상태를 확인하지 못했습니다. 새로고침해 다시 시도하세요."));
    api("/session")
      .then((s) => {
        setCsrf(s.csrf);
        csrfRef.current = s.csrf;
        refresh();
      })
      .catch(() => {});
    return () => {
      clearTimeout(timer.current);
      clearTimeout(toastTimer.current);
    };
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("wiki-theme", theme);
  }, [theme]);
  useEffect(() => {
    // data-theme stays the light/dark mode; presets are a separate, optional layer.
    if (preset === DEFAULT_PRESET) delete document.documentElement.dataset.themePreset;
    else document.documentElement.dataset.themePreset = preset;
    localStorage.setItem("wiki-theme-preset", preset);
  }, [preset]);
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
        const visible = new Set(notes.map((item) => item.id));
        setResults((items) => items.filter((item) => visible.has(item.id)));
        setCitation((item) => (item && visible.has(item.id) ? item : null));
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
    if (!csrf || !note) return;
    let disposed = false;
    const epoch = clearEpoch.current;
    clearTimeout(timer.current);
    timer.current = setTimeout(
      () =>
        api("/preview", { method: "POST", body: { body: raw } })
          .then((r) => {
            if (!disposed && epoch === clearEpoch.current) setPreview(r.html);
          })
          .catch((e) => {
            if (!disposed) notify(errorMessage(e));
          }),
      180,
    );
    return () => {
      disposed = true;
      clearTimeout(timer.current);
    };
  }, [raw, note?.id, csrf]);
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
    }: {
      anchor?: string | null;
      revision?: number;
    } = {},
  ) {
    const previousRaw = state.current.raw,
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    if (
      (state.current.dirty || flushed !== previousRaw) &&
      !confirm("저장하지 않은 편집을 버리고 이동할까요?")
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
      // An unchanged document does not rerun the preview effect.
      if (n.id !== state.current.note?.id || n.body !== state.current.raw) setPreview("");
      setNote(n);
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
      setResults([]);
      setCitation(null);
      setView("doc");
      setDrawer(false);
      setSearchOpen(false);
      setSheet(false);
      if (revision && n.rev !== revision) notify("색인 뒤 수정됨 · 최신 문서를 열었습니다.");
      if (anchor) {
        jump.current = anchor;
        setMode("preview");
      } else
        requestAnimationFrame(() =>
          resetNoteScroll(
            document.getElementById("main"),
            { noteId: n.id, epoch },
            { noteId: state.current.note?.id ?? null, epoch: contextEpoch.current },
          ),
        );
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
        if (reason === "ambiguous")
          notify("제목이 같은 문서가 있어 열 수 없습니다. 목록에서 선택하세요.");
        else if (reason === "unavailable" || !canCreate) notify("문서를 열 수 없습니다.");
        else if (startNote(target)) notify("없는 문서를 새로 준비했습니다. 저장하면 생성됩니다.");
        return;
      }
      await openNote(resolved.id, { anchor });
    } catch (error) {
      if (epoch === contextEpoch.current && accessFailure(error)) clearContext();
      throw error;
    }
  }
  function citationFailed(error: unknown, id: string) {
    if (losesContext(error, id, state.current.note?.id)) clearContext();
    else if (accessFailure(error)) {
      // Drop only the unavailable note's cached passages.
      setResults((items) => items.filter((item) => item.id !== id));
      setCitation((item) => (item?.id === id ? null : item));
    }
  }
  async function chooseCitation(item: Citation) {
    const epoch = contextEpoch.current;
    try {
      const current = await api<Note>("/notes/" + item.id);
      if (epoch === contextEpoch.current) setCitation({ ...item, title: current.title });
    } catch (error) {
      if (epoch === contextEpoch.current) citationFailed(error, item.id);
      throw error;
    }
  }
  async function copyCitation(item: Citation) {
    const epoch = contextEpoch.current;
    try {
      const current = await api<Note>("/notes/" + item.id);
      if (epoch !== contextEpoch.current) return;
      await navigator.clipboard.writeText(citationLink({ ...item, title: current.title }));
      notify("출처 링크를 복사했습니다.");
    } catch (error) {
      if (epoch === contextEpoch.current) citationFailed(error, item.id);
      throw error;
    }
  }
  async function save() {
    const s = state.current,
      flushed = window.wikiFlushBlock?.() ?? s.raw;
    if (!s.note) return;
    if (!s.note.title.trim()) throw new Error("문서 제목을 입력하세요.");
    if (!s.dirty && s.note.id && flushed === s.raw) {
      notify("이미 저장되어 있습니다.");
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
      if (canClearDirty(state.current, sent)) setDirty(false);
      setConflict(false);
      await refresh();
      setGraph(await api("/graph"));
      setBacklinks(await api<Backlink[]>("/backlinks/" + saved.id));
      setAnnotations(await api<Annotations>("/notes/" + saved.id + "/annotations"));
      notify("저장되었습니다. 색인은 백그라운드에서 갱신됩니다.");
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
    if (action.kind === "unavailable") notify("문서를 열 수 없습니다.");
    else
      safe(() =>
        action.kind === "note"
          ? openNote(action.id, { anchor: action.anchor })
          : resolveLink(action.title, action.anchor, true),
      )();
  }
  function changeMode(value: string) {
    window.wikiFlushBlock?.();
    setMode(value);
  }
  /** Replace the editor with an unsaved note; false when the user keeps edits. */
  function startNote(title: string) {
    const previousRaw = state.current.raw,
      flushed = window.wikiFlushBlock?.() ?? previousRaw;
    if (
      (state.current.dirty || flushed !== previousRaw) &&
      !confirm("저장하지 않은 편집을 버릴까요?")
    )
      return false;
    contextEpoch.current++;
    setPreview("");
    setNote({ id: null, title, rev: 0, indexed: 0 });
    setRawState("");
    setDirty(!!title);
    setConflict(false);
    setAnnotations(null);
    setBacklinks([]);
    setGraph({ nodes: [], edges: [] });
    history.current = emptyHistory();
    setView("doc");
    setMode("block");
    setDrawer(false);
    setTimeout(() => document.getElementById("note-title")?.focus(), 0);
    return true;
  }
  function create() {
    startNote("");
  }
  function undo(direction: "undo" | "redo") {
    const other = direction === "undo" ? "redo" : "undo",
      h = history.current;
    if (!h[direction].length) return;
    h[other].push(raw);
    setRaw(h[direction].pop()!, { record: false });
  }
  function format(marker: string) {
    if (mode === "block") {
      notify("블록 편집기에서 텍스트를 선택하면 서식 도구가 나타납니다.");
      return;
    }
    const t = source.current;
    if (!t) return;
    let v = t.value,
      a = t.selectionStart,
      b = t.selectionEnd,
      next = v.slice(0, a) + marker + v.slice(a, b) + marker + v.slice(b);
    setRaw(MD.applyLf(raw, next));
    setTimeout(() => {
      t.focus();
      t.setSelectionRange(a + marker.length, b + marker.length);
    }, 0);
  }
  async function runSearch() {
    if (!query.trim()) {
      setResults([]);
      setSearchError("찾을 단어나 질문을 입력하세요.");
      return;
    }
    setSearchError("");
    const epoch = contextEpoch.current,
      sequence = ++searchSequence.current;
    try {
      let r = await api<Citation[]>(
        "/search?q=" + encodeURIComponent(query) + "&mode=" + searchMode,
      );
      if (epoch !== contextEpoch.current || sequence !== searchSequence.current) return;
      setResults(r);
      setCitation(r[0] || null);
    } catch (e) {
      if (epoch !== contextEpoch.current || sequence !== searchSequence.current) return;
      if (accessFailure(e)) clearContext();
      setResults([]);
      setCitation(null);
      setSearchError(errorMessage(e));
    }
  }
  async function toggleLocal(value: boolean) {
    setPolicy(
      await api("/organization/settings", {
        method: "POST",
        body: { enabled: value, rev: policy.rev },
      }),
    );
    if (note?.id) setAnnotations(await api<Annotations>("/notes/" + note.id + "/annotations"));
    notify(
      value
        ? "자동 정리를 켰습니다. 검토 대기 없이 백그라운드에서 반영합니다."
        : "자동 정리를 껐습니다. 자동 정보는 숨겨지고 제거됩니다.",
    );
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
    notify("실행 취소를 기억합니다. 재색인해도 다시 추가하지 않습니다.");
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
      notify("직접 정한 정보로 보존합니다.");
      return;
    }
    if (!note?.id || !annotations) return;
    let tags = prompt("직접 정할 태그를 쉼표로 구분하세요.", annotations.manual.tags.join(", "));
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
    notify("직접 정한 태그를 보존합니다.");
  }
  async function upload(file?: File) {
    if (!file) return;
    let fd = new FormData();
    fd.append("file", file);
    const r = await api("/import", { method: "POST", body: fd });
    await refresh();
    notify(r.created.length + "개 Markdown 문서를 가져왔습니다.");
    if (r.created.length === 1) await openNote(r.created[0]);
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (isComposing(e)) return;
      if (!csrf) return;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setSearchOpen(true);
      }
      if (mod && e.key.toLowerCase() === "s") {
        e.preventDefault();
        safe(save)();
      }
      if (mod && e.key.toLowerCase() === "e") {
        e.preventDefault();
        changeMode(mode === "block" ? "source" : "block");
      }
      if (
        mod &&
        e.key.toLowerCase() === "z" &&
        (e.target as HTMLElement | null)?.tagName !== "INPUT" &&
        (e.target as HTMLElement | null)?.id !== "note-title" &&
        !(e.target as HTMLElement | null)?.isContentEditable
      ) {
        e.preventDefault();
        undo(e.shiftKey ? "redo" : "undo");
      }
      if (
        mod &&
        ["b", "i"].includes(e.key.toLowerCase()) &&
        (e.target as HTMLElement | null)?.id !== "note-title" &&
        !(e.target as HTMLElement | null)?.isContentEditable
      ) {
        e.preventDefault();
        format(e.key.toLowerCase() === "b" ? "**" : "*");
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
      if (searchOpen && e.altKey && e.key.toLowerCase() === "m") {
        e.preventDefault();
        setSearchMode((m) =>
          m === "hybrid" ? "keyword" : m === "keyword" ? "semantic" : "hybrid",
        );
      }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [csrf, note, raw, dirty, mode, searchOpen, policy, annotations]);
  useEffect(() => {
    if (!csrf || deepHandled.current) return;
    const params = new URLSearchParams(location.search);
    let id = params.get("note"),
      title = params.get("title");
    deepHandled.current = true;
    if (id)
      safe(() =>
        openNote(id, {
          anchor: params.get("anchor"),
          revision: Number(params.get("rev")) || undefined,
        }),
      )();
    else if (title) safe(() => resolveLink(title, params.get("anchor")))();
    else if (params.get("view") === "design") setView("design");
  }, [csrf]);
  useEffect(() => {
    if (jump.current && mode === "preview") {
      const target = document.getElementById(jump.current);
      if (target) {
        target.scrollIntoView({ block: "center" });
        jump.current = null;
      }
    }
  }, [preview, mode]);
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
    path = (n: NoteSummary | EditorDocument) =>
      n.notebook ||
      (n.id === note?.id ? annotations?.manual.categories[0] : null) ||
      (n.title.includes(": ") ? n.title.split(": ", 1)[0] : "Pages");
  const userPath = (n: NoteSummary | EditorDocument) =>
    !!(
      n.notebook ||
      (n.id === note?.id && annotations?.manual.categories[0]) ||
      n.title.includes(": ")
    );
  const rows = useMemo(() => pageRows(notes, filter, closedPages), [notes, filter, closedPages]);
  const allRows = useMemo(() => pageRows(notes, filter, new Set()), [notes, filter]);
  const groups = new Map<string, typeof rows>(),
    counts = new Map<string, number>(),
    rootPositions = new Map<string, number>(),
    rootSizes = new Map<string, number>();
  for (const row of rows) {
    const group = path(row.root),
      entries = groups.get(group) ?? [];
    entries.push(row);
    groups.set(group, entries);
    if (!row.depth) {
      const size = (rootSizes.get(group) ?? 0) + 1;
      rootSizes.set(group, size);
      rootPositions.set(row.note.id, size);
    }
  }
  for (const row of allRows) counts.set(path(row.root), (counts.get(path(row.root)) ?? 0) + 1);
  const visibleNotes = useMemo(
    () => new Map(notes.map((summary) => [summary.id, summary])),
    [notes],
  );
  const ancestorTitles: string[] = [],
    visitedParents = new Set<string>(note?.id ? [note.id] : []);
  let parent = note?.id ? visibleNotes.get(note.id)?.parent_id : null;
  while (parent && !visitedParents.has(parent)) {
    visitedParents.add(parent);
    const summary = visibleNotes.get(parent);
    if (!summary) break;
    ancestorTitles.push(summary.title);
    parent = summary.parent_id;
  }
  ancestorTitles.reverse();
  const currentRow = allRows.find((row) => row.note.id === note?.id);
  const breadcrumb = note
    ? [
        path(currentRow?.root ?? note),
        ...(ancestorTitles.length > 3 ? ["…"] : []),
        ...ancestorTitles.slice(-3),
      ].join(" / ")
    : "Workspace";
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
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  }
  const designing = view === "design";
  function openDesign() {
    window.wikiFlushBlock?.();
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
  function pageActions(n: NoteSummary, titleId: string) {
    return (
      <Menu.Root>
        <Menu.Trigger
          className="btn icon row-action"
          lang="en"
          aria-label="Page actions"
          aria-describedby={titleId}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()}
        >
          <Icon name="more" />
        </Menu.Trigger>
        <Menu.Portal>
          <Menu.Content className="pop" align="start" lang="en">
            <Menu.Item className="it" onSelect={safe(() => visit(n.id))}>
              <Icon name="open" /> Open page
            </Menu.Item>
            <Menu.Item className="it" onSelect={() => togglePin(n.id)}>
              <Icon name="pin" /> {pinned.has(n.id) ? "Unpin" : "Pin for this session"}
            </Menu.Item>
            <Menu.Item className="it" disabled>
              Subpage creation unavailable in this client
            </Menu.Item>
          </Menu.Content>
        </Menu.Portal>
      </Menu.Root>
    );
  }
  function navigation(prefix: "side" | "drawer") {
    return (
      <div className="nav" lang="en">
        <header>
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
            {T.brand}
          </span>
          <Button
            icon="menu"
            label="Close sidebar"
            className="icon"
            onClick={() => {
              setDrawer(false);
              if (!matchMedia("(max-width:699px)").matches) {
                setSideClosed(true);
                requestAnimationFrame(() =>
                  document
                    .querySelector<HTMLButtonElement>('.top [aria-label="Toggle sidebar"]')
                    ?.focus(),
                );
              }
            }}
          />
        </header>
        <button className="find" onClick={() => setSearchOpen(true)}>
          <Icon name="search" />
          {T.search}
          <kbd>⌘K</kbd>
        </button>
        <section className="pinned" aria-label="Pinned pages">
          <button
            className="nav-section"
            aria-expanded={!pinsClosed}
            onClick={() => setPinsClosed(!pinsClosed)}
          >
            <Icon name="chev" /> Pinned <span>This session</span>
          </button>
          {!pinsClosed && (
            <ul>
              {notes
                .filter((n) => pinned.has(n.id))
                .map((n) => (
                  <li key={n.id}>
                    <button
                      className="pinned-page"
                      lang=""
                      aria-current={!designing && note?.id === n.id ? "page" : undefined}
                      onClick={safe(() => visit(n.id))}
                    >
                      <Icon name="pin" />
                      <span id={`${prefix}-pin-${n.id}`} lang="">
                        {n.title}
                      </span>
                    </button>
                    {pageActions(n, `${prefix}-pin-${n.id}`)}
                  </li>
                ))}
              {!notes.some((n) => pinned.has(n.id)) && (
                <li className="pin-hint">Keep a page close. Pin it from its menu.</li>
              )}
            </ul>
          )}
        </section>
        <div className="nav-section workspace-section">
          <span>Workspace pages</span>
          <Button icon="plus" label={T.new} className="icon" onClick={create} />
        </div>
        <div className="filter">
          <label className="vh" id={`${prefix}-filter-label`} htmlFor={`${prefix}-filter`}>
            {T.filter}
          </label>
          <input
            id={`${prefix}-filter`}
            type="search"
            lang={filter ? "" : "en"}
            aria-labelledby={`${prefix}-filter-label`}
            placeholder={T.filter}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
        <ul
          className="tree"
          role="tree"
          aria-label="Workspace pages grouped by notebook"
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
                    : Math.max(0, Math.min(items.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
              items.forEach((n, j) => (n.tabIndex = j === next ? 0 : -1));
              items[next]?.focus();
            }
          }}
        >
          {[...groups].map(([folder, entries]) => (
            <li
              lang={entries.some((row) => userPath(row.root)) ? "" : "en"}
              role="treeitem"
              aria-level={1}
              aria-expanded={!!filter || !closedFolders.has(folder)}
              tabIndex={0}
              key={folder}
              onKeyDown={(e) => {
                if (e.target !== e.currentTarget || isComposing(e)) return;
                if (["ArrowRight", "ArrowLeft", "Enter"].includes(e.key)) {
                  e.preventDefault();
                  setClosedFolders((previous) => {
                    let next = new Set(previous);
                    e.key === "ArrowRight"
                      ? next.delete(folder)
                      : e.key === "ArrowLeft"
                        ? next.add(folder)
                        : next.has(folder)
                          ? next.delete(folder)
                          : next.add(folder);
                    return next;
                  });
                }
              }}
            >
              <div
                className="r"
                onClick={() =>
                  setClosedFolders((previous) => {
                    let next = new Set(previous);
                    next.has(folder) ? next.delete(folder) : next.add(folder);
                    return next;
                  })
                }
              >
                <span className="folder-chevron">
                  <Icon name="chev" />
                </span>
                <Icon name="folder" />
                <span>{folder}</span>
                <span className="n">{counts.get(folder)}</span>
              </div>
              {(filter || !closedFolders.has(folder)) && (
                <ul role="group">
                  {entries.map((row) => {
                    const n = row.note;
                    return (
                      <li
                        className="doc"
                        lang=""
                        role="treeitem"
                        aria-label={n.title}
                        aria-level={row.depth + 2}
                        aria-posinset={row.depth ? row.position : rootPositions.get(n.id)}
                        aria-setsize={row.depth ? row.size : rootSizes.get(folder)}
                        aria-expanded={row.hasChildren ? row.expanded : undefined}
                        aria-current={!designing && note?.id === n.id ? "page" : undefined}
                        tabIndex={-1}
                        data-note-id={n.id}
                        data-parent-id={row.parentId || undefined}
                        style={{ "--page-depth": Math.min(row.depth, 8) } as React.CSSProperties}
                        key={n.id}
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
                            if (row.hasChildren && row.expanded && !filter) togglePage(n.id, false);
                            else if (row.parentId)
                              [
                                ...e.currentTarget.parentElement!.querySelectorAll<HTMLElement>(
                                  ".doc",
                                ),
                              ]
                                .find((item) => item.dataset.noteId === row.parentId)
                                ?.focus();
                            else e.currentTarget.parentElement?.parentElement?.focus();
                          }
                        }}
                      >
                        <div className="r">
                          {row.hasChildren && (
                            <button
                              className="page-expander"
                              lang="en"
                              aria-label={
                                row.expanded ? "Collapse child pages" : "Expand child pages"
                              }
                              aria-describedby={`${prefix}-page-${n.id}`}
                              aria-expanded={row.expanded}
                              disabled={!!filter}
                              title={filter ? "Clear the filter to collapse this page" : undefined}
                              onClick={(e) => {
                                e.stopPropagation();
                                togglePage(n.id);
                              }}
                            >
                              <Icon name="chev" />
                            </button>
                          )}
                          <Icon name="note" />
                          <span className="page-name" id={`${prefix}-page-${n.id}`} lang="">
                            {n.title}
                          </span>
                          <Button
                            className="icon row-action subpage-action"
                            lang="en"
                            icon="plus"
                            disabled
                            label="Create subpage — unavailable in this client"
                          />
                          {pageActions(n, `${prefix}-page-${n.id}`)}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </li>
          ))}
          {!rows.length && (
            <li className="none">No pages match. Search to look inside your pages.</li>
          )}
        </ul>
        <footer>
          <Button
            icon="palette"
            className="org"
            aria-current={designing ? "page" : undefined}
            onClick={openDesign}
          >
            <span>Design system</span>
          </Button>
          <Button icon="auto" className="org" onClick={() => setSettingsOpen(true)}>
            <span>
              {policy.enabled ? "Automatic organization on" : "Automatic organization off"}
            </span>
          </Button>
          <Button icon="import" onClick={() => document.getElementById("file")?.click()}>
            {T.import}
          </Button>
          <a className="btn" href="/api/export">
            <Icon name="export" />
            {T.export}
          </a>
          <div className="account-strip">
            <Button
              icon={theme === "dark" ? "sun" : "moon"}
              label={theme === "dark" ? "Use light theme" : "Use dark theme"}
              className="icon"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
            />
            <Button icon="gear" onClick={() => setSettingsOpen(true)}>
              Settings
            </Button>
            <Menu.Root>
              <Menu.Trigger className="btn account" aria-label="Account menu">
                <Icon name="account" /> Account
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="pop" side="top" lang="en">
                  <Menu.Label className="lab">Current authenticated session</Menu.Label>
                  <Menu.Item
                    className="it"
                    onSelect={safe(async () => {
                      const flushed = window.wikiFlushBlock?.() ?? state.current.raw;
                      if (
                        (state.current.dirty || flushed !== state.current.raw) &&
                        !confirm("저장하지 않은 편집을 버리고 로그아웃할까요?")
                      )
                        return;
                      await api("/logout", { method: "POST" });
                      setCsrf(null);
                      clearContext();
                    })}
                  >
                    Sign out
                  </Menu.Item>
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
          </div>
        </footer>
      </div>
    );
  }
  function context() {
    return (
      <div className="ctx">
        <Tabs.Root value={contextTab} onValueChange={setContextTab}>
          <header>
            <Tabs.List className="tabs" aria-label="문서 정보">
              <Tabs.Trigger value="links">
                <Icon name="links" />
                {T.connections}
              </Tabs.Trigger>
              <Tabs.Trigger value="toc">
                <Icon name="toc" />
                {T.toc}
              </Tabs.Trigger>
            </Tabs.List>
            <Button
              icon="x"
              label="연결 패널 닫기"
              className="icon"
              onClick={() => {
                setContextClosed(true);
                setSheet(false);
              }}
            />
          </header>
          <Tabs.Content value="toc">
            <ul className="toc">
              {headings.map((b) => (
                <li key={b.start}>
                  <button
                    onClick={() => {
                      setMode("source");
                      setSheet(false);
                      setTimeout(() => {
                        source.current?.focus();
                        source.current?.setSelectionRange(b.start, b.end);
                      }, 0);
                    }}
                  >
                    {MD.plain(raw.slice(b.start, b.end))}
                  </button>
                </li>
              ))}
              {!headings.length && <li className="none">제목을 추가하면 목차가 생깁니다.</li>}
            </ul>
          </Tabs.Content>
          <Tabs.Content value="links">
            <Flow note={note} data={graph} onOpen={safe(openNote)} />
            <Button
              icon="open"
              className="line full-width"
              onClick={() => {
                setView("graph");
                setSheet(false);
              }}
            >
              연결 그래프 크게 보기
            </Button>
            {annotations && (
              <>
                <h3>
                  <Icon name="auto" />
                  {T.automatic}
                </h3>
                <div className="tag-row">
                  {annotations.manual.tags.map((t) => (
                    <span className="tag" key={"manual" + t}>
                      <Icon name="manual" />
                      {t}
                    </span>
                  ))}
                  {annotations.derived?.tags.map((t) => (
                    <span className="tag auto" key={t}>
                      <Icon name="device" />
                      {t}
                    </span>
                  ))}
                  {annotations.manual.categories.map((t) => (
                    <span className="tag" key={t}>
                      {t}
                    </span>
                  ))}
                  {annotations.derived?.categories.map((t) => (
                    <span className="tag auto" key={t}>
                      {t}
                    </span>
                  ))}
                </div>
                {annotations.derived && (
                  <p className="none">
                    {annotations.derived.provider.includes("sanhouse")
                      ? "Jev + 이 기기"
                      : "이 기기"}{" "}
                    · 문서 v{annotations.derived.source_rev} ·{" "}
                    {new Date(annotations.derived.applied).toLocaleString()}
                  </p>
                )}
                <Button icon="gear" onClick={() => setSettingsOpen(true)}>
                  자동 정리와 직접 정하기
                </Button>
              </>
            )}
            <h3>
              <Icon name="in" />
              {section ? section + " 섹션 · " : ""}이 문서로 온 링크{" "}
              <span className="n">{backlinks.length}</span>
            </h3>
            {backlinks.map((b) => (
              <button
                className="bl"
                data-note-id={b.id}
                key={b.id}
                onClick={safe(() => openNote(b.id, { anchor: b.anchor }))}
              >
                <b>{b.title}</b>
                <span>{b.context || "관련 문서 연결"}</span>
              </button>
            ))}
            {!backlinks.length && <p className="none">아직 이 문서를 가리키는 문서가 없습니다.</p>}
          </Tabs.Content>
        </Tabs.Root>
      </div>
    );
  }
  if (csrf === null)
    return (
      <main className="login-pane">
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
            {T.brand}
          </span>
        </h1>
        <p>
          {setupEnabled
            ? "첫 소유자 계정을 만드세요."
            : setupEnabled === false
              ? "비공개 위키에 로그인하세요."
              : "계정 상태를 확인하고 있습니다."}
        </p>
        {setupEnabled && (
          <p>
            이 계정은 비공개 워크스페이스의 소유자가 됩니다. 계정 생성 후 초기 설정은 영구적으로
            닫히며 추가 가입은 제공되지 않습니다.
          </p>
        )}
        {setupEnabled !== null && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (authBusy) return;
              setAuthBusy(true);
              setLoginError("");
              const formElement = e.currentTarget;
              try {
                const form = new FormData(formElement);
                if (setupEnabled && form.get("password") !== form.get("confirmation")) {
                  throw new Error("비밀번호가 일치하지 않습니다.");
                }
                const challenge = setupEnabled
                  ? await api("/setup/bootstrap", { method: "POST" })
                  : null;
                const r = await api(setupEnabled ? "/setup/owner" : "/login", {
                  method: "POST",
                  headers: challenge ? { "X-CSRF": challenge.csrf } : {},
                  body: {
                    username: form.get("username"),
                    password: form.get("password"),
                    ...(setupEnabled ? { confirmation: form.get("confirmation") } : {}),
                  },
                });
                csrfRef.current = r.csrf;
                setSetupEnabled(false);
                setCsrf(r.csrf);
                formElement.reset();
                await refresh();
              } catch (err) {
                formElement.reset();
                setLoginError(errorMessage(err));
                api("/setup/status")
                  .then((s) => setSetupEnabled(s.enabled))
                  .catch(() => setSetupEnabled(null));
              } finally {
                setAuthBusy(false);
              }
            }}
          >
            <label>
              사용자 이름
              <input
                name="username"
                autoComplete="username"
                defaultValue="owner"
                maxLength={setupEnabled ? 64 : undefined}
                pattern={setupEnabled ? "[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}" : undefined}
                required
              />
            </label>
            <label>
              비밀번호
              <input
                name="password"
                type="password"
                autoComplete={setupEnabled ? "new-password" : "current-password"}
                minLength={setupEnabled ? 12 : undefined}
                maxLength={setupEnabled ? 1024 : undefined}
                required
              />
            </label>
            {setupEnabled && (
              <label>
                비밀번호 확인
                <input
                  name="confirmation"
                  type="password"
                  autoComplete="new-password"
                  minLength={12}
                  maxLength={1024}
                  required
                />
                <small>12자 이상 입력하세요.</small>
              </label>
            )}
            <Button className="pri" type="submit" disabled={authBusy}>
              {authBusy ? "처리 중…" : setupEnabled ? "소유자 계정 만들기" : "로그인"}
            </Button>
          </form>
        )}
        <p role="alert">{loginError}</p>
      </main>
    );
  const sourceEditor = (
    <div className="srcwrap source-live" lang="">
      <span className="vh" id="source-editor-label" lang="ko">
        Markdown 원문
      </span>
      <pre aria-hidden="true">{raw.replace(/\r\n?/g, "\n") || "\n"}</pre>
      <textarea
        ref={source}
        aria-labelledby="source-editor-label"
        spellCheck={false}
        value={raw.replace(/\r\n?/g, "\n")}
        onChange={(e) => setRaw(MD.applyLf(raw, e.target.value))}
      />
    </div>
  );
  function pageHeading() {
    if (!note) return null;
    return (
      <header className="page-heading" lang="en">
        <div className="page-eyebrow" lang={userPath(note) ? "" : "en"}>
          <Icon name="note" /> {path(note)}
        </div>
        <span className="vh" id="page-title-label">
          Page title
        </span>
        <textarea
          id="note-title"
          rows={1}
          lang={note.title ? "" : "en"}
          aria-labelledby="page-title-label"
          placeholder="Untitled"
          value={note.title}
          onChange={(e) => {
            setNote({ ...note, title: e.target.value.replace(/[\r\n]+/g, " ") });
            setDirty(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !isComposing(e)) e.preventDefault();
          }}
        />
        <div className="page-metadata" aria-label="Page metadata">
          <span>{raw.trim() ? raw.trim().split(/\s+/u).length : 0} source words</span>
          <span>{note.id ? `Revision ${note.rev}` : "Draft · not saved yet"}</span>
          {annotations?.manual.tags.map((tag) => (
            <span className="tag" key={tag} lang="">
              {tag}
            </span>
          ))}
        </div>
        {!raw && <p className="page-prompt">Start writing below. Your Markdown stays yours.</p>}
      </header>
    );
  }
  return (
    <>
      <a className="skip" href="#main">
        본문으로 건너뛰기
      </a>
      <div
        id="app"
        style={{ "--side": `${sideWidth}px` } as React.CSSProperties}
        data-side={sideClosed ? "closed" : undefined}
        data-context={contextClosed ? "closed" : undefined}
      >
        <aside id="side" aria-label="Workspace navigation" lang="en">
          {navigation("side")}
          <SidebarResize width={sideWidth} onChange={setSideWidth} />
        </aside>
        <main
          id="main"
          tabIndex={-1}
          data-view={designing ? "design" : undefined}
          onClick={followLink}
        >
          <div className="top" lang="en">
            <Button
              className="icon"
              icon="menu"
              label="Toggle sidebar"
              aria-expanded={matchMedia("(max-width:699px)").matches ? drawer : !sideClosed}
              onClick={() =>
                matchMedia("(max-width:699px)").matches
                  ? setDrawer(true)
                  : setSideClosed(!sideClosed)
              }
            />
            <nav className="crumb" aria-label="Page path">
              <Icon name={designing ? "palette" : "note"} />
              <span
                className="dir"
                hidden={designing}
                title={breadcrumb}
                lang={
                  note && (ancestorTitles.length || userPath(currentRow?.root ?? note)) ? "" : "en"
                }
              >
                {breadcrumb} <span aria-hidden="true">/</span>
              </span>
              <span
                className="crumb-title"
                aria-current="page"
                lang={note?.title && !designing ? "" : "en"}
              >
                {designing ? "Design system" : note?.title || "Getting started"}
              </span>
            </nav>
            {designing && note && (
              <Button icon="note" onClick={() => setView("doc")}>
                Back to page
              </Button>
            )}
            <button
              className="save"
              onClick={safe(save)}
              aria-label="Save page"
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
                  ? "No page"
                  : conflict
                    ? T.conflict
                    : saving
                      ? T.saving
                      : dirty
                        ? T.dirty
                        : note.id
                          ? T.saved
                          : "Draft"}
              </span>
            </button>
            <Button
              className="access-state"
              icon="lock"
              disabled
              label="Share / access — permission management is not available in this client"
            >
              Access
            </Button>
            <Button
              className="icon m-only"
              icon="search"
              label={T.search}
              onClick={() => setSearchOpen(true)}
            />
            <Button
              className="icon"
              icon="links"
              label="Toggle knowledge inspector"
              aria-expanded={matchMedia("(max-width:1099px)").matches ? sheet : !contextClosed}
              onClick={() =>
                matchMedia("(max-width:1099px)").matches
                  ? setSheet(true)
                  : setContextClosed(!contextClosed)
              }
            />
            <Menu.Root>
              <Menu.Trigger className="btn icon" aria-label="Page menu">
                <Icon name="more" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content
                  className="pop"
                  lang="en"
                  onCloseAutoFocus={(e) => {
                    if (!titleFocus.current) return;
                    e.preventDefault();
                    titleFocus.current = false;
                    requestAnimationFrame(() => document.getElementById("note-title")?.focus());
                  }}
                >
                  <Menu.Item
                    className="it"
                    disabled={!note?.id}
                    onSelect={() => note?.id && togglePin(note.id)}
                  >
                    <Icon name="pin" />{" "}
                    {note?.id && pinned.has(note.id) ? "Unpin page" : "Pin for this session"}
                  </Menu.Item>
                  <Menu.Item
                    className="it"
                    disabled={!note}
                    onSelect={() => {
                      titleFocus.current = true;
                      setView("doc");
                    }}
                  >
                    <Icon name="manual" /> Edit page title
                  </Menu.Item>
                  <Menu.Item className="it" disabled>
                    Subpage creation unavailable in this client
                  </Menu.Item>
                  <Menu.Item className="it" disabled>
                    Share / access unavailable in this client
                  </Menu.Item>
                  {note?.id && (
                    <Menu.Item
                      className="it del"
                      onSelect={safe(async () => {
                        if (!confirm("문서를 삭제할까요?")) return;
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
                      Delete page
                    </Menu.Item>
                  )}
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
          </div>
          {note && view === "doc" && (
            <div className="editor-modes" lang="en">
              <Segment
                value={mode}
                onChange={changeMode}
                label="Editing mode"
                items={[
                  ["block", T.block],
                  ["source", T.source],
                  ["split", T.split, "d-only"],
                  ["preview", T.preview],
                ]}
              />
            </div>
          )}
          {conflict && note && (
            <div className="banner" role="alert">
              <p>다른 곳에서 이 문서가 바뀌었습니다. 내 편집은 이 화면에 그대로 있습니다.</p>
              <Button
                className="line"
                onClick={() => {
                  setNote({
                    ...note,
                    id: null,
                    title: note.title + " 사본",
                    rev: 0,
                  });
                  setConflict(false);
                  setDirty(true);
                }}
              >
                내 편집을 사본으로 저장
              </Button>
            </div>
          )}
          {note && view === "doc" && mode !== "preview" && (
            <Toolbar.Root
              className="tools"
              aria-label="서식"
              style={{ bottom: "var(--keyboard-offset,0px)" }}
            >
              <Toolbar.Button
                className="btn icon"
                aria-label="실행 취소"
                onClick={() => undo("undo")}
              >
                <Icon name="undo" />
              </Toolbar.Button>
              <Toolbar.Button
                className="btn icon"
                aria-label="다시 실행"
                onClick={() => undo("redo")}
              >
                <Icon name="redo" />
              </Toolbar.Button>
              <Toolbar.Separator className="sep" />
              <Toolbar.Button
                className="btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => format("**")}
              >
                굵게
              </Toolbar.Button>
              <Toolbar.Button
                className="btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => format("*")}
              >
                기울임
              </Toolbar.Button>
              <Toolbar.Button
                className="btn"
                onClick={() => {
                  setMode("source");
                  setTimeout(() => {
                    let t = source.current;
                    if (!t) return;
                    let a = t.selectionStart;
                    setRaw(
                      MD.applyLf(raw, t.value.slice(0, a) + "[[문서 제목]]" + t.value.slice(a)),
                    );
                    t.focus();
                  }, 0);
                }}
              >
                <Icon name="link" />
                문서 링크
              </Toolbar.Button>
            </Toolbar.Root>
          )}
          {designing ? (
            <DesignSystem
              mode={theme === "dark" ? "dark" : "light"}
              preset={preset}
              onMode={setTheme}
              onPreset={setPreset}
            />
          ) : !note ? (
            <div className="scroll">
              <div className="page" lang="en">
                <h1>{T.none}</h1>
                <p className="none">
                  Open a page from your workspace, search your notes, or start with a blank page.
                </p>
                <Button className="pri" icon="plus" onClick={create}>
                  New page
                </Button>
              </div>
            </div>
          ) : view === "graph" ? (
            <div className="scroll">
              <div className="gbar">
                <h1>{note.title}의 연결</h1>
                <Button className="line" onClick={() => setView("doc")}>
                  문서로 돌아가기
                </Button>
              </div>
              <Flow note={note} data={graph} onOpen={safe(openNote)} big />
            </div>
          ) : mode === "split" ? (
            <div className="split">
              <div className="scroll">
                <div className="page">
                  {pageHeading()}
                  {sourceEditor}
                </div>
              </div>
              <div className="scroll">
                <div
                  className="page md preview"
                  lang=""
                  dangerouslySetInnerHTML={{ __html: preview }}
                />
              </div>
            </div>
          ) : (
            <div className="scroll">
              <div className="page">
                {pageHeading()}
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
                ) : (
                  <div
                    className="md preview"
                    lang=""
                    dangerouslySetInnerHTML={{ __html: preview }}
                  />
                )}
              </div>
            </div>
          )}
          <div className="status" lang="en" hidden={designing}>
            <span>{new TextEncoder().encode(raw).length} bytes</span>
            <span>{note?.id ? "Revision " + note.rev : "New page"}</span>
            <span>
              {status?.jobs.length ? "Index queue · " + status.jobs.length : "Index up to date"}
            </span>
            <span className="keep">Markdown preserved</span>
          </div>
        </main>
        <aside id="context" aria-label="이 문서의 연결">
          {context()}
        </aside>
      </div>
      <Modal open={drawer} onOpenChange={setDrawer} title="문서 탐색" className="drawer">
        {navigation("drawer")}
      </Modal>
      <Modal open={sheet} onOpenChange={setSheet} title="이 문서의 연결" className="sheet">
        {context()}
      </Modal>
      <Modal
        open={searchOpen}
        onOpenChange={setSearchOpen}
        title={T.search}
        titleLang="en"
        className="search"
      >
        <div className="sr">
          <form
            className="q"
            onSubmit={(e) => {
              e.preventDefault();
              safe(runSearch)();
            }}
          >
            <Icon name="search" />
            <span className="vh" id="search-field-label" lang="en">
              {T.search}
            </span>
            <input
              lang={query ? "" : "ko"}
              aria-labelledby="search-field-label"
              placeholder="문서, 문장, 질문으로 찾기"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              autoFocus
            />
            <Button
              className="icon"
              icon="x"
              label={T.close}
              lang="en"
              type="button"
              onClick={() => setSearchOpen(false)}
            />
          </form>
          <div className="opts">
            <Segment
              value={searchMode}
              onChange={setSearchMode}
              label="검색 방식"
              items={[
                ["hybrid", "통합"],
                ["keyword", "단어"],
                ["semantic", "의미"],
              ]}
            />
            <Button className="line" onClick={safe(runSearch)}>
              검색
            </Button>
          </div>
          <p className="hint">
            {searchError ||
              (!semantic
                ? "의미 색인이 오프라인입니다. 단어 검색을 계속합니다."
                : "문서 · 섹션 · 버전이 모든 결과에 표시됩니다.")}
          </p>
          <div className="cols">
            <div className="list" role="listbox" aria-label="검색 결과">
              {results.map((r, i) => (
                <div
                  className="res"
                  data-note-id={r.id}
                  role="option"
                  aria-selected={citation?.citation_id === r.citation_id}
                  tabIndex={0}
                  key={r.citation_id}
                  onClick={safe(() => chooseCitation(r))}
                  onKeyDown={(e) => {
                    if (isComposing(e)) return;
                    if (e.key === "Enter")
                      safe(() =>
                        openNote(r.id, {
                          anchor: r.anchor,
                          revision: r.revision,
                        }),
                      )();
                    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                      e.preventDefault();
                      (
                        e.currentTarget.parentElement?.children[
                          Math.max(
                            0,
                            Math.min(results.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)),
                          )
                        ] as HTMLElement | undefined
                      )?.focus();
                    }
                  }}
                >
                  <div className="h">
                    <b>{r.title}</b>
                    <i>{r.heading}</i>
                    <div className="why">
                      {r.retrieval?.includes("lexical") && <span className="kw">단어 일치</span>}
                      {r.retrieval?.includes("vector") && <span className="se">뜻이 가까움</span>}
                      {r.retrieval?.includes("graph_neighbor") && (
                        <span className="se">연결 문서</span>
                      )}
                    </div>
                  </div>
                  <p>
                    <Literal
                      text={r.snippet}
                      query={query}
                      enabled={r.retrieval?.includes("lexical")}
                    />
                  </p>
                  <div className="src">
                    <span>#{r.anchor}</span>
                    <span>색인 v{r.revision}</span>
                    <span>
                      L{r.start_line}–{r.end_line}
                    </span>
                  </div>
                </div>
              ))}
              {query && !results.length && !searchError && (
                <p className="none">결과가 없습니다. 더 짧은 단어나 다른 검색 방식을 시도하세요.</p>
              )}
            </div>
            {citation && (
              <aside className="cite">
                <h3>
                  {citation.title} <span className="n">v{citation.revision}</span>
                </h3>
                <p>#{citation.anchor}</p>
                <blockquote>{citation.passage || citation.snippet}</blockquote>
                <dl>
                  <div>
                    <dt>출처</dt>
                    <dd>Markdown · {citation.heading}</dd>
                  </div>
                  <div>
                    <dt>범위</dt>
                    <dd>
                      L{citation.start_line}–{citation.end_line}
                    </dd>
                  </div>
                  <div>
                    <dt>버전</dt>
                    <dd>{citation.revision}</dd>
                  </div>
                </dl>
                <div className="acts">
                  <Button
                    className="pri"
                    onClick={safe(() =>
                      openNote(citation.id, {
                        anchor: citation.anchor,
                        revision: citation.revision,
                      }),
                    )}
                  >
                    이 문단 열기
                  </Button>
                  <Button className="line" onClick={safe(() => copyCitation(citation))}>
                    출처 링크 복사
                  </Button>
                </div>
              </aside>
            )}
          </div>
        </div>
      </Modal>
      <Modal open={settingsOpen} onOpenChange={setSettingsOpen} title="자동 정리 설정">
        <header>
          <h2>자동 정리</h2>
          <Button
            className="icon"
            icon="x"
            label={T.close}
            lang="en"
            onClick={() => setSettingsOpen(false)}
          />
        </header>
        <div className="set">
          <Icon name="device" />
          <div>
            <b>{T.local}</b>
            <p>
              태그, 분류와 관련 문서를 자동으로 반영합니다. Markdown과 직접 만든 링크는 바꾸지
              않습니다.
            </p>
          </div>
          <Switch.Root
            className="switch"
            checked={policy.enabled}
            aria-label={T.local}
            onCheckedChange={safe(toggleLocal)}
          />
        </div>
        <div className="set">
          <Icon name="remote" />
          <div>
            <b>{T.jev}</b>
            <p>
              {jev?.configured
                ? "확률은 보정되지 않았으며 적용 권한이 아닙니다."
                : "사용할 수 없음 · 보호된 인증 파일과 검증된 응답 계약이 필요합니다. 로컬 기능은 계속 동작합니다."}
            </p>
          </div>
          <Switch.Root
            className="switch"
            checked={!!jev?.enabled}
            aria-label={T.jev}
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
            <b>{T.private}</b>
            <p>이 위키 원본에만 명시적으로 허용합니다. 기본은 꺼짐이며 Jev를 끄면 함께 꺼집니다.</p>
          </div>
          <Switch.Root
            className="switch"
            checked={!!jev?.sources?.find((s) => s.source_id === "local-wiki")?.enabled}
            disabled={!jev?.enabled || !jev?.configured}
            aria-label={T.private}
            onCheckedChange={safe(async (enabled) => {
              if (
                enabled &&
                !confirm("이 위키의 문서 내용을 Jev로 전송하도록 명시적으로 허용할까요?")
              )
                return;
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
        <h3>이 문서의 자동 변경</h3>
        {annotations?.derived && (
          <>
            <p className="none">
              {annotations.derived.provider} ·{" "}
              {new Date(annotations.derived.applied).toLocaleString()} · 규칙{" "}
              {annotations.derived.rule_version}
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
                      현재 Markdown의 태그 또는 문서 이름 신호 · 문서 v
                      {annotations.derived?.source_rev}
                    </p>
                    <div className="acts">
                      <Button onClick={safe(() => undoDerived(kind, value))}>실행 취소</Button>
                      <Button onClick={safe(() => override(kind, value))}>직접 정하기</Button>
                    </div>
                  </div>
                </div>
              )),
            )}
            {annotations.related.map((r) => (
              <div className="log" key={r.target}>
                <Icon name="links" />
                <div>
                  <b>{notes.find((n) => n.id === r.target)?.title || "관련 문서"}</b>
                  <p>{r.provider} · 서로 공유한 신호 · 자동 연결</p>
                  <Button onClick={safe(() => undoDerived("related", r.target))}>실행 취소</Button>
                </div>
              </div>
            ))}
          </>
        )}
        {!annotations?.derived && (
          <p className="none">자동 변경이 없습니다. 문서 저장 후 백그라운드에서 갱신됩니다.</p>
        )}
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
              notify("직접 정한 태그와 분류를 보존합니다.");
            })}
          >
            <h3>직접 정하기</h3>
            <label>
              태그
              <input
                className="field"
                aria-label="직접 태그"
                value={manualTags}
                onChange={(e) => setManualTags(e.target.value)}
              />
            </label>
            <label>
              분류 · 문서함
              <input
                className="field"
                aria-label="직접 분류"
                value={manualCategory}
                onChange={(e) => setManualCategory(e.target.value)}
              />
            </label>
            <Button className="line" type="submit">
              직접 설정 저장
            </Button>
          </form>
        )}
        <Button
          className="line"
          onClick={safe(async () => {
            await api("/reindex", { method: "POST" });
            notify("재색인을 요청했습니다.");
          })}
        >
          재색인
        </Button>
      </Modal>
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
