import * as MD from "../domain/markdown";
import type { MarkdownBlock } from "../contracts/markdown";
import type { WikiClient } from "../contracts/wiki";
import { isComposing } from "./events";
import React, { useEffect, useRef, useState } from "react";
import { replaceSlice } from "../domain/document";
import { Crepe } from "@milkdown/crepe";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as ContextMenu from "@radix-ui/react-context-menu";
import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/frame.css";
const kinds: Record<string, string> = {
  p: "본문",
  h1: "H1",
  h2: "H2",
  h3: "H3",
  h4: "H4",
  h5: "H5",
  h6: "H6",
  ul: "목록",
  ol: "번호",
  todo: "할 일",
  quote: "인용",
  code: "코드",
  table: "표",
  hr: "구분",
  raw: "원문",
  meta: "속성",
};
function unsafe(source: string) {
  return (
    source.includes("[[") ||
    /\{[^\n]*\}|<\/?[A-Za-z]|^\s*(import|export)\s|!\[|^\s*\[[^\]]+\]:/m.test(source)
  );
}
export function supported(block: MarkdownBlock, raw: string) {
  return !["raw", "meta"].includes(block.type) && !unsafe(raw.slice(block.start, block.end));
}
function SliceEditor({
  slice,
  onChange,
  onDone,
  onReady,
}: {
  slice: string;
  onChange: (value: string) => void;
  onDone: () => void;
  onReady: (reader: (() => string) | null) => void;
}) {
  const root = useRef<HTMLDivElement>(null),
    change = useRef(onChange),
    initial = useRef(slice);
  change.current = onChange;
  useEffect(() => {
    if (!root.current) return;
    let disposed = false,
      ready = false;
    const instance = new Crepe({
      root: root.current,
      defaultValue: initial.current,
      preserveSource: true,
      ariaLabel: "블록 편집기",
      exclude: ["Html", "Image"],
      features: {
        [Crepe.Feature.Mdx]: false,
        [Crepe.Feature.AI]: false,
        [Crepe.Feature.ImageBlock]: false,
        [Crepe.Feature.Latex]: false,
        [Crepe.Feature.CodeMirror]: false,
        [Crepe.Feature.TopBar]: false,
      },
    });
    const read = () =>
      MD.applyLf(
        initial.current,
        instance
          .getMarkdown()
          .replace(/\r?\n$/, "")
          .replace(/\r\n?/g, "\n"),
      );
    instance.on((l) =>
      l.markdownUpdated(() => {
        if (!ready || disposed) return;
        change.current(read());
      }),
    );
    instance.create().then(() => {
      ready = true;
      if (!disposed) {
        onReady(read);
        root.current?.querySelector<HTMLElement>("[contenteditable]")?.focus();
      }
    });
    return () => {
      disposed = true;
      onReady(null);
      instance.destroy();
    };
  }, []);
  return (
    <div
      onKeyDown={(e) => {
        if (isComposing(e)) return;
        if (e.key === "Escape") {
          e.preventDefault();
          onDone();
        }
      }}
    >
      <div ref={root} />
      <p className="none block-note">
        Milkdown 블록 편집 · Esc로 나가기 · 이 블록 외의 원문은 바뀌지 않습니다.
      </p>
    </div>
  );
}
export function Blocks({
  raw,
  setRaw,
  api,
  documentKey,
  onSection,
}: {
  raw: string;
  setRaw: (value: string) => void;
  api: WikiClient;
  documentKey: string;
  onSection?: (value: string) => void;
}) {
  const [selected, select] = useState<number | null>(null),
    [html, setHtml] = useState<string[]>([]),
    [draft, setDraft] = useState(false);
  const rawRef = useRef(raw),
    range = useRef<{
      start: number;
      end: number;
    } | null>(null),
    reader = useRef<(() => string) | null>(null);
  rawRef.current = raw;
  const blocks = MD.parse(raw);
  useEffect(() => {
    select(null);
    setDraft(false);
    setHtml([]);
  }, [documentKey]);
  useEffect(() => {
    let disposed = false;
    const timer = setTimeout(
      () =>
        api("/preview-blocks", {
          method: "POST",
          body: { blocks: blocks.map((b) => raw.slice(b.start, b.end)) },
        })
          .then((r) => {
            if (!disposed) setHtml(r.html);
          })
          .catch(() => {
            if (!disposed) setHtml([]);
          }),
      180,
    );
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [raw, documentKey]);
  function patch(text: string) {
    const r = range.current;
    if (!r) return rawRef.current;
    const next = replaceSlice(rawRef.current, r.start, r.end, text);
    r.end = r.start + text.length;
    if (next !== rawRef.current) {
      rawRef.current = next;
      setRaw(next);
    }
    return next;
  }
  useEffect(() => {
    const flush = () => (reader.current ? patch(reader.current()) : rawRef.current);
    window.wikiFlushBlock = flush;
    return () => {
      if (window.wikiFlushBlock === flush) delete window.wikiFlushBlock;
    };
  }, []);
  function edit(b: MarkdownBlock) {
    select(b.start);
    range.current = { start: b.start, end: b.end };
    const preceding = blocks.filter((x) => x.start <= b.start && /^h/.test(x.type)).at(-1);
    onSection?.(preceding ? MD.plain(raw.slice(preceding.start, preceding.end)) : "");
  }
  function move(b: MarkdownBlock, delta: number) {
    select(null);
    let i = blocks.findIndex((x) => x.start === b.start),
      other = blocks[i + delta];
    if (!other) return;
    let a = delta < 0 ? other : b,
      z = delta < 0 ? b : other;
    setRaw(
      raw.slice(0, a.start) +
        raw.slice(z.start, z.end) +
        raw.slice(a.end, z.start) +
        raw.slice(a.start, a.end) +
        raw.slice(z.end),
    );
  }
  function remove(b: MarkdownBlock) {
    select(null);
    setRaw(raw.slice(0, b.start) + raw.slice(b.end));
  }
  function menuItems(b: MarkdownBlock, Item: typeof Menu.Item | typeof ContextMenu.Item) {
    return (
      <>
        <Item className="it" onSelect={() => edit(b)}>
          편집
        </Item>
        <Item className="it" disabled={b === blocks[0]} onSelect={() => move(b, -1)}>
          위로 이동
        </Item>
        <Item className="it" disabled={b === blocks.at(-1)} onSelect={() => move(b, 1)}>
          아래로 이동
        </Item>
        <Item className="it del" onSelect={() => remove(b)}>
          블록 삭제
        </Item>
      </>
    );
  }
  return (
    <div className="md" id="blocks" role="list" aria-label="문서 블록">
      {blocks.map((b, i) => {
        if (selected !== null && b.start > selected && b.start < (range.current?.end ?? -1))
          return null;
        const slice = raw.slice(b.start, b.end),
          sourceOnly = !supported(b, raw),
          editing = selected === b.start;
        return (
          <ContextMenu.Root key={documentKey + ":" + b.start}>
            <ContextMenu.Trigger asChild>
              <div
                className={"blk" + (editing ? " edit" : "")}
                data-t={b.type}
                role="listitem"
                tabIndex={0}
                data-start={b.start}
                onDoubleClick={() => edit(b)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget || isComposing(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    edit(b);
                  }
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    if (e.altKey) move(b, e.key === "ArrowDown" ? 1 : -1);
                    else
                      document
                        .querySelectorAll<HTMLElement>(".blk")
                        [i + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
                  }
                }}
              >
                <Menu.Root>
                  <Menu.Trigger
                    className="kind"
                    aria-label={(sourceOnly ? "원문" : kinds[b.type]) + " 블록 메뉴"}
                  >
                    {sourceOnly ? "원문" : kinds[b.type]}
                  </Menu.Trigger>
                  <Menu.Portal>
                    <Menu.Content className="pop" side="left">
                      {menuItems(b, Menu.Item)}
                    </Menu.Content>
                  </Menu.Portal>
                </Menu.Root>
                {editing ? (
                  sourceOnly ? (
                    <textarea
                      aria-label="원문 블록"
                      value={slice}
                      onChange={(e) => patch(MD.applyLf(slice, e.target.value))}
                      onKeyDown={(e) => {
                        if (e.key === "Escape" && !isComposing(e)) select(null);
                      }}
                      autoFocus
                    />
                  ) : (
                    <SliceEditor
                      slice={slice}
                      onReady={(read) => (reader.current = read)}
                      onChange={patch}
                      onDone={() => select(null)}
                    />
                  )
                ) : sourceOnly ? (
                  <div className="raw">
                    <span>원문 그대로 보존</span>
                    <pre>{slice}</pre>
                  </div>
                ) : (
                  <div dangerouslySetInnerHTML={{ __html: html[i] || "<p>…</p>" }} />
                )}
              </div>
            </ContextMenu.Trigger>
            <ContextMenu.Portal>
              <ContextMenu.Content className="pop">
                {menuItems(b, ContextMenu.Item)}
              </ContextMenu.Content>
            </ContextMenu.Portal>
          </ContextMenu.Root>
        );
      })}
      {draft ? (
        <textarea
          aria-label="새 블록"
          placeholder="새 블록을 입력하세요"
          autoFocus
          onChange={(e) => {
            if (e.target.value) {
              setRaw(raw + (raw ? MD.eol(raw).repeat(2) : "") + e.target.value);
              setDraft(false);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") setDraft(false);
          }}
        />
      ) : (
        <button
          className="btn addblk"
          onClick={() => {
            select(null);
            setDraft(true);
          }}
        >
          ＋ 블록 추가
        </button>
      )}
    </div>
  );
}
