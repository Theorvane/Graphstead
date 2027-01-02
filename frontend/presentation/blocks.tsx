import * as MD from "../domain/markdown";
import type { MarkdownBlock } from "../contracts/markdown";
import type { NoteSummary, WikiClient } from "../contracts/wiki";
import { isComposing } from "./events";
import React, { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { replaceSlice } from "../domain/document";
import {
  editingRows,
  movementRows,
  emptyAnchor,
  insertionText,
  reorderRows,
  type BlockRange,
} from "./block-session";
import { Crepe } from "@milkdown/crepe";
import { editorViewCtx } from "@milkdown/kit/core";
import { TextSelection } from "@milkdown/kit/prose/state";
import { EditorView as CodeMirrorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { flip, offset, shift, size } from "@floating-ui/dom";
import { renderBlockMenu } from "./block-menu";
import { citationLink } from "./note-navigation";
import {
  beginDocumentLink,
  LINK_DOCUMENT_KEY,
  LINK_DOCUMENT_SEARCH_LABEL,
  linkDocumentIcon,
  preserveWikilinksInMarkdown,
  type DocumentLinkTarget,
} from "./document-link";
import { DocumentLinkDialog, type SectionLinkSourceContext } from "./document-link-dialog";
import "./block-editor.css";
import * as Menu from "@radix-ui/react-dropdown-menu";
import * as ContextMenu from "@radix-ui/react-context-menu";
import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/frame.css";
const kinds: Record<string, string> = {
  p: "Text",
  h1: "H1",
  h2: "H2",
  h3: "H3",
  h4: "H4",
  h5: "H5",
  h6: "H6",
  ul: "Bullet list",
  ol: "Numbered list",
  todo: "Checklist",
  quote: "Quote",
  code: "Code",
  table: "Table",
  hr: "Divider",
  raw: "Source",
  meta: "Properties",
};
function unsafe(source: string) {
  return (
    source.includes("[[") ||
    /\{[^\n]*\}|<\/?[A-Za-z]|^\s*(import|export)\s|!\[|^\s*\[[^\]]+\]:|^\s*>\s*\[![A-Z]+\]|^\s*:{3,}/m.test(
      source,
    )
  );
}
export function supported(block: MarkdownBlock, raw: string) {
  if (block.type === "code") {
    // Code contents are inert, including braces, HTML and wiki-like strings.
    // Extended fence attributes and incomplete fences stay in source mode.
    const source = raw.slice(block.start, block.end);
    const fence = source.match(/^ {0,3}(`{3,}|~{3,})/);
    return (
      !!fence &&
      /^[\w+.#-]*$/.test(block.lang ?? "") &&
      new RegExp("\\n {0,3}" + fence[1][0] + "{" + fence[1].length + ",}\\s*$").test(source)
    );
  }
  return !["raw", "meta"].includes(block.type) && !unsafe(raw.slice(block.start, block.end));
}
function SliceEditor({
  slice,
  onChange,
  onDone,
  onReady,
  activation,
  onDocumentLink,
  linkDocumentLabel,
  linkDocumentDescription,
}: {
  slice: string;
  onChange: (value: string) => void;
  onDone: () => void;
  onReady: (reader: (() => string) | null) => void;
  activation: { requested: boolean; offset: number | null };
  onDocumentLink?: (target: DocumentLinkTarget) => void;
  linkDocumentLabel: string;
  linkDocumentDescription: string;
}) {
  const root = useRef<HTMLDivElement>(null),
    change = useRef(onChange),
    initial = useRef(slice);
  const composing = useRef(false);
  const escapeInMenu = useRef(false);
  const linkRequestRef = useRef(onDocumentLink);
  const linkCopyRef = useRef({ label: linkDocumentLabel, description: linkDocumentDescription });
  linkCopyRef.current = { label: linkDocumentLabel, description: linkDocumentDescription };
  linkRequestRef.current = onDocumentLink;
  const [copyStatus, setCopyStatus] = useState("");
  change.current = onChange;
  useEffect(() => {
    if (!root.current) return;
    let disposed = false,
      ready = false;
    // Rich node views live inside the language-neutral document. Give their
    // known English controls a local scope without assigning a language to data.
    const scopeControls = () => {
      root.current
        ?.querySelectorAll<HTMLElement>(
          "button, .milkdown-code-block .tools, .milkdown-code-block .language-picker",
        )
        .forEach((control) => {
          control.lang = "en";
        });
      root.current
        ?.querySelectorAll<HTMLElement>(".language-list [data-language]")
        .forEach((option) => option.setAttribute("role", "option"));
    };
    const controlsObserver = new MutationObserver(scopeControls);
    controlsObserver.observe(root.current, { childList: true, subtree: true });
    // Crepe's slash menu listens on window capture. Register first so composition
    // navigation/commit keys cannot be mistaken for menu commands.
    const guardComposition = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        escapeInMenu.current = [
          ...(root.current?.querySelectorAll<HTMLElement>(".milkdown-slash-menu") || []),
        ].some(
          (menu) =>
            menu.getClientRects().length > 0 &&
            getComputedStyle(menu).visibility !== "hidden" &&
            getComputedStyle(menu).display !== "none",
        );
      }
      if (
        root.current?.contains(event.target as Node) &&
        (composing.current || isComposing(event)) &&
        [
          "Enter",
          "Escape",
          "ArrowUp",
          "ArrowDown",
          "ArrowLeft",
          "ArrowRight",
          "Home",
          "End",
          "Tab",
        ].includes(event.key)
      )
        event.stopImmediatePropagation();
    };
    window.addEventListener("keydown", guardComposition, true);
    const styleNonce = document.querySelector<HTMLMetaElement>('meta[name="style-nonce"]')?.content;
    const instance = new Crepe({
      root: root.current,
      defaultValue: initial.current,
      preserveSource: true,
      ariaLabel: "블록 편집기",
      tabIndent: false,
      exclude: ["Html", "Image"],
      features: {
        [Crepe.Feature.Mdx]: false,
        [Crepe.Feature.AI]: false,
        [Crepe.Feature.ImageBlock]: false,
        [Crepe.Feature.Latex]: false,
        [Crepe.Feature.CodeMirror]: true,
        [Crepe.Feature.TopBar]: false,
      },
      featureConfigs: {
        [Crepe.Feature.BlockEdit]: {
          renderMenu: (context) =>
            renderBlockMenu(context, {
              label: (item) =>
                item.key === LINK_DOCUMENT_KEY ? linkCopyRef.current.label : item.label,
              description: (item) =>
                item.key === LINK_DOCUMENT_KEY ? linkCopyRef.current.description : undefined,
            }),
          buildMenu: (builder) => {
            if (!linkRequestRef.current) return;
            builder.getGroup("text").addItem(LINK_DOCUMENT_KEY, {
              label: LINK_DOCUMENT_SEARCH_LABEL,
              icon: linkDocumentIcon,
              onRun: (ctx) => {
                beginDocumentLink(ctx, (target) => linkRequestRef.current?.(target));
              },
            });
          },
          // Canonical row controls own moves; avoid competing nested handles.
          blockHandle: { shouldShow: () => false },
          slashMenu: {
            floatingUIOptions: {
              middleware: [
                flip({ boundary: root.current.closest(".scroll") ?? undefined, padding: 8 }),
                offset(10),
                shift({ boundary: root.current.closest(".scroll") ?? undefined, padding: 8 }),
                size({
                  boundary: root.current.closest(".scroll") ?? undefined,
                  padding: 8,
                  apply({ availableHeight, elements }) {
                    const list =
                      elements.floating.querySelector<HTMLElement>(".block-command-list");
                    if (list)
                      list.style.maxHeight = `${Math.max(40, Math.min(350, availableHeight - (elements.floating.offsetHeight - list.offsetHeight)))}px`;
                  },
                }),
              ],
            },
          },
          textGroup: { label: "Text & structure" },
          listGroup: { label: "Lists & tasks" },
          advancedGroup: { label: "Code & data", image: null, math: null },
        },
        [Crepe.Feature.Toolbar]: {
          boldLabel: "Bold",
          italicLabel: "Italic",
          codeLabel: "Inline code",
          strikethroughLabel: "Strikethrough",
          linkLabel: "Link",
        },
        [Crepe.Feature.CodeMirror]: {
          onCopy: () => setCopyStatus("Code copied."),
          theme: CodeMirrorView.theme({
            "&": { backgroundColor: "var(--surface)", color: "var(--ink)" },
            ".cm-content": { caretColor: "var(--ink)" },
            ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--ink)" },
            ".cm-gutters": {
              backgroundColor: "var(--ground)",
              color: "var(--ink-2)",
              border: "none",
            },
            ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "var(--hover)" },
            "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": {
              backgroundColor: "var(--out-soft)",
            },
          }),
          extensions: [
            ...(styleNonce ? [CodeMirrorView.cspNonce.of(styleNonce)] : []),
            syntaxHighlighting(
              HighlightStyle.define([
                { tag: tags.keyword, color: "var(--tv-accent-soft-fg)", fontWeight: "600" },
                { tag: [tags.number, tags.bool, tags.null], color: "var(--tv-accent-soft-fg)" },
                { tag: [tags.string, tags.typeName], color: "var(--ink)", fontWeight: "500" },
                { tag: tags.comment, color: "var(--ink-2)", fontStyle: "italic" },
              ]),
            ),
          ],
        },
        [Crepe.Feature.Table]: { selectCellOnClick: false },
      },
    });
    preserveWikilinksInMarkdown(instance.editor);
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
        scopeControls();
        onReady(read);
        const editor = root.current?.querySelector<HTMLElement>('[contenteditable="true"]');
        if (editor) editor.lang = "";
        if (editor && activation.requested) {
          const initialBlocks = MD.parse(initial.current);
          const codeOnly = initialBlocks.length === 1 && initialBlocks[0].type === "code";
          if (codeOnly) {
            // Set the canonical selection before focus initializes the lazy
            // code node view. It then receives the code-local position through
            // ProseMirror's supported node-view selection path.
            instance.editor.action((ctx) => {
              const view = ctx.get(editorViewCtx);
              const length = view.state.doc.firstChild?.content.size ?? 0;
              const anchor = 1 + Math.max(0, Math.min(activation.offset ?? 0, length));
              view.dispatch(
                view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor)),
              );
              view.focus();
            });
          } else {
            editor.focus();
            if (activation.offset !== null) placeCaret(editor, activation.offset);
          }
        }
      }
    });
    return () => {
      disposed = true;
      controlsObserver.disconnect();
      onReady(null);
      window.removeEventListener("keydown", guardComposition, true);
      instance.destroy();
    };
  }, []);
  return (
    <div
      className="block-editor-session"
      lang="en"
      onCompositionStartCapture={() => {
        composing.current = true;
      }}
      onCompositionEndCapture={() => {
        composing.current = false;
      }}
      onKeyDown={(e) => {
        if (composing.current || isComposing(e)) return;
        if (e.key === "Escape") {
          if (escapeInMenu.current) return;
          e.preventDefault();
          onDone();
        }
      }}
    >
      <div ref={root} />
      <p className="none block-note">Type / for blocks · Select text to format · Esc to finish</p>
      <span className="vh" role="status" aria-live="polite">
        {copyStatus}
      </span>
    </div>
  );
}

function placeCaret(editor: HTMLElement, offset: number) {
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      return node.parentElement?.closest('[contenteditable="false"],button,[aria-hidden="true"]')
        ? NodeFilter.FILTER_REJECT
        : NodeFilter.FILTER_ACCEPT;
    },
  });
  let node = walker.nextNode(),
    remaining = offset;
  while (node) {
    if (remaining <= (node.textContent?.length || 0)) {
      const selection = window.getSelection();
      selection?.setBaseAndExtent(node, remaining, node, remaining);
      return;
    }
    remaining -= node.textContent?.length || 0;
    node = walker.nextNode();
  }
}

function clickedOffset(event: React.MouseEvent<HTMLElement>): number | null {
  const body = event.currentTarget.querySelector("[data-block-body]");
  const text = body?.querySelector("pre") || body;
  const caretDocument = document as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  };
  const point = document.caretRangeFromPoint?.(event.clientX, event.clientY);
  const position = !point
    ? caretDocument.caretPositionFromPoint?.(event.clientX, event.clientY)
    : null;
  const node = point?.startContainer || position?.offsetNode;
  const offset = point?.startOffset ?? position?.offset;
  if (!text || !node || offset === undefined || !text.contains(node)) return null;
  const before = document.createRange();
  before.selectNodeContents(text);
  before.setEnd(node, offset);
  return before.toString().length;
}

function hasSelection(): boolean {
  const selection = window.getSelection();
  return !!selection && !selection.isCollapsed;
}
export function Blocks({
  raw,
  setRaw,
  api,
  documentKey,
  readOnly = false,
  notes = [],
  notesRequestGenerationRef,
  notesAppliedGeneration = 0,
  onSection,
  sectionLinkSource,
}: {
  raw: string;
  setRaw: (value: string) => void;
  api: WikiClient;
  documentKey: string;
  readOnly?: boolean;
  notes?: NoteSummary[];
  notesRequestGenerationRef?: React.MutableRefObject<number>;
  notesAppliedGeneration?: number;
  onSection?: (value: string) => void;
  sectionLinkSource?: SectionLinkSourceContext;
}) {
  const { t } = useTranslation();
  const empty = MD.parse(raw).length === 0;
  const anchor = emptyAnchor(raw);
  const [selected, select] = useState<number | null>(() => (empty ? anchor : null)),
    [html, setHtml] = useState<string[]>([]),
    [linkPickerOpen, setLinkPickerOpen] = useState(false);
  const pendingLinkRef = useRef<DocumentLinkTarget | null>(null);
  const restoreLinkFocusRef = useRef<(() => void) | null>(null);
  function requestDocumentLink(target: DocumentLinkTarget) {
    pendingLinkRef.current = target;
    restoreLinkFocusRef.current = null;
    setLinkPickerOpen(true);
  }
  function finishDocumentLink(target?: NoteSummary) {
    const pending = pendingLinkRef.current;
    pendingLinkRef.current = null;
    setLinkPickerOpen(false);
    if (!pending) return;
    if (target) {
      try {
        const link = citationLink({ id: target.id, anchor: "", title: target.title });
        restoreLinkFocusRef.current = () => {
          if (!pending.insert(link)) pending.cancel();
        };
        return;
      } catch {}
    }
    restoreLinkFocusRef.current = () => pending.cancel();
  }
  function restoreLinkFocus() {
    const restore = restoreLinkFocusRef.current;
    restoreLinkFocusRef.current = null;
    restore?.();
  }
  useEffect(() => {
    if (!readOnly) return;
    pendingLinkRef.current = null;
    restoreLinkFocusRef.current = null;
    setLinkPickerOpen(false);
  }, [readOnly]);
  useEffect(() => {
    pendingLinkRef.current = null;
    restoreLinkFocusRef.current = null;
    setLinkPickerOpen(false);
  }, [documentKey]);
  const rawRef = useRef(raw),
    range = useRef<BlockRange | null>(
      empty ? { start: anchor, end: anchor, sourceOnly: false } : null,
    ),
    activation = useRef<{ requested: boolean; offset: number | null }>({
      requested: false,
      offset: null,
    }),
    reader = useRef<(() => string) | null>(null);
  const pointer = useRef<{ x: number; y: number } | null>(null);
  const dragged = useRef(false);
  const dragRow = useRef<number | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const [announcement, announce] = useState("");
  const lastRawProp = useRef(raw);
  if (raw !== lastRawProp.current) {
    lastRawProp.current = raw;
    if (!range.current) rawRef.current = raw;
  }
  const blocks = MD.parse(raw);
  const rows = editingRows(blocks, selected === null ? null : range.current);
  useEffect(() => {
    const blank = MD.parse(raw).length === 0;
    range.current = blank && !readOnly ? { start: anchor, end: anchor, sourceOnly: false } : null;
    activation.current.requested = false;
    activation.current.offset = null;
    select(blank && !readOnly ? anchor : null);
    setHtml([]);
  }, [documentKey, readOnly]);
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
    const replacement = insertionText(text, r.separator);
    const next = replaceSlice(rawRef.current, r.start, r.end, replacement);
    r.end = r.start + replacement.length;
    if (next !== rawRef.current) {
      rawRef.current = next;
      setRaw(next);
    }
    return next;
  }
  useEffect(() => {
    if (readOnly) return;
    const flush = () => (reader.current ? patch(reader.current()) : rawRef.current);
    window.wikiFlushBlock = flush;
    return () => {
      if (window.wikiFlushBlock === flush) delete window.wikiFlushBlock;
    };
  }, [readOnly]);
  function edit(b: MarkdownBlock, offset: number | null = null) {
    if (readOnly) return;
    if (selected === b.start) {
      activation.current.requested = true;
      const code =
        b.type === "code" ? document.querySelector<HTMLElement>("#blocks .cm-content") : null;
      (
        code ??
        document.querySelector<HTMLElement>('#blocks [contenteditable="true"], #blocks textarea')
      )?.focus();
      return;
    }
    const previous = range.current ? { ...range.current } : null;
    const before = rawRef.current;
    if (reader.current) patch(reader.current());
    const delta = previous && b.start >= previous.end ? rawRef.current.length - before.length : 0;
    const start = b.start + delta,
      end = b.end + delta;
    range.current = { start, end, sourceOnly: !supported({ ...b, start, end }, rawRef.current) };
    activation.current = { requested: true, offset };
    select(start);
    const preceding = blocks.filter((x) => x.start <= b.start && /^h/.test(x.type)).at(-1);
    onSection?.(preceding ? MD.plain(raw.slice(preceding.start, preceding.end)) : "");
  }
  function insert(after?: MarkdownBlock) {
    if (readOnly) return;
    let at: number | undefined;
    if (after) {
      const { index, current } = commandRows(after);
      at = current[index]?.end;
      if (at === undefined) return;
    }
    if (reader.current) patch(reader.current());
    if (
      at === undefined &&
      range.current &&
      range.current.start === range.current.end &&
      (range.current.separator !== undefined ||
        MD.parse(rawRef.current.slice(range.current.end)).length === 0)
    ) {
      activation.current.requested = true;
      document
        .querySelector<HTMLElement>('#blocks [contenteditable="true"], #blocks textarea')
        ?.focus();
      return;
    }
    const source = rawRef.current;
    const eol = MD.eol(source);
    const blank = MD.parse(source).length === 0;
    const start = at ?? (blank ? emptyAnchor(source) : source.length);
    const before = source.slice(0, start);
    const separator =
      blank || before.endsWith(eol.repeat(2)) ? "" : before.endsWith(eol) ? eol : eol.repeat(2);
    range.current = { start, end: start, sourceOnly: false, separator };
    activation.current = { requested: true, offset: null };
    select(start);
  }
  function finish() {
    if (readOnly) return;
    if (reader.current) patch(reader.current());
    const start = range.current
      ? range.current.start + (range.current.separator?.length || 0)
      : undefined;
    range.current = null;
    select(null);
    requestAnimationFrame(() => {
      if (!range.current)
        document.querySelector<HTMLElement>(`.blk[data-start="${start}"]`)?.focus();
    });
  }
  function commandRows(b: MarkdownBlock, moving = false) {
    const index = rows.findIndex((row) => row.start === b.start);
    // Flushing may change both the session length and every later row offset.
    // Resolve the same displayed row again against the freshly serialized source.
    if (reader.current) patch(reader.current());
    return {
      index,
      current: (moving ? movementRows : editingRows)(MD.parse(rawRef.current), range.current),
    };
  }
  function move(b: MarkdownBlock, delta: number) {
    if (readOnly) return;
    const { index: i, current } = commandRows(b, true);
    if (i < 0) return;
    const row = current[i];
    const other = current[i + delta];
    // Empty editor anchors have no stored content to move.
    if (!row || row.start === row.end || !other || other.start === other.end) return;
    const source = rawRef.current;
    const next = reorderRows(source, current, i, i + delta);
    if (next === source) return;
    range.current = null;
    select(null);
    rawRef.current = next;
    setRaw(next);
    announce(`Block moved to position ${i + delta + 1}.`);
    requestAnimationFrame(() =>
      document.querySelectorAll<HTMLElement>("#blocks > [role=listitem]")[i + delta]?.focus(),
    );
  }
  function remove(b: MarkdownBlock) {
    if (readOnly) return;
    const { index, current } = commandRows(b);
    const row = current[index];
    if (!row) return;
    const source = rawRef.current;
    range.current = null;
    select(null);
    const next = source.slice(0, row.start) + source.slice(row.end);
    rawRef.current = next;
    setRaw(next);
  }
  function menuItems(b: MarkdownBlock, Item: typeof Menu.Item | typeof ContextMenu.Item) {
    const index = rows.findIndex((block) => block.start === b.start);
    const emptyRow = b.start === b.end;
    return (
      <>
        <Item className="it" onSelect={() => edit(b)}>
          Edit block
        </Item>
        <Item className="it" disabled={emptyRow || index <= 0} onSelect={() => move(b, -1)}>
          Move up{" "}
          <span className="block-shortcut" aria-hidden="true">
            Alt ↑
          </span>
        </Item>
        <Item
          className="it"
          disabled={emptyRow || index < 0 || index === rows.length - 1}
          onSelect={() => move(b, 1)}
        >
          Move down{" "}
          <span className="block-shortcut" aria-hidden="true">
            Alt ↓
          </span>
        </Item>
        <Item className="it del" onSelect={() => remove(b)}>
          Delete block
        </Item>
      </>
    );
  }
  return (
    <div
      className={"md" + (empty ? " empty-document" : "")}
      id="blocks"
      data-document-key={documentKey}
      role="list"
      aria-label="문서 블록"
      onPointerDownCapture={(event) => {
        pointer.current = { x: event.clientX, y: event.clientY };
        dragged.current = false;
      }}
      onPointerUpCapture={(event) => {
        const start = pointer.current;
        dragged.current =
          event.pointerType === "mouse" &&
          !!start &&
          Math.hypot(event.clientX - start.x, event.clientY - start.y) > 4;
        pointer.current = null;
      }}
      onClick={(event) => {
        if (readOnly) return;
        if (event.target === event.currentTarget && !dragged.current && !hasSelection()) insert();
      }}
    >
      {rows.map((b, i) => {
        const editing = !readOnly && selected === b.start,
          slice = raw.slice(b.start, editing ? (range.current?.end ?? b.end) : b.end),
          sourceOnly = editing ? range.current?.sourceOnly : !supported(b, raw);
        return (
          <ContextMenu.Root key={documentKey + ":" + b.start}>
            <ContextMenu.Trigger asChild>
              <div
                className={
                  "blk" + (editing ? " edit" : "") + (dropIndex === i ? " block-drop-target" : "")
                }
                data-t={b.type}
                role="listitem"
                tabIndex={readOnly ? -1 : 0}
                data-start={b.start}
                onDragOver={(event) => {
                  if (dragRow.current === null) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setDropIndex(i);
                }}
                onDrop={(event) => {
                  if (dragRow.current === null) return;
                  event.preventDefault();
                  const from = dragRow.current;
                  dragRow.current = null;
                  setDropIndex(null);
                  if (event.dataTransfer.getData("application/x-graphstead-block") !== documentKey)
                    return;
                  const sourceRow = rows[from];
                  if (sourceRow && from !== i) move(sourceRow, i - from);
                }}
                onClick={(event) => {
                  if (
                    readOnly ||
                    !event.currentTarget.contains(event.target as Node) ||
                    dragged.current ||
                    hasSelection() ||
                    (event.target as Element).closest(
                      'button,a,input,textarea,[contenteditable="true"]',
                    )
                  )
                    return;
                  edit(b, clickedOffset(event));
                }}
                onKeyDown={(e) => {
                  if (readOnly || e.target !== e.currentTarget || isComposing(e)) return;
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
                {!readOnly && (
                  <div className="block-gutter" lang="en">
                    <button
                      type="button"
                      className="block-add"
                      aria-label="Add block below"
                      title="Add block below"
                      onClick={() => insert(b)}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M12 5v14M5 12h14" />
                      </svg>
                    </button>
                    <span
                      className="block-handle"
                      aria-hidden="true"
                      title="Drag to move · Alt ↑↓ on a block to move with the keyboard"
                      draggable={b.start !== b.end}
                      onClick={(event) => event.stopPropagation()}
                      onDragStart={(event) => {
                        if (b.start === b.end) {
                          event.preventDefault();
                          return;
                        }
                        dragRow.current = i;
                        event.dataTransfer.effectAllowed = "move";
                        event.dataTransfer.setData("application/x-graphstead-block", documentKey);
                        event.dataTransfer.setData("text/plain", "Graphstead block");
                      }}
                      onDragEnd={() => {
                        dragRow.current = null;
                        setDropIndex(null);
                      }}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true">
                        <path d="M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01" />
                      </svg>
                    </span>
                    <Menu.Root>
                      <Menu.Trigger
                        className="kind block-action-trigger"
                        aria-label={(sourceOnly ? "Source" : kinds[b.type]) + " block actions"}
                        title="Block actions"
                      >
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                          <path d="M5 12h.01M12 12h.01M19 12h.01" />
                        </svg>
                      </Menu.Trigger>
                      <Menu.Portal>
                        <Menu.Content
                          className="pop block-actions"
                          side="bottom"
                          align="start"
                          lang="en"
                        >
                          {menuItems(b, Menu.Item)}
                        </Menu.Content>
                      </Menu.Portal>
                    </Menu.Root>
                  </div>
                )}
                {editing ? (
                  sourceOnly ? (
                    <textarea
                      aria-label="원문 블록"
                      lang=""
                      value={slice}
                      onChange={(e) => patch(MD.applyLf(slice, e.target.value))}
                      onKeyDown={(e) => {
                        if (e.key === "Escape" && !isComposing(e)) finish();
                      }}
                      onFocus={(event) => {
                        if (activation.current.offset !== null) {
                          event.currentTarget.setSelectionRange(
                            activation.current.offset,
                            activation.current.offset,
                          );
                          activation.current.offset = null;
                        }
                      }}
                      autoFocus
                    />
                  ) : (
                    <SliceEditor
                      slice={slice}
                      onReady={(read) => (reader.current = read)}
                      onChange={patch}
                      onDone={finish}
                      activation={activation.current}
                      onDocumentLink={requestDocumentLink}
                      linkDocumentLabel={t("blocks.crepe.linkDocument")}
                      linkDocumentDescription={t("blocks.crepe.linkDocumentDescription")}
                    />
                  )
                ) : sourceOnly ? (
                  <div className="raw" data-block-body>
                    <span>원문 그대로 보존</span>
                    <pre lang="">{slice}</pre>
                  </div>
                ) : (
                  <div
                    data-block-body
                    lang=""
                    dangerouslySetInnerHTML={{ __html: html[blocks.indexOf(b)] || "<p>…</p>" }}
                  />
                )}
              </div>
            </ContextMenu.Trigger>
            {!readOnly && (
              <ContextMenu.Portal>
                <ContextMenu.Content className="pop block-actions" lang="en">
                  {menuItems(b, ContextMenu.Item)}
                </ContextMenu.Content>
              </ContextMenu.Portal>
            )}
          </ContextMenu.Root>
        );
      })}
      <p className="vh" role="status" aria-live="polite" lang="en">
        {announcement}
      </p>
      {!readOnly && (
        <button className="btn addblk" onClick={() => insert()}>
          ＋ 블록 추가
        </button>
      )}
      <DocumentLinkDialog
        open={linkPickerOpen && !readOnly}
        api={api}
        sectionLinkSource={sectionLinkSource}
        notes={notes}
        notesRequestGenerationRef={notesRequestGenerationRef}
        notesAppliedGeneration={notesAppliedGeneration}
        currentId={documentKey}
        onSelect={(target) => finishDocumentLink(target)}
        onClose={() => finishDocumentLink()}
        onRestoreFocus={restoreLinkFocus}
      />
    </div>
  );
}
