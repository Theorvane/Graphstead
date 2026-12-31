import React, { useEffect, useId, useRef, useState } from "react";
import type { Citation, Note, NoteSummary, SearchFilters, WikiClient } from "../contracts/wiki";
import { isComposing, errorMessage } from "./events";
import { accessFailure, citationLink } from "./note-navigation";

type Scope = "pages" | "content";
export type Mode = "hybrid" | "keyword" | "semantic";
type FilterChipKey = "updated" | "source" | "folder" | "collection";
type FilterValues = Required<SearchFilters>;
const emptyFilters: FilterValues = {
  updated_after: "",
  updated_before: "",
  source: "",
  parent_id: "",
  collection_id: "",
};
const filterFields: Record<FilterChipKey, (keyof FilterValues)[]> = {
  updated: ["updated_after", "updated_before"],
  source: ["source"],
  folder: ["parent_id"],
  collection: ["collection_id"],
};

export type SearchSeed = { query: string; mode: Mode; scope?: Scope };
const copyText = {
  ko: {
    search: "검색",
    close: "닫기",
    scope: "검색 범위",
    quick: "빠른 이동",
    content: "본문 검색",
    placeholder: "문서, 문장, 질문으로 찾기",
    mode: "검색 방식",
    hybrid: "통합",
    keyword: "단어",
    semantic: "의미",
    quickHint: "제목으로 빠르게 이동하거나 본문을 검색하세요.",
    loading: "검색 중…",
    provenance: "문서 · 섹션 · 버전이 모든 결과에 표시됩니다.",
    results: "검색 결과",
    untitled: "제목 없음",
    revision: "버전",
    indexed: "색인",
    noPages: "일치하는 문서가 없습니다. 본문 검색을 사용하세요.",
    noResults: "결과가 없습니다. 다른 검색어를 사용하세요.",
    prompt: "단어 또는 질문을 입력하고 검색하세요.",
    emptyQuery: "찾을 단어나 질문을 입력하세요.",
    previewHint: "출처 버전의 문단입니다. 열 때 최신 접근 권한과 문서를 확인합니다.",
    open: "이 문단 열기",
    copyLink: "출처 링크 복사",
    copied: "출처 링크를 복사했습니다.",
    lexical: "단어",
    vector: "의미",
    graph: "연결",
    source: "출처",
    range: "범위",
    version: "버전",
    copyRag: "검색 RAG 컨텍스트 복사",
    stale: "검색 결과나 접근 권한이 변경되었습니다. 다시 검색하세요.",
    copying: "접근 권한 확인 중…",
    filters: "검색 필터",
    addFilter: "필터 추가",
    filterUpdated: "수정일",
    filterAfter: "이후",
    filterBefore: "이전",
    filterUpdatedAfter: "수정일 이후",
    filterUpdatedBefore: "수정일 이전",
    filterSource: "출처",
    filterSourceValue: "출처 필터 값",
    filterSourcePlaceholder: "예: local-wiki",
    filterFolder: "폴더",
    filterFolderValue: "폴더 필터",
    filterAnyFolder: "모든 폴더",
    filterCollection: "컬렉션",
    filterCollectionValue: "컬렉션 ID",
    filterCollectionPlaceholder: "컬렉션 UUID",
    removeFilter: "필터 지우기",
    filterError:
      "검색 필터가 올바르지 않거나 더 이상 사용할 수 없습니다. 필터를 수정하거나 지우세요.",
  },
  en: {
    search: "Search",
    close: "Close",
    scope: "Search scope",
    quick: "Quick switch",
    content: "Search content",
    placeholder: "Find pages, passages or questions",
    mode: "Search mode",
    hybrid: "Hybrid",
    keyword: "Keyword",
    semantic: "Semantic",
    quickHint: "Switch by title or search page content.",
    loading: "Searching…",
    provenance: "Results include page, section and version.",
    results: "Search results",
    untitled: "Untitled",
    revision: "Revision",
    indexed: "Indexed",
    noPages: "No matching pages. Try Search content.",
    noResults: "No results. Try another query.",
    prompt: "Enter a word or question and search.",
    emptyQuery: "Enter a word or question.",
    previewHint: "This is a source-version passage. Opening rechecks current access and content.",
    open: "Open passage",
    copyLink: "Copy citation link",
    copied: "Citation link copied.",
    lexical: "Keyword",
    vector: "Semantic",
    graph: "Graph",
    source: "Source",
    range: "Range",
    version: "Version",
    copyRag: "Copy search RAG context",
    stale: "Results or access changed. Search again.",
    copying: "Checking access…",
    filters: "Search filters",
    addFilter: "Add filter",
    filterUpdated: "Updated",
    filterAfter: "From",
    filterBefore: "To",
    filterUpdatedAfter: "Updated after",
    filterUpdatedBefore: "Updated before",
    filterSource: "Source",
    filterSourceValue: "Source filter value",
    filterSourcePlaceholder: "e.g. local-wiki",
    filterFolder: "Folder",
    filterFolderValue: "Folder filter",
    filterAnyFolder: "Any folder",
    filterCollection: "Collection",
    filterCollectionValue: "Collection ID",
    filterCollectionPlaceholder: "Collection UUID",
    removeFilter: "Remove filter",
    filterError: "Search filter is invalid or no longer available. Adjust or remove the filter.",
  },
};
type Labels = typeof copyText.en;
function Literal({ text, query, enabled }: { text: string; query: string; enabled: boolean }) {
  const i = enabled && query ? text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase()) : -1;
  return i < 0 ? (
    <>{text}</>
  ) : (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + query.length)}</mark>
      {text.slice(i + query.length)}
    </>
  );
}
/** Read-only command surface. Every open/copy revalidates through the scoped API. */
export function CommandSearch({
  api,
  notes,
  onOpen,
  onClose,
  onAccessDenied,
  onUnavailable,
  onCopied,
  searchIcon,
  closeIcon,
  language = "ko",
  labels,
  seed,
  getContextKey = () => "default",
  enableRagCopy = false,
  revalidateContext,
  formatError = errorMessage,
}: {
  api: WikiClient;
  notes: NoteSummary[];
  onOpen: (id: string, options?: { anchor?: string | null; revision?: number }) => Promise<void>;
  onClose: () => void;
  onAccessDenied: () => void;
  onUnavailable?: (id: string) => void;
  onCopied: (message: string) => void;
  searchIcon: React.ReactNode;
  closeIcon: React.ReactNode;
  language?: "en" | "ko";
  labels?: Partial<Labels>;
  seed?: SearchSeed;
  getContextKey?: () => string;
  enableRagCopy?: boolean;
  revalidateContext?: (signal?: AbortSignal) => Promise<boolean>;
  formatError?: (error: unknown) => string;
}) {
  const L = { ...copyText[language], ...labels };
  const [query, setQuery] = useState(seed?.query || ""),
    [scope, setScope] = useState<Scope>(seed?.scope || (seed?.query ? "content" : "pages")),
    [mode, setMode] = useState<Mode>(seed?.mode || "hybrid"),
    [results, setResults] = useState<Citation[]>([]),
    [selected, setSelected] = useState<Citation | null>(null),
    [active, setActive] = useState(0),
    [busy, setBusy] = useState(false),
    [copying, setCopying] = useState(false),
    [searched, setSearched] = useState(false),
    [error, setError] = useState(""),
    [blocked, setBlocked] = useState(new Set<string>()),
    [filters, setFilters] = useState<FilterValues>(emptyFilters),
    [activeFilters, setActiveFilters] = useState<FilterChipKey[]>([]);
  const generation = useRef(0),
    copyTicket = useRef(0),
    copyAbort = useRef<AbortController | null>(null),
    copyingRef = useRef(false),
    previewGeneration = useRef(0),
    input = useRef<HTMLInputElement>(null),
    composing = useRef(false),
    composingKey = useRef(false);
  const id = useId(),
    listId = id + "-results";
  const visibleIds = new Set(notes.map((note) => note.id)),
    previousIds = useRef(visibleIds);
  const contextKey = getContextKey(),
    previousContext = useRef(contextKey);
  const parentIds = new Set(notes.map((note) => note.parent_id).filter(Boolean)),
    folders = notes.filter((note) => parentIds.has(note.id));
  const missingFolder = Boolean(
    filters.parent_id && !folders.some((folder) => folder.id === filters.parent_id),
  );
  const matchingPages = notes.filter(
    (n) =>
      !blocked.has(n.id) && n.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()),
  );
  const pages = matchingPages.slice(0, 30);
  const count = scope === "pages" ? pages.length : results.length;
  useEffect(
    () => () => {
      generation.current++;
      previewGeneration.current++;
      copyAbort.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if ([...previousIds.current].some((noteId) => !visibleIds.has(noteId))) invalidate();
    previousIds.current = visibleIds;
  }, [notes]);
  useEffect(() => {
    if (previousContext.current !== contextKey) {
      previousContext.current = contextKey;
      invalidate();
    }
  }, [contextKey]);
  useEffect(() => {
    const option = document.getElementById(`${id}-option-${active}`),
      list = document.getElementById(listId);
    if (!option || !list) return;
    const item = option.getBoundingClientRect(),
      bounds = list.getBoundingClientRect();
    if (item.top < bounds.top) list.scrollTop += item.top - bounds.top;
    else if (item.bottom > bounds.bottom) list.scrollTop += item.bottom - bounds.bottom;
  }, [active, id]);
  function invalidate() {
    generation.current++;
    copyAbort.current?.abort();
    copyTicket.current++;
    copyingRef.current = false;
    setCopying(false);
    previewGeneration.current++;
    setResults([]);
    setSelected(null);
    setBusy(false);
    setSearched(false);
    setError("");
    setActive(0);
  }
  function changeScope(value: Scope) {
    invalidate();
    setScope(value);
    input.current?.focus();
  }
  function changeMode(value: Mode) {
    invalidate();
    setMode(value);
  }
  function changeFilter(key: keyof FilterValues, value: string) {
    invalidate();
    setFilters((old) => ({ ...old, [key]: value }));
  }
  function addFilter(key: FilterChipKey) {
    invalidate();
    setActiveFilters((old) => (old.includes(key) ? old : [...old, key]));
  }
  function removeFilter(key: FilterChipKey) {
    invalidate();
    setActiveFilters((old) => old.filter((item) => item !== key));
    setFilters((old) => {
      const next = { ...old };
      for (const field of filterFields[key]) next[field] = "";
      return next;
    });
  }
  function searchPath(q: string, searchMode: Mode, values: FilterValues) {
    let path = `/search?q=${encodeURIComponent(q)}&mode=${searchMode}`;
    for (const key of [
      "updated_after",
      "updated_before",
      "source",
      "parent_id",
      "collection_id",
    ] as const) {
      const value = values[key].trim();
      if (value) path += `&${key}=${encodeURIComponent(value)}`;
    }
    return path;
  }
  function unavailable(e: unknown, noteId?: string) {
    setError(formatError(e));
    setSelected(null);
    setActive(0);
    previewGeneration.current++;
    if (accessFailure(e)) {
      generation.current++;
      setBusy(false);
      if (noteId && Number((e as { status?: unknown }).status) === 404) {
        onUnavailable?.(noteId);
        setBlocked((old) => new Set([...old, noteId]));
        setResults((old) => old.filter((r) => r.id !== noteId));
      } else {
        generation.current++;
        setResults([]);
        setBusy(false);
        onAccessDenied();
      }
    }
  }
  async function search() {
    invalidate();
    if (!query.trim()) {
      setError(L.emptyQuery);
      return;
    }
    const current = generation.current,
      context = getContextKey();
    setBusy(true);
    setSearched(true);
    try {
      const found = await api<Citation[]>(searchPath(query, mode, filters));
      if (current !== generation.current || context !== getContextKey()) return;
      // /notes is a bounded navigation list, not an exhaustive authorization set.
      // The scoped search response is authoritative; preview/open recheck live access.
      setResults(found);
      setActive(0);
    } catch (e) {
      if (current === generation.current && context === getContextKey()) {
        unavailable(e);
        const status = Number((e as { status?: unknown }).status);
        if (status === 400) setError(L.filterError);
        else if (status === 409) setError(L.stale);
      }
    } finally {
      if (current === generation.current && context === getContextKey()) setBusy(false);
    }
  }
  async function preview(item: Citation) {
    const current = generation.current,
      context = getContextKey(),
      ticket = ++previewGeneration.current;
    setSelected(null);
    try {
      const note = await api<Note>("/notes/" + item.id);
      if (
        current === generation.current &&
        context === getContextKey() &&
        ticket === previewGeneration.current
      )
        setSelected({ ...item, title: note.title });
    } catch (e) {
      if (
        current === generation.current &&
        context === getContextKey() &&
        ticket === previewGeneration.current
      )
        unavailable(e, item.id);
    }
  }
  async function open(noteId: string, item?: Citation) {
    const current = generation.current,
      context = getContextKey();
    try {
      await onOpen(noteId, item ? { anchor: item.anchor, revision: item.revision } : {});
    } catch (e) {
      if (current === generation.current && context === getContextKey()) unavailable(e, noteId);
    }
  }
  async function copy(item: Citation) {
    const current = generation.current,
      context = getContextKey();
    try {
      const note = await api<Note>("/notes/" + item.id);
      if (current !== generation.current || context !== getContextKey()) return;
      await navigator.clipboard.writeText(citationLink({ ...item, title: note.title }));
      onCopied(L.copied);
    } catch (e) {
      if (current === generation.current && context === getContextKey()) unavailable(e, item.id);
    }
  }
  async function copyContext() {
    if (copyingRef.current || busy || !results.length) return;
    if (!revalidateContext) {
      setError(L.stale);
      return;
    }
    const ticket = ++copyTicket.current;
    const controller = new AbortController();
    copyAbort.current = controller;
    copyingRef.current = true;
    const current = generation.current,
      context = getContextKey(),
      requestQuery = query,
      requestMode = mode,
      requestFilters = { ...filters };
    const signature = (items: Citation[]) =>
      JSON.stringify(
        items
          .slice(0, 8)
          .map((item) => [
            item.citation_id,
            item.id,
            item.title,
            item.heading,
            item.revision,
            item.anchor,
            item.start_line,
            item.end_line,
            item.content_hash,
            item.model_version,
            item.retrieval,
            item.passage || item.snippet,
          ]),
      );
    const snapshot = signature(results),
      valid = () =>
        ticket === copyTicket.current &&
        current === generation.current &&
        context === getContextKey();
    setCopying(true);
    setError("");
    const contextReady = async () => {
      const allowed = await revalidateContext(controller.signal);
      if (!valid()) return false;
      if (!allowed) {
        invalidate();
        setError(L.stale);
        return false;
      }
      return true;
    };
    try {
      if (!(await contextReady())) return;
      const fresh = await api<Citation[]>(searchPath(requestQuery, requestMode, requestFilters), {
        signal: controller.signal,
      });
      if (!valid()) return;
      if (signature(fresh) !== snapshot) {
        invalidate();
        setError(L.stale);
        return;
      }
      for (const item of fresh.slice(0, 8)) {
        try {
          const live = await api<Note>("/notes/" + item.id, { signal: controller.signal });
          if (!valid()) return;
          if (live.rev !== item.revision || live.title !== item.title) {
            invalidate();
            setError(L.stale);
            return;
          }
        } catch (error) {
          if (valid()) unavailable(error, item.id);
          return;
        }
        if (!valid()) return;
      }
      if (!(await contextReady())) return;
      await navigator.clipboard.writeText(
        fresh
          .slice(0, 8)
          .map(
            (item, index) =>
              `### [${index + 1}] ${item.title} § ${item.heading} (v${item.revision}, L${item.start_line}–${item.end_line})\nCitation: \`${citationLink(item)}\`\n\n${item.passage || item.snippet}`,
          )
          .join("\n\n---\n\n"),
      );
      if (valid())
        onCopied(language === "ko" ? "검색 컨텍스트를 복사했습니다." : "Search context copied.");
    } catch (error) {
      if (valid()) {
        const status = Number((error as { status?: unknown }).status);
        if (status === 400 || status === 409) {
          invalidate();
          setError(status === 400 ? L.filterError : L.stale);
        } else {
          unavailable(error);
        }
      }
    } finally {
      if (ticket === copyTicket.current) {
        copyingRef.current = false;
        setCopying(false);
      }
    }
  }
  function activate(index: number) {
    setActive(index);
    if (scope === "content" && results[index]) void preview(results[index]);
  }
  function openActive() {
    if (busy) return;
    if (scope === "pages" && pages[active]) void open(pages[active].id);
    else if (scope === "content" && results[active]) void open(results[active].id, results[active]);
    else if (scope === "content") void search();
  }
  function keys(e: React.KeyboardEvent) {
    if (isComposing(e)) return;
    // Leave native text editing keys intact; Alt+Home/End navigates the list.
    if (e.target === input.current && !e.altKey && ["Home", "End"].includes(e.key)) return;
    if (e.altKey && e.key.toLowerCase() === "m") {
      e.preventDefault();
      changeMode(mode === "hybrid" ? "keyword" : mode === "keyword" ? "semantic" : "hybrid");
      return;
    }
    if (count && ["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      activate(
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? count - 1
            : (active + (e.key === "ArrowDown" ? 1 : count - 1)) % count,
      );
      input.current?.focus();
    }
  }
  return (
    <div
      className="sr command-search"
      onKeyDown={(e) => {
        if (e.altKey) keys(e);
      }}
      lang={language}
    >
      <form
        className="q"
        onSubmit={(e) => {
          e.preventDefault();
          if (!composing.current && !composingKey.current) openActive();
        }}
      >
        {searchIcon}
        <span className="vh" id="search-field-label" lang={language}>
          {L.search}
        </span>
        <input
          ref={input}
          autoFocus
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={count > 0}
          aria-controls={listId}
          aria-activedescendant={count ? `${id}-option-${Math.min(active, count - 1)}` : undefined}
          aria-labelledby="search-field-label"
          lang={query ? "" : language}
          placeholder={L.placeholder}
          value={query}
          onChange={(e) => {
            invalidate();
            setQuery(e.target.value);
          }}
          onCompositionStart={() => {
            composing.current = true;
          }}
          onCompositionEnd={() => {
            composing.current = false;
            composingKey.current = false;
          }}
          onKeyDown={(e) => {
            composingKey.current = isComposing(e);
            if (!e.altKey) keys(e);
          }}
        />
        <button
          type="button"
          className="btn icon"
          aria-label={L.close}
          lang={language}
          onClick={onClose}
        >
          {closeIcon}
        </button>
      </form>
      <div className="command-scope" role="group" aria-label={L.scope} lang={language}>
        <button type="button" aria-pressed={scope === "pages"} onClick={() => changeScope("pages")}>
          {L.quick}
        </button>
        <button
          type="button"
          aria-pressed={scope === "content"}
          onClick={() => changeScope("content")}
        >
          {L.content}
        </button>
      </div>
      <div className="opts">
        {scope === "content" ? (
          <>
            <div className="seg" role="group" aria-label={L.mode}>
              {(
                [
                  ["hybrid", L.hybrid],
                  ["keyword", L.keyword],
                  ["semantic", L.semantic],
                ] as const
              ).map(([value, label]) => (
                <button
                  type="button"
                  key={value}
                  aria-pressed={mode === value}
                  onClick={() => changeMode(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn line"
              disabled={busy}
              onClick={() => void search()}
            >
              {L.search}
            </button>
            {enableRagCopy && results.length > 0 && (
              <button
                type="button"
                className="btn line command-rag-copy"
                disabled={busy || copying}
                aria-busy={copying}
                onClick={() => void copyContext()}
              >
                {copying ? L.copying : L.copyRag}
              </button>
            )}
          </>
        ) : (
          <p className="hint">{L.quickHint}</p>
        )}
      </div>
      {scope === "content" && (
        <div className="command-filters" role="group" aria-label={L.filters} lang={language}>
          {activeFilters.map((key) => {
            if (key === "updated")
              return (
                <div className="command-chip" data-filter="updated" key={key}>
                  <span className="command-chip-label">{L.filterUpdated}</span>
                  <label className="command-chip-field">
                    <span aria-hidden="true">{L.filterAfter}</span>
                    <input
                      type="date"
                      aria-label={L.filterUpdatedAfter}
                      value={filters.updated_after}
                      onChange={(event) => changeFilter("updated_after", event.target.value)}
                    />
                  </label>
                  <label className="command-chip-field">
                    <span aria-hidden="true">{L.filterBefore}</span>
                    <input
                      type="date"
                      aria-label={L.filterUpdatedBefore}
                      value={filters.updated_before}
                      onChange={(event) => changeFilter("updated_before", event.target.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="command-chip-remove"
                    aria-label={`${L.removeFilter}: ${L.filterUpdated}`}
                    onClick={() => removeFilter("updated")}
                  >
                    ×
                  </button>
                </div>
              );
            if (key === "source")
              return (
                <div className="command-chip" data-filter="source" key={key}>
                  <span className="command-chip-label">{L.filterSource}</span>
                  <input
                    type="text"
                    aria-label={L.filterSourceValue}
                    lang={filters.source ? "" : language}
                    placeholder={L.filterSourcePlaceholder}
                    value={filters.source}
                    onChange={(event) => changeFilter("source", event.target.value)}
                  />
                  <button
                    type="button"
                    className="command-chip-remove"
                    aria-label={`${L.removeFilter}: ${L.filterSource}`}
                    onClick={() => removeFilter("source")}
                  >
                    ×
                  </button>
                </div>
              );
            if (key === "folder")
              return (
                <div className="command-chip" data-filter="folder" key={key}>
                  <span className="command-chip-label">{L.filterFolder}</span>
                  <select
                    aria-label={L.filterFolderValue}
                    value={filters.parent_id}
                    onChange={(event) => changeFilter("parent_id", event.target.value)}
                  >
                    <option value="">{L.filterAnyFolder}</option>
                    {missingFolder && (
                      <option value={filters.parent_id} lang="">
                        {filters.parent_id}
                      </option>
                    )}
                    {folders.map((folder) => (
                      <option key={folder.id} value={folder.id} lang="">
                        {folder.title || L.untitled}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="command-chip-remove"
                    aria-label={`${L.removeFilter}: ${L.filterFolder}`}
                    onClick={() => removeFilter("folder")}
                  >
                    ×
                  </button>
                </div>
              );
            return (
              <div className="command-chip" data-filter="collection" key={key}>
                <span className="command-chip-label">{L.filterCollection}</span>
                <input
                  type="text"
                  aria-label={L.filterCollectionValue}
                  lang={filters.collection_id ? "" : language}
                  placeholder={L.filterCollectionPlaceholder}
                  value={filters.collection_id}
                  onChange={(event) => changeFilter("collection_id", event.target.value)}
                />
                <button
                  type="button"
                  className="command-chip-remove"
                  aria-label={`${L.removeFilter}: ${L.filterCollection}`}
                  onClick={() => removeFilter("collection")}
                >
                  ×
                </button>
              </div>
            );
          })}
          <select
            className="command-add-filter"
            aria-label={L.addFilter}
            value=""
            disabled={activeFilters.length === 4}
            onChange={(event) => {
              const key = event.target.value as FilterChipKey;
              if (key) addFilter(key);
            }}
          >
            <option value="">{L.addFilter}</option>
            {!activeFilters.includes("updated") && (
              <option value="updated">{L.filterUpdated}</option>
            )}
            {!activeFilters.includes("source") && <option value="source">{L.filterSource}</option>}
            {!activeFilters.includes("folder") && <option value="folder">{L.filterFolder}</option>}
            {!activeFilters.includes("collection") && (
              <option value="collection">{L.filterCollection}</option>
            )}
          </select>
        </div>
      )}
      <p className="hint command-state" role={error ? "alert" : "status"} aria-live="polite">
        {error ||
          (busy
            ? L.loading
            : scope === "pages"
              ? language === "ko"
                ? `${matchingPages.length}개의 보이는 문서 · ↑↓ 선택 · Enter 열기`
                : `${matchingPages.length} visible pages · ↑↓ select · Enter open`
              : L.provenance)}
      </p>
      <div className={"cols" + (!selected ? " command-no-preview" : "")}>
        <div className="list" id={listId} role="listbox" aria-label={L.results} aria-busy={busy}>
          {scope === "pages"
            ? pages.map((page, index) => (
                <div
                  className="res quick-page"
                  id={`${id}-option-${index}`}
                  key={page.id}
                  role="option"
                  aria-selected={active === index}
                  data-note-id={page.id}
                  tabIndex={-1}
                  onFocus={() => activate(index)}
                  onClick={() => void open(page.id)}
                  onKeyDown={(e) => {
                    keys(e);
                    if (!isComposing(e) && e.key === "Enter") {
                      e.preventDefault();
                      void open(page.id);
                    }
                  }}
                >
                  <b lang="">{page.title || L.untitled}</b>
                  <span lang={language}>
                    {L.revision} {page.rev}
                  </span>
                </div>
              ))
            : results.map((item, index) => (
                <div
                  className="res"
                  id={`${id}-option-${index}`}
                  key={item.citation_id}
                  role="option"
                  aria-selected={active === index}
                  data-note-id={item.id}
                  tabIndex={-1}
                  onFocus={() => setActive(index)}
                  onClick={() => {
                    activate(index);
                    input.current?.focus();
                  }}
                  onDoubleClick={() => void open(item.id, item)}
                  onKeyDown={(e) => {
                    keys(e);
                    if (!isComposing(e) && e.key === "Enter") {
                      e.preventDefault();
                      void open(item.id, item);
                    }
                  }}
                >
                  <div className="h">
                    <b lang="">{item.title}</b>
                    <i lang="">{item.heading}</i>
                    <div className="why">
                      {item.retrieval?.includes("lexical") && (
                        <span className="kw">{L.lexical}</span>
                      )}
                      {item.retrieval?.includes("vector") && <span className="se">{L.vector}</span>}
                      {item.retrieval?.includes("graph_neighbor") && (
                        <span className="se">{L.graph}</span>
                      )}
                    </div>
                  </div>
                  <p lang="">
                    <Literal
                      text={item.snippet}
                      query={query}
                      enabled={item.retrieval?.includes("lexical") || false}
                    />
                  </p>
                  <div className="src">
                    <span lang="">#{item.anchor}</span>
                    <span>
                      {L.indexed} v{item.revision}
                    </span>
                    <span>
                      L{item.start_line}–{item.end_line}
                    </span>
                  </div>
                </div>
              ))}
          {!count && !busy && !error && (
            <p className="none">
              {scope === "pages" ? L.noPages : searched ? L.noResults : L.prompt}
            </p>
          )}
        </div>
        {scope === "content" && selected && (
          <aside className="cite">
            <h3 lang="">
              {selected.title} <span className="n">v{selected.revision}</span>
            </h3>
            <p lang="">#{selected.anchor}</p>
            <blockquote lang="">{selected.passage || selected.snippet}</blockquote>
            <p className="hint">{L.previewHint}</p>
            <dl>
              <div>
                <dt>{L.source}</dt>
                <dd lang="">Markdown · {selected.heading}</dd>
              </div>
              <div>
                <dt>{L.range}</dt>
                <dd>
                  L{selected.start_line}–{selected.end_line}
                </dd>
              </div>
              <div>
                <dt>{L.version}</dt>
                <dd>{selected.revision}</dd>
              </div>
            </dl>
            <div className="acts">
              <button
                className="btn pri"
                type="button"
                onClick={() => void open(selected.id, selected)}
              >
                {L.open}
              </button>
              <button className="btn line" type="button" onClick={() => void copy(selected)}>
                {L.copyLink}
              </button>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
