import React, { useEffect, useId, useRef, useState } from "react";
import type { Citation, Note, NoteSummary, WikiClient } from "../contracts/wiki";
import { isComposing, errorMessage } from "./events";
import { accessFailure, citationLink } from "./note-navigation";

type Scope = "pages" | "content";
type Mode = "hybrid" | "keyword" | "semantic";

/** Read-only command surface. Every open/copy revalidates through the scoped API. */
export function CommandSearch({
  api,
  notes,
  semantic,
  onOpen,
  onClose,
  onAccessDenied,
  onUnavailable,
  onCopied,
  searchIcon,
  closeIcon,
}: {
  api: WikiClient;
  notes: NoteSummary[];
  semantic: boolean;
  onOpen: (id: string, options?: { anchor?: string | null; revision?: number }) => Promise<void>;
  onClose: () => void;
  onAccessDenied: () => void;
  onUnavailable?: (id: string) => void;
  onCopied: (message: string) => void;
  searchIcon: React.ReactNode;
  closeIcon: React.ReactNode;
}) {
  const [query, setQuery] = useState(""),
    [scope, setScope] = useState<Scope>("pages"),
    [mode, setMode] = useState<Mode>("hybrid"),
    [results, setResults] = useState<Citation[]>([]),
    [selected, setSelected] = useState<Citation | null>(null),
    [active, setActive] = useState(0),
    [busy, setBusy] = useState(false),
    [searched, setSearched] = useState(false),
    [error, setError] = useState(""),
    [blocked, setBlocked] = useState(new Set<string>());
  const generation = useRef(0),
    previewGeneration = useRef(0),
    input = useRef<HTMLInputElement>(null),
    composing = useRef(false),
    composingKey = useRef(false);
  const id = useId(),
    listId = id + "-results";
  const visibleIds = new Set(notes.map((note) => note.id)),
    previousIds = useRef(visibleIds);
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
    },
    [],
  );
  useEffect(() => {
    if ([...previousIds.current].some((noteId) => !visibleIds.has(noteId))) invalidate();
    previousIds.current = visibleIds;
  }, [notes]);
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
  function unavailable(e: unknown, noteId?: string) {
    setError(errorMessage(e));
    setSelected(null);
    setActive(0);
    previewGeneration.current++;
    if (accessFailure(e)) {
      if (noteId) {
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
      setError("찾을 단어나 질문을 입력하세요.");
      return;
    }
    const current = generation.current;
    setBusy(true);
    setSearched(true);
    try {
      const found = await api<Citation[]>(`/search?q=${encodeURIComponent(query)}&mode=${mode}`);
      if (current !== generation.current) return;
      // /notes is a bounded navigation list, not an exhaustive authorization set.
      // The scoped search response is authoritative; preview/open recheck live access.
      setResults(found);
      setActive(0);
    } catch (e) {
      if (current === generation.current) unavailable(e);
    } finally {
      if (current === generation.current) setBusy(false);
    }
  }
  async function preview(item: Citation) {
    const current = generation.current,
      ticket = ++previewGeneration.current;
    setSelected(null);
    try {
      const note = await api<Note>("/notes/" + item.id);
      if (current === generation.current && ticket === previewGeneration.current)
        setSelected({ ...item, title: note.title });
    } catch (e) {
      if (current === generation.current && ticket === previewGeneration.current)
        unavailable(e, item.id);
    }
  }
  async function open(noteId: string, item?: Citation) {
    const current = generation.current;
    try {
      await onOpen(noteId, item ? { anchor: item.anchor, revision: item.revision } : {});
    } catch (e) {
      if (current === generation.current) unavailable(e, noteId);
    }
  }
  async function copy(item: Citation) {
    const current = generation.current;
    try {
      const note = await api<Note>("/notes/" + item.id);
      if (current !== generation.current) return;
      await navigator.clipboard.writeText(citationLink({ ...item, title: note.title }));
      onCopied("출처 링크를 복사했습니다.");
    } catch (e) {
      if (current === generation.current) unavailable(e, item.id);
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
    >
      <form
        className="q"
        onSubmit={(e) => {
          e.preventDefault();
          if (!composing.current && !composingKey.current) openActive();
        }}
      >
        {searchIcon}
        <span className="vh" id="search-field-label" lang="en">
          Search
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
          lang={query ? "" : "ko"}
          placeholder="문서, 문장, 질문으로 찾기"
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
        <button type="button" className="btn icon" aria-label="Close" lang="en" onClick={onClose}>
          {closeIcon}
        </button>
      </form>
      <div className="command-scope" role="group" aria-label="Search scope" lang="en">
        <button type="button" aria-pressed={scope === "pages"} onClick={() => changeScope("pages")}>
          Quick switch
        </button>
        <button
          type="button"
          aria-pressed={scope === "content"}
          onClick={() => changeScope("content")}
        >
          Search content
        </button>
      </div>
      <div className="opts">
        {scope === "content" ? (
          <>
            <div className="seg" role="group" aria-label="검색 방식">
              {(
                [
                  ["hybrid", "통합"],
                  ["keyword", "단어"],
                  ["semantic", "의미"],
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
              검색
            </button>
          </>
        ) : (
          <p className="hint">
            제목으로 빠르게 이동합니다. 문장이나 질문은 Search content에서 찾으세요.
          </p>
        )}
      </div>
      <p className="hint command-state" role={error ? "alert" : "status"} aria-live="polite">
        {error ||
          (busy
            ? "검색 중…"
            : scope === "pages"
              ? `${matchingPages.length}개의 보이는 문서 · ↑↓ 선택 · Enter 열기`
              : !semantic
                ? "의미 색인이 오프라인입니다. 단어 검색을 계속합니다."
                : "문서 · 섹션 · 버전이 모든 결과에 표시됩니다.")}
      </p>
      <div className={"cols" + (!selected ? " command-no-preview" : "")}>
        <div className="list" id={listId} role="listbox" aria-label="검색 결과" aria-busy={busy}>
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
                  <b lang="">{page.title || "Untitled"}</b>
                  <span lang="en">Revision {page.rev}</span>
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
                  </div>
                  <p lang="">{item.snippet}</p>
                  <div className="src">
                    <span lang="">#{item.anchor}</span>
                    <span>색인 v{item.revision}</span>
                    <span>
                      L{item.start_line}–{item.end_line}
                    </span>
                  </div>
                </div>
              ))}
          {!count && !busy && !error && (
            <p className="none">
              {scope === "pages"
                ? "일치하는 문서가 없습니다. Search content로 본문을 검색하세요."
                : searched
                  ? "결과가 없습니다. 다른 단어나 검색 방식을 시도하세요."
                  : "단어 또는 질문을 입력하고 검색하세요."}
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
            <p className="hint">
              색인 버전의 문단입니다. 열 때 최신 접근 권한과 문서를 확인합니다.
            </p>
            <div className="acts">
              <button
                className="btn pri"
                type="button"
                onClick={() => void open(selected.id, selected)}
              >
                이 문단 열기
              </button>
              <button className="btn line" type="button" onClick={() => void copy(selected)}>
                출처 링크 복사
              </button>
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}
