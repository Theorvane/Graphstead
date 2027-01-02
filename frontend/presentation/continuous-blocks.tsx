import * as MD from "../domain/markdown";
import {
  computeVisibleRanges,
  type FoldState,
  type HeadingEntry,
  type SubtreeFocusState,
} from "../domain/heading-outline";
import type { MarkdownBlock } from "../contracts/markdown";
import type { NoteSummary, WikiClient } from "../contracts/wiki";
import { isComposing } from "./events";
import React, {
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";

import { replaceSlice } from "../domain/document";
import {
  buildSegments,
  insertionText,
  shiftSegmentsAfterEdit,
  type DocumentSegment,
} from "./block-session";
import { Crepe, type CrepeLocale } from "@milkdown/crepe";
import { editorViewCtx, markdownSourceKey, sourceParserCtx } from "@milkdown/kit/core";
import type { SourceBlock } from "@milkdown/kit/transformer";
import { posToDOMRect } from "@milkdown/kit/prose";
import type { Node as ProseNode } from "@milkdown/kit/prose/model";
import { Decoration, DecorationSet, type EditorView } from "@milkdown/kit/prose/view";
import { $inputRule, $prose } from "@milkdown/kit/utils";
import { InputRule } from "@milkdown/kit/prose/inputrules";
import { Plugin, PluginKey, TextSelection } from "@milkdown/kit/prose/state";
import { EditorView as CodeMirrorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { computePosition, flip, offset, shift, size } from "@floating-ui/dom";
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
import "./heading-fold.css";
import * as Menu from "@radix-ui/react-dropdown-menu";
import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/frame.css";

export type TemplateBlocksSnapshot = { body: string; touched: boolean } | { blocked: true };

export interface TemplateBlocksHandle {
  snapshot: () => TemplateBlocksSnapshot;
}

type BlockKindKey =
  | "p"
  | "h1"
  | "h2"
  | "h3"
  | "h4"
  | "h5"
  | "h6"
  | "ul"
  | "ol"
  | "todo"
  | "quote"
  | "code"
  | "table"
  | "hr"
  | "raw"
  | "meta";

const BLOCK_KINDS = new Set<string>([
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "todo",
  "quote",
  "code",
  "table",
  "hr",
  "raw",
  "meta",
]);

function isBlockKind(value: string): value is BlockKindKey {
  return BLOCK_KINDS.has(value);
}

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

/** Genuine gap in commonmark/GFM input rules: `[] ` (empty task box) at the
 * start of a paragraph, plus `[ ] ` / `[x] ` when no list item wraps it yet. */
function taskListShortcut() {
  return $inputRule(
    () =>
      new InputRule(/^\[([ xX]?)\]\s$/, (state, match, start, end) => {
        const $start = state.doc.resolve(start);
        const checked = match[1]?.toLowerCase() === "x";
        for (let depth = $start.depth; depth > 0; depth--) {
          if ($start.node(depth).type.name !== "list_item") continue;
          const itemPos = $start.before(depth);
          const item = state.doc.nodeAt(itemPos);
          if (!item || item.attrs.checked != null) return null;
          return state.tr
            .delete(start, end)
            .setNodeMarkup(itemPos, undefined, { ...item.attrs, checked });
        }
        if ($start.depth !== 1 || start !== $start.start()) return null;
        const bulletList = state.schema.nodes.bullet_list;
        const listItem = state.schema.nodes.list_item;
        const paragraph = state.schema.nodes.paragraph;
        if (!bulletList || !listItem || !paragraph) return null;
        const rest = $start.parent.content.cut(end - $start.start());
        const item = listItem.create({ checked }, paragraph.create(null, rest));
        const list = bulletList.create(null, item);
        const tr = state.tr.replaceWith($start.before(), $start.after(), list);
        return tr.setSelection(TextSelection.create(tr.doc, $start.before() + 3));
      }),
  );
}

export function editorBlockChildren(editor: HTMLElement) {
  return [...editor.children].filter(
    (child): child is HTMLElement =>
      child instanceof HTMLElement &&
      !child.matches(
        ".ProseMirror-widget, .ProseMirror-trailingBreak, .prosemirror-virtual-cursor",
      ),
  );
}

// Use the parser that built this view. The general Markdown parser can group
// several ProseMirror nodes (for example, adjacent bullet and ordered lists).
type SourceLookup = (text: string) => readonly (SourceBlock | null)[] | null;
const sourceLookups = new WeakMap<HTMLElement, SourceLookup>();

export function editorSourceBlocks(editor: HTMLElement, text: string) {
  return sourceLookups.get(editor)?.(text) ?? null;
}

// Map decorations through splits immediately, even while Markdown serialization
// is debounced. A selection crossing a hidden node must never overwrite it.
const hiddenBlocks = new PluginKey<DecorationSet>("hiddenHeadingBlocks");
function headingVisibilityPlugin() {
  return $prose(
    () =>
      new Plugin<DecorationSet>({
        key: hiddenBlocks,
        state: {
          init: () => DecorationSet.empty,
          apply: (tr, previous) => tr.getMeta(hiddenBlocks) ?? previous.map(tr.mapping, tr.doc),
        },
        props: { decorations: (state) => hiddenBlocks.getState(state) },
        filterTransaction(tr, state) {
          if (!tr.docChanged) return true;
          return (hiddenBlocks.getState(state)?.find() ?? []).every(({ from }) => {
            const mapped = tr.mapping.mapResult(from);
            return !mapped.deleted && tr.doc.nodeAt(mapped.pos) === state.doc.nodeAt(from);
          });
        },
      }),
  );
}

interface SegmentHandle {
  editor: HTMLElement;
  setHidden: (indices: number[] | null) => void;
  selectionIndex: () => number;
  selectVisible: () => boolean;
  read: () => string;
  focus: (edge?: "start" | "end") => void;
  isComposing: () => boolean;
}

function placeCaretAtEdge(editor: HTMLElement, edge: "start" | "end") {
  editor.focus();
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(editor);
  range.collapse(edge === "start");
  selection.removeAllRanges();
  selection.addRange(range);
}

function RichSegmentEditor({
  initialMarkdown,
  sourceSlice,
  slashHostRef,
  lineEnding,
  crepeLocale,
  placeholder,
  ariaLabel,
  autoFocus,
  readOnly,
  segmentIndex,
  segmentId,
  sourceStart,
  sourceEnd,
  onChange,
  onHandle,
  onFocusSegment,
  onCaretMoved,
  onDocumentLink,
  linkDocumentLabel,
  linkDocumentDescription,
}: {
  initialMarkdown: string;
  sourceSlice: string;
  slashHostRef?: React.RefObject<HTMLElement | null>;
  lineEnding: "\n" | "\r\n";
  crepeLocale: Partial<CrepeLocale>;
  placeholder: string;
  ariaLabel: string;
  autoFocus: boolean;
  readOnly: boolean;
  segmentIndex: number;
  segmentId: string;
  sourceStart: number;
  sourceEnd: number;
  onChange: (value: string) => void;
  onHandle: (handle: SegmentHandle | null) => void;
  onFocusSegment?: () => void;
  onCaretMoved?: () => void;
  onDocumentLink?: (target: DocumentLinkTarget) => void;
  linkDocumentLabel: string;
  linkDocumentDescription: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const changeRef = useRef(onChange);
  const initialRef = useRef(initialMarkdown);
  const initialSliceRef = useRef(sourceSlice);
  const initialDocRef = useRef<ProseNode | null>(null);
  const templateRef = useRef(
    /[\r\n]/.test(initialMarkdown)
      ? initialMarkdown
      : initialMarkdown + (lineEnding === "\r\n" ? "\r\n" : ""),
  );
  const lastSyncedRef = useRef(sourceSlice);
  const composingRef = useRef(false);
  const readOnlyRef = useRef(readOnly);
  const caretRef = useRef(onCaretMoved);
  const linkRequestRef = useRef(onDocumentLink);
  const linkCopyRef = useRef({ label: linkDocumentLabel, description: linkDocumentDescription });
  linkCopyRef.current = { label: linkDocumentLabel, description: linkDocumentDescription };
  const crepeRef = useRef<Crepe | null>(null);
  const [copyStatus, setCopyStatus] = useState("");
  changeRef.current = onChange;
  readOnlyRef.current = readOnly;
  caretRef.current = onCaretMoved;
  linkRequestRef.current = onDocumentLink;

  useEffect(() => {
    const rootEl = root.current;
    if (!rootEl) return;
    let disposed = false;
    let ready = false;
    let liveView: EditorView | null = null;
    let slashMenuElement: HTMLElement | null = null;
    let hideSlashMenu: (() => void) | null = null;
    let registeredHandle = false;

    // Rich node views live inside the language-neutral document. Give their
    // known English controls a local scope without assigning a language to data.
    const scopeControls = () => {
      rootEl
        .querySelectorAll<HTMLElement>(
          "button, .milkdown-code-block .tools, .milkdown-code-block .language-picker",
        )
        .forEach((control) => {
          control.lang = "en";
        });
      rootEl
        .querySelectorAll<HTMLElement>(".language-list [data-language]")
        .forEach((option) => option.setAttribute("role", "option"));
      rootEl
        .querySelectorAll<HTMLElement>(".milkdown .editor")
        .forEach((editor) => editor.setAttribute("lang", ""));
      const editable = !readOnlyRef.current;
      rootEl.querySelectorAll<HTMLElement>(".cm-content").forEach((content) => {
        const wanted = editable ? "true" : "false";
        if (content.getAttribute("contenteditable") !== wanted)
          content.setAttribute("contenteditable", wanted);
        if (editable) content.removeAttribute("tabindex");
        else content.setAttribute("tabindex", "-1");
      });
    };
    const controlsObserver = new MutationObserver(scopeControls);
    controlsObserver.observe(rootEl, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["contenteditable"],
    });

    // Crepe's slash menu listens on window capture. Register first so Korean/CJK IME
    // composition keys cannot be mistaken for slash-menu or shortcut commands.
    const guardComposition = (event: KeyboardEvent) => {
      if (
        rootEl.contains(event.target as Node) &&
        (composingRef.current || isComposing(event)) &&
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
      ) {
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", guardComposition, true);

    const boundary =
      rootEl.closest<HTMLElement>(".nt-editor-scroll, .nt-pane, .scroll") ?? undefined;
    const slashRoot = slashHostRef?.current?.isConnected
      ? (slashHostRef.current ?? undefined)
      : undefined;
    const slashMiddlewares = [
      flip({ boundary, padding: 8 }),
      offset(10),
      shift({ boundary, padding: 8, crossAxis: true }),
      size({
        boundary,
        padding: 8,
        apply({ availableWidth, availableHeight, elements }) {
          const menu = elements.floating;
          const list = menu.querySelector<HTMLElement>(".block-command-list");
          const hint = menu.querySelector<HTMLElement>(".block-command-hint");
          const maxWidth = Math.max(0, Math.floor(availableWidth));
          const maxHeight = Math.max(0, Math.floor(availableHeight));
          menu.style.maxWidth = `${maxWidth}px`;
          menu.style.maxHeight = `${maxHeight}px`;
          if (list) {
            const hintHeight = hint?.offsetHeight ?? 0;
            const listHeight = Math.max(0, maxHeight - hintHeight - 2);
            list.style.width = `${Math.max(0, Math.min(336, maxWidth))}px`;
            list.style.maxWidth = `${maxWidth}px`;
            list.style.maxHeight = `${Math.min(350, listHeight)}px`;
          }
        },
      }),
    ];
    const slashReferenceVisible = (rect: DOMRect) => {
      if (!boundary) return true;
      const bounds = boundary.getBoundingClientRect();
      return (
        rect.bottom > bounds.top &&
        rect.top < bounds.bottom &&
        rect.right > bounds.left &&
        rect.left < bounds.right
      );
    };
    const positionSlashMenu = (menu: HTMLElement, x: number, y: number) => {
      menu.style.left = `${x}px`;
      menu.style.top = `${y}px`;
      if (!boundary) return;
      const padding = 8;
      const bounds = boundary.getBoundingClientRect();
      for (let pass = 0; pass < 2; pass += 1) {
        const rect = menu.getBoundingClientRect();
        let dx = 0;
        let dy = 0;
        if (rect.left < bounds.left + padding) dx = bounds.left + padding - rect.left;
        else if (rect.right > bounds.right - padding) dx = bounds.right - padding - rect.right;
        if (rect.top < bounds.top + padding) dy = bounds.top + padding - rect.top;
        else if (rect.bottom > bounds.bottom - padding) dy = bounds.bottom - padding - rect.bottom;
        if (!dx && !dy) break;
        menu.style.left = `${(Number.parseFloat(menu.style.left) || 0) + dx}px`;
        menu.style.top = `${(Number.parseFloat(menu.style.top) || 0) + dy}px`;
      }
    };

    const styleNonce = document.querySelector<HTMLMetaElement>('meta[name="style-nonce"]')?.content;
    const instance = new Crepe({
      root: rootEl,
      defaultValue: initialRef.current,
      preserveSource: true,
      ariaLabel,
      locale: crepeLocale,
      tabIndent: false,
      exclude: ["Html", "Image"],
      features: {
        [Crepe.Feature.Mdx]: false,
        [Crepe.Feature.AI]: false,
        [Crepe.Feature.ImageBlock]: false,
        [Crepe.Feature.Latex]: false,
        [Crepe.Feature.CodeMirror]: true,
        [Crepe.Feature.TopBar]: false,
        [Crepe.Feature.BlockEdit]: true,
        [Crepe.Feature.Toolbar]: true,
        [Crepe.Feature.Placeholder]: true,
        [Crepe.Feature.ListItem]: true,
        [Crepe.Feature.Table]: true,
        [Crepe.Feature.LinkTooltip]: true,
      },
      featureConfigs: {
        [Crepe.Feature.BlockEdit]: {
          renderMenu: (context) => {
            slashMenuElement = context.container;
            hideSlashMenu = () => context.hide();
            return renderBlockMenu(context, {
              label: (item) =>
                item.key === LINK_DOCUMENT_KEY ? linkCopyRef.current.label : item.label,
              description: (item) =>
                item.key === LINK_DOCUMENT_KEY ? linkCopyRef.current.description : undefined,
            });
          },
          buildMenu: (builder) => {
            if (readOnlyRef.current || !linkRequestRef.current) return;
            builder.getGroup("text").addItem(LINK_DOCUMENT_KEY, {
              label: LINK_DOCUMENT_SEARCH_LABEL,
              icon: linkDocumentIcon,
              onRun: (ctx) => {
                if (readOnlyRef.current) return;
                beginDocumentLink(ctx, (target) => linkRequestRef.current?.(target));
              },
            });
          },
          slashMenu: {
            root: slashRoot,
            floatingUIOptions: {
              middleware: slashMiddlewares,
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
        [Crepe.Feature.Placeholder]: {
          text: placeholder,
          mode: "block",
        },
      },
    });
    instance.setReadonly(readOnlyRef.current);
    preserveWikilinksInMarkdown(instance.editor);
    instance.editor.use(taskListShortcut());
    instance.editor.use(headingVisibilityPlugin());
    crepeRef.current = instance;

    const currentText = () => {
      if (liveView && initialDocRef.current && liveView.state.doc.eq(initialDocRef.current)) {
        return initialSliceRef.current;
      }
      const serialized = instance
        .getMarkdown()
        .replace(/\r?\n$/, "")
        .replace(/\r\n?/g, "\n");
      return MD.applyLf(templateRef.current, serialized);
    };

    const read = () => {
      const next = currentText();
      lastSyncedRef.current = next;
      return next;
    };

    const sync = (force = false) => {
      if (!ready || disposed || readOnlyRef.current) return;
      if (!force && (composingRef.current || liveView?.composing)) return;
      const next = currentText();
      if (next === lastSyncedRef.current) return;
      lastSyncedRef.current = next;
      changeRef.current(next);
    };

    const onCompositionStart = () => {
      sync(true);
      composingRef.current = true;
      rootEl.closest(".rich-segment")?.classList.add("is-composing");
    };
    const onCompositionEnd = () => {
      composingRef.current = false;
      rootEl.closest(".rich-segment")?.classList.remove("is-composing");
      queueMicrotask(() => {
        if (!disposed) sync(true);
      });
    };
    rootEl.addEventListener("compositionstart", onCompositionStart, true);
    rootEl.addEventListener("compositionend", onCompositionEnd, true);

    instance.on((listener) => {
      listener.markdownUpdated(() => {
        if (!ready || disposed) return;
        if (composingRef.current || liveView?.composing) return;
        sync();
      });
      listener.selectionUpdated(() => {
        if (disposed) return;
        queueMicrotask(() => caretRef.current?.());
      });
    });

    const repositionSlash = () => {
      if (!slashMenuElement || !liveView || disposed) return;
      if (slashMenuElement.dataset.show !== "true") return;
      const { ranges } = liveView.state.selection;
      if (!ranges.length) return;
      const from = Math.min(...ranges.map((range) => range.$from.pos));
      const to = Math.max(...ranges.map((range) => range.$to.pos));
      const view = liveView;
      const menu = slashMenuElement;
      const referenceRect = posToDOMRect(view, from, to);
      if (!slashReferenceVisible(referenceRect)) {
        hideSlashMenu?.();
        return;
      }
      const virtualEl = {
        getBoundingClientRect: () => referenceRect,
      };
      computePosition(virtualEl, menu, {
        placement: "bottom-start",
        middleware: slashMiddlewares,
      })
        .then(({ x, y }) => {
          if (disposed || menu.dataset.show !== "true") return;
          const currentRanges = view.state.selection.ranges;
          if (
            currentRanges.length &&
            !slashReferenceVisible(
              posToDOMRect(
                view,
                Math.min(...currentRanges.map((range) => range.$from.pos)),
                Math.max(...currentRanges.map((range) => range.$to.pos)),
              ),
            )
          ) {
            hideSlashMenu?.();
            return;
          }
          positionSlashMenu(menu, x, y);
        })
        .catch(() => {});
    };
    boundary?.addEventListener("scroll", repositionSlash, { passive: true });
    window.addEventListener("scroll", repositionSlash, { passive: true });

    instance
      .create()
      .then(() => {
        if (disposed || crepeRef.current !== instance) return;
        const view = instance.editor.action((ctx) => ctx.get(editorViewCtx));
        liveView = view;
        initialDocRef.current = view.state.doc;
        if (disposed) return;
        ready = true;
        instance.setReadonly(readOnlyRef.current);
        scopeControls();
        const editor = rootEl.querySelector<HTMLElement>(".milkdown .editor");
        if (editor) editor.setAttribute("lang", "");
        const parseSource = instance.editor.action((ctx) => ctx.get(sourceParserCtx));
        let layout = markdownSourceKey.getState(view.state)?.current;
        sourceLookups.set(view.dom, (text) => {
          if (layout?.source !== text) layout = parseSource(text).source;
          const doc = view.state.doc;
          if (!layout?.blocks || layout.blocks.length !== doc.childCount) return null;
          for (let i = 0; i < doc.childCount; i++) {
            if (doc.child(i).type !== layout.doc.child(i).type) return null;
          }
          return layout.blocks;
        });
        onHandle({
          editor: view.dom,
          setHidden(indices) {
            const { state } = view;
            const previous = hiddenBlocks.getState(state)?.find() ?? [];
            // Keep mapped protection through transient splits. Without a prior
            // mapping, protect the entire uncertain segment until it resolves.
            if (indices === null && previous.length) return;
            if (indices?.length === 0 && !previous.length) return;
            const decorations: Decoration[] = [];
            state.doc.forEach((node, pos, index) => {
              if (indices === null || indices[decorations.length] === index)
                decorations.push(
                  Decoration.node(pos, pos + node.nodeSize, { class: "heading-fold-hidden" }),
                );
            });
            if (
              previous.length === decorations.length &&
              previous.every((d, i) => d.from === decorations[i].from && d.to === decorations[i].to)
            )
              return;
            view.dispatch(
              state.tr.setMeta(hiddenBlocks, DecorationSet.create(state.doc, decorations)),
            );
          },
          selectionIndex: () => view.state.selection.$head.index(0),
          selectVisible() {
            const { state } = view;
            const hidden = hiddenBlocks.getState(state)?.find() ?? [];
            if (!hidden.length) return false;
            const head = state.selection.head;
            let from = 0,
              to = state.doc.content.size;
            for (const block of hidden) {
              if (block.to <= head) from = Math.max(from, block.to);
              else if (block.from >= head) to = Math.min(to, block.from);
              else return true;
            }
            const selection = TextSelection.between(state.doc.resolve(from), state.doc.resolve(to));
            if (selection.from >= from && selection.to <= to)
              view.dispatch(state.tr.setSelection(selection));
            return true;
          },
          read,
          isComposing: () => composingRef.current || Boolean(liveView?.composing),
          focus: (edge = "end") => {
            const target = rootEl.querySelector<HTMLElement>(".milkdown .editor");
            if (target) placeCaretAtEdge(target, edge);
          },
        });
        registeredHandle = true;
        if (autoFocus && !readOnlyRef.current) {
          const target = rootEl.querySelector<HTMLElement>(".milkdown .editor");
          if (target) placeCaretAtEdge(target, "end");
        }
      })
      .catch(() => {
        if (crepeRef.current === instance) crepeRef.current = null;
      });

    return () => {
      disposed = true;
      if (crepeRef.current === instance) crepeRef.current = null;
      if (liveView) sourceLookups.delete(liveView.dom);
      if (registeredHandle) onHandle(null);
      window.removeEventListener("keydown", guardComposition, true);
      boundary?.removeEventListener("scroll", repositionSlash);
      window.removeEventListener("scroll", repositionSlash);
      rootEl.removeEventListener("compositionstart", onCompositionStart, true);
      rootEl.removeEventListener("compositionend", onCompositionEnd, true);
      controlsObserver.disconnect();
      try {
        void Promise.resolve(instance.destroy()).catch(() => {});
      } catch {}
    };
  }, []);

  useEffect(() => {
    crepeRef.current?.setLocale(crepeLocale);
    const editor = root.current?.querySelector<HTMLElement>(".milkdown .editor");
    if (editor) {
      editor.setAttribute("aria-label", ariaLabel);
      editor.setAttribute("lang", "");
    }
  }, [crepeLocale, ariaLabel]);

  useEffect(() => {
    crepeRef.current?.setReadonly(readOnly);
    root.current?.querySelectorAll<HTMLElement>(".cm-content").forEach((content) => {
      const wanted = readOnly ? "false" : "true";
      if (content.getAttribute("contenteditable") !== wanted)
        content.setAttribute("contenteditable", wanted);
      if (readOnly) content.setAttribute("tabindex", "-1");
      else content.removeAttribute("tabindex");
    });
  }, [readOnly]);

  return (
    <div
      className="notion-segment rich-segment block-editor-session"
      data-segment-id={segmentId}
      data-segment-index={segmentIndex}
      data-source-start={sourceStart}
      data-source-end={sourceEnd}
      data-kind="rich"
      data-readonly={readOnly ? "true" : undefined}
      lang="en"
      onFocusCapture={() => onFocusSegment?.()}
    >
      <div ref={root} />
      <span className="vh" role="status" aria-live="polite" lang="en">
        {copyStatus}
      </span>
    </div>
  );
}

function RawSegmentBlock({
  slice,
  blockType,
  hidden,
  previewHtml,
  readOnly,
  segmentIndex,
  segmentId,
  sourceStart,
  sourceEnd,
  onFocusSegment,
  onChange,
  onDelete,
}: {
  slice: string;
  blockType?: string;
  hidden: boolean;
  previewHtml?: string;
  readOnly: boolean;
  segmentIndex: number;
  segmentId: string;
  sourceStart: number;
  sourceEnd: number;
  onFocusSegment?: () => void;
  onChange: (next: string) => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState(slice);
  const composingRef = useRef(false);
  const draftRef = useRef(slice);
  const label =
    blockType && isBlockKind(blockType) ? t(`blocks.kinds.${blockType}`) : t("blocks.kinds.raw");

  useEffect(() => {
    if (!composingRef.current) {
      draftRef.current = slice;
      setDraft(slice);
    }
  }, [slice]);

  function commit(value: string) {
    const next = MD.applyLf(slice, value);
    draftRef.current = next;
    setDraft(next);
    if (next !== slice) onChange(next);
  }

  return (
    <div
      className={`notion-segment raw-segment${hidden ? " heading-fold-hidden" : ""}`}
      data-t={blockType || "raw"}
      data-segment-id={segmentId}
      data-segment-index={segmentIndex}
      data-source-start={sourceStart}
      data-source-end={sourceEnd}
      data-kind="raw"
      data-readonly={readOnly ? "true" : undefined}
    >
      <div className="raw-segment-bar">
        <span className="raw-badge">{label}</span>
        <span className="raw-hint">{t("blocks.rawPreserved")}</span>
        {!readOnly && (
          <div className="raw-actions">
            <Menu.Root>
              <Menu.Trigger
                type="button"
                className="btn raw-action-btn"
                aria-label={t("blocks.menuAriaLabel", { kind: label })}
              >
                ⋯
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content className="pop" align="end">
                  <Menu.Item className="it del" onSelect={onDelete}>
                    {t("blocks.deleteBlock")}
                  </Menu.Item>
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
          </div>
        )}
      </div>
      {readOnly ? (
        <pre className="raw-code" data-block-body>
          {slice}
        </pre>
      ) : (
        <textarea
          className="raw-textarea"
          aria-label={t("blocks.rawTextareaLabel")}
          value={draft}
          rows={Math.max(2, slice.split(/\r?\n/).length)}
          onFocus={() => onFocusSegment?.()}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            commit(event.currentTarget.value);
          }}
          onChange={(event) => {
            if (composingRef.current) {
              draftRef.current = event.target.value;
              setDraft(event.target.value);
              return;
            }
            commit(event.target.value);
          }}
        />
      )}
      {previewHtml && blockType !== "meta" && blockType !== "raw" && (
        <div
          className="raw-preview"
          data-block-body
          lang=""
          dangerouslySetInnerHTML={{ __html: previewHtml }}
        />
      )}
    </div>
  );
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
  embeddedRef,
  slashHostRef,
  headingOutline,
  headingFolded,
  headingFocus,
  onToggleHeadingFold,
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
  embeddedRef?: React.Ref<TemplateBlocksHandle>;
  slashHostRef?: React.RefObject<HTMLElement | null>;
  headingOutline?: readonly HeadingEntry[];
  headingFolded?: FoldState;
  headingFocus?: SubtreeFocusState | null;
  onToggleHeadingFold?: (headingId: string) => void;
  sectionLinkSource?: SectionLinkSourceContext;
}) {
  const { t, i18n } = useTranslation();
  const embedded = embeddedRef != null;
  const [epoch, setEpoch] = useState(0);
  const rawRef = useRef(raw);
  const baselineRawRef = useRef(raw);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const setRawRef = useRef(setRaw);
  setRawRef.current = setRaw;
  const segmentsRef = useRef<DocumentSegment[]>(
    buildSegments(raw, MD.parse(raw), supported, MD.eol(raw)),
  );
  const [segments, setSegments] = useState<DocumentSegment[]>(segmentsRef.current);
  const handlesRef = useRef(new Map<string, SegmentHandle>());
  const [rawPreviews, setRawPreviews] = useState<Record<string, string>>({});
  const canvasRef = useRef<HTMLDivElement>(null);
  const canvasComposingRef = useRef(false);
  const pendingLinkRef = useRef<DocumentLinkTarget | null>(null);
  const restoreLinkFocusRef = useRef<(() => void) | null>(null);
  const [linkPickerOpen, setLinkPickerOpen] = useState(false);

  const [headingControls, setHeadingControls] = useState<
    Array<{
      id: string;
      level: number;
      title: string;
      top: number;
      folded: boolean;
    }>
  >([]);
  const headingControlSignatureRef = useRef("");
  const headingFoldEnabled =
    !embedded && headingOutline != null && headingFolded != null && onToggleHeadingFold != null;
  const headingVisibilityActive =
    headingFoldEnabled && ((headingFolded?.size ?? 0) > 0 || headingFocus != null);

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

  const crepeLocale = useMemo<Partial<CrepeLocale>>(
    () => ({
      "common.confirm": t("blocks.crepe.confirm"),
      "placeholder.text": t("blocks.placeholder"),
      "format.bold": t("blocks.crepe.bold"),
      "format.italic": t("blocks.crepe.italic"),
      "format.strikethrough": t("blocks.crepe.strikethrough"),
      "format.inlineCode": t("blocks.crepe.inlineCode"),
      "format.link": t("blocks.crepe.link"),
      "block.paragraph": t("blocks.crepe.paragraph"),
      "block.heading1": t("blocks.crepe.heading1"),
      "block.heading2": t("blocks.crepe.heading2"),
      "block.heading3": t("blocks.crepe.heading3"),
      "block.heading4": t("blocks.crepe.heading4"),
      "block.heading5": t("blocks.crepe.heading5"),
      "block.heading6": t("blocks.crepe.heading6"),
      "block.quote": t("blocks.crepe.quote"),
      "block.divider": t("blocks.crepe.divider"),
      "block.bulletList": t("blocks.crepe.bulletList"),
      "block.orderedList": t("blocks.crepe.orderedList"),
      "block.taskList": t("blocks.crepe.taskList"),
      "block.table": t("blocks.crepe.table"),
      "block.codeBlock": t("blocks.crepe.codeBlock"),
      "slashMenu.textGroup": t("blocks.crepe.textGroup"),
      "slashMenu.listGroup": t("blocks.crepe.listGroup"),
      "slashMenu.advancedGroup": t("blocks.crepe.advancedGroup"),
      "slashMenu.text": t("blocks.crepe.paragraph"),
      "slashMenu.bulletList": t("blocks.crepe.bulletList"),
      "slashMenu.orderedList": t("blocks.crepe.orderedList"),
      "slashMenu.taskList": t("blocks.crepe.taskList"),
      "slashMenu.codeBlock": t("blocks.crepe.codeBlock"),
      "blockHandle.add": t("blocks.crepe.addBlockHandle"),
      "link.placeholder": t("blocks.crepe.linkPlaceholder"),
      "link.copy": t("blocks.crepe.linkCopy"),
      "link.edit": t("blocks.crepe.linkEdit"),
      "link.remove": t("blocks.crepe.linkRemove"),
      "table.addRow": t("blocks.crepe.tableAddRow"),
      "table.addColumn": t("blocks.crepe.tableAddColumn"),
      "table.deleteRow": t("blocks.crepe.tableDeleteRow"),
      "table.deleteColumn": t("blocks.crepe.tableDeleteColumn"),
      "table.alignLeft": t("blocks.crepe.tableAlignLeft"),
      "table.alignCenter": t("blocks.crepe.tableAlignCenter"),
      "table.alignRight": t("blocks.crepe.tableAlignRight"),
    }),
    [t, i18n.language],
  );

  // Rebuild segments on document switch OR external raw changes (undo/redo, source mode, reload).
  const prevDocRef = useRef(documentKey);
  useEffect(() => {
    if (prevDocRef.current !== documentKey || raw !== rawRef.current) {
      const docChanged = prevDocRef.current !== documentKey;
      prevDocRef.current = documentKey;
      rawRef.current = raw;
      if (docChanged) baselineRawRef.current = raw;
      const nextSegments = buildSegments(raw, MD.parse(raw), supported, MD.eol(raw));
      segmentsRef.current = nextSegments;
      setSegments(nextSegments);
      setEpoch((e) => e + 1);
      setRawPreviews({});
    }
  }, [raw, documentKey]);

  // Fetch sanitized HTML previews only for non-frontmatter raw segments (e.g., [[wikilinks]]).
  const rawSignature = segments
    .filter((s) => s.kind === "raw" && s.blockType !== "meta" && s.blockType !== "raw")
    .map((s) => `${s.id}:${rawRef.current.slice(s.start, s.end)}`)
    .join("\0");

  useEffect(() => {
    const targets = segmentsRef.current.filter(
      (s) => s.kind === "raw" && s.blockType !== "meta" && s.blockType !== "raw",
    );
    if (!targets.length) {
      setRawPreviews({});
      return;
    }
    let disposed = false;
    const timer = setTimeout(() => {
      const slices = targets.map((s) => rawRef.current.slice(s.start, s.end));
      api("/preview-blocks", { method: "POST", body: { blocks: slices } })
        .then((res) => {
          if (disposed) return;
          const map: Record<string, string> = {};
          targets.forEach((seg, index) => {
            map[seg.id] = res.html[index] || "";
          });
          setRawPreviews(map);
        })
        .catch(() => {
          if (!disposed) setRawPreviews({});
        });
    }, 150);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [rawSignature, documentKey, epoch]);

  const isVisibleInRanges = (
    ranges: ReturnType<typeof computeVisibleRanges> | null,
    start: number,
    end: number,
  ) => {
    if (!ranges) return true;
    return ranges.some((range) => start >= range.startOffset && end <= range.endOffset);
  };

  const visibleRanges = useMemo(
    () =>
      headingVisibilityActive && headingOutline && headingFolded
        ? computeVisibleRanges(raw, headingOutline, headingFolded, headingFocus ?? null)
        : null,
    [raw, headingVisibilityActive, headingOutline, headingFolded, headingFocus],
  );

  const syncVisibility = (only?: string) => {
    if (!headingFoldEnabled || rawRef.current !== raw) return;
    for (const segment of segments) {
      if (only && only !== segment.id) continue;
      const handle = handlesRef.current.get(segment.id);
      if (!handle) continue;
      if (isVisibleInRanges(visibleRanges, segment.start, segment.end)) {
        handle.setHidden([]);
        continue;
      }
      const blocks = editorSourceBlocks(handle.editor, raw.slice(segment.start, segment.end));
      handle.setHidden(
        blocks?.flatMap((block, i) =>
          block &&
          isVisibleInRanges(visibleRanges, segment.start + block.from, segment.start + block.to)
            ? []
            : [i],
        ) ?? null,
      );
    }
  };
  const syncVisibilityRef = useRef(syncVisibility);
  syncVisibilityRef.current = syncVisibility;
  useLayoutEffect(syncVisibility, [segments, visibleRanges, epoch, headingFoldEnabled]);

  useLayoutEffect(() => {
    const canvasEl = canvasRef.current;
    if (!canvasEl) return;
    if (!headingFoldEnabled || !headingOutline || !headingFolded) {
      headingControlSignatureRef.current = "";
      setHeadingControls((previous) => (previous.length ? [] : previous));
      return;
    }
    let disposed = false;
    const measure = () => {
      if (disposed || rawRef.current !== raw) return;
      const currentCanvas = canvasRef.current;
      if (!currentCanvas) return;
      const canvasRect = currentCanvas.getBoundingClientRect();
      const byOffset = new Map(headingOutline.map((entry) => [entry.startOffset, entry]));
      const items: Array<{
        id: string;
        level: number;
        title: string;
        top: number;
        folded: boolean;
      }> = [];
      const segmentEls = [...currentCanvas.querySelectorAll<HTMLElement>("[data-segment-index]")];
      for (const segmentEl of segmentEls) {
        if (segmentEl.dataset.kind !== "rich") continue;
        const start = Number(segmentEl.dataset.sourceStart);
        const end = Number(segmentEl.dataset.sourceEnd);
        if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
        const editor = segmentEl.querySelector<HTMLElement>(".milkdown .editor");
        if (!editor) continue;
        const children = editorBlockChildren(editor);
        const blocks = editorSourceBlocks(editor, raw.slice(start, end));
        if (!blocks || children.length !== blocks.length) continue;
        children.forEach((child, childIndex) => {
          const block = blocks[childIndex];
          if (!block || !child.matches("h1,h2,h3,h4,h5,h6")) return;
          const entry = byOffset.get(start + block.from);
          if (!entry) return;
          if (!isVisibleInRanges(visibleRanges, start + block.from, start + block.to)) return;
          if (child.getClientRects().length === 0) return;
          const rect = child.getBoundingClientRect();
          items.push({
            id: entry.id,
            level: entry.level,
            title: MD.plain(raw.slice(entry.startOffset, entry.endOffset)),
            top: Math.round(rect.top - canvasRect.top),
            folded: headingFolded.has(entry.id),
          });
        });
      }
      items.sort((a, b) => a.top - b.top || a.id.localeCompare(b.id));
      const signature = JSON.stringify(items);
      if (signature !== headingControlSignatureRef.current) {
        headingControlSignatureRef.current = signature;
        setHeadingControls(items);
      }
    };
    measure();
    const resizeObserver = new ResizeObserver(measure);
    resizeObserver.observe(canvasEl);
    const observer = new MutationObserver((mutations) => {
      const relevant = mutations.some((mutation) => {
        const target =
          mutation.target instanceof Element ? mutation.target : mutation.target.parentElement;
        return !target?.closest(".heading-fold-controls, style");
      });
      if (relevant) measure();
    });
    observer.observe(canvasEl, { childList: true, subtree: true });
    window.addEventListener("resize", measure);
    let cancelled = false;
    if (document.fonts?.ready) {
      void document.fonts.ready
        .then(() => {
          if (!cancelled) measure();
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      cancelled = true;
      observer.disconnect();
      resizeObserver.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [
    documentKey,
    epoch,
    raw,
    segments,
    visibleRanges,
    headingFoldEnabled,
    headingVisibilityActive,
    headingOutline,
    headingFolded,
    headingFocus,
  ]);

  function patchSegment(segmentId: string, text: string) {
    if (readOnlyRef.current) return rawRef.current;
    const currentSegments = segmentsRef.current;
    const index = currentSegments.findIndex((s) => s.id === segmentId);
    if (index < 0) return rawRef.current;
    const seg = currentSegments[index];
    const replacement = seg.pending ? insertionText(text, seg.separator) : text;
    const nextRaw = replaceSlice(rawRef.current, seg.start, seg.end, replacement);
    if (nextRaw === rawRef.current) return rawRef.current;
    const nextSegments = shiftSegmentsAfterEdit(currentSegments, index, replacement.length);
    rawRef.current = nextRaw;
    segmentsRef.current = nextSegments;
    setSegments(nextSegments);
    setRawRef.current(nextRaw);
    return nextRaw;
  }

  function deleteSegment(segmentId: string) {
    if (readOnlyRef.current) return;
    const currentSegments = segmentsRef.current;
    const index = currentSegments.findIndex((s) => s.id === segmentId);
    if (index < 0) return;
    const seg = currentSegments[index];
    const nextRaw = rawRef.current.slice(0, seg.start) + rawRef.current.slice(seg.end);
    rawRef.current = nextRaw;
    const nextSegments = buildSegments(nextRaw, MD.parse(nextRaw), supported, MD.eol(nextRaw));
    segmentsRef.current = nextSegments;
    setSegments(nextSegments);
    setEpoch((e) => e + 1);
    setRawRef.current(nextRaw);
  }

  function flushGlobal() {
    for (const seg of [...segmentsRef.current]) {
      if (seg.kind !== "rich") continue;
      const handle = handlesRef.current.get(seg.id);
      if (!handle || handle.isComposing()) continue;
      patchSegment(seg.id, handle.read());
    }
    return rawRef.current;
  }

  function flushEmbedded(): boolean {
    if (readOnlyRef.current) return true;
    if (canvasComposingRef.current) return false;
    const current = segmentsRef.current;
    for (const seg of current) {
      if (seg.kind !== "rich") continue;
      const handle = handlesRef.current.get(seg.id);
      if (handle?.isComposing()) return false;
    }
    for (const seg of current) {
      if (seg.kind !== "rich") continue;
      const handle = handlesRef.current.get(seg.id);
      if (!handle) continue;
      patchSegment(seg.id, handle.read());
    }
    return true;
  }

  function snapshot(): TemplateBlocksSnapshot {
    if (!flushEmbedded()) return { blocked: true };
    const body = rawRef.current;
    return { body, touched: body !== baselineRawRef.current };
  }

  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const flushGlobalRef = useRef(flushGlobal);
  flushGlobalRef.current = flushGlobal;

  useImperativeHandle(embeddedRef, () => ({ snapshot: () => snapshotRef.current() }), [
    embeddedRef,
  ]);

  useEffect(() => {
    if (readOnly || embedded) return;
    const flush = () => flushGlobalRef.current();
    window.wikiFlushBlock = flush;
    return () => {
      if (window.wikiFlushBlock === flush) delete window.wikiFlushBlock;
    };
  }, [readOnly, embedded]);

  function reportSectionFromSelection() {
    if (!onSection) return;
    const selection = window.getSelection();
    const canvas = canvasRef.current;
    if (!selection || selection.rangeCount === 0 || !canvas) return;
    const node = selection.anchorNode;
    if (!node || !canvas.contains(node)) return;
    const anchorEl = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
    if (!anchorEl) return;
    const headings = [...canvas.querySelectorAll<HTMLElement>("h1,h2,h3,h4,h5,h6")].filter(
      (heading) =>
        !heading.closest(".milkdown-toolbar, .milkdown-slash-menu, .block-command-list, textarea"),
    );
    let active = "";
    for (const heading of headings) {
      if (
        heading === anchorEl ||
        heading.contains(anchorEl) ||
        heading.compareDocumentPosition(anchorEl) & Node.DOCUMENT_POSITION_FOLLOWING
      ) {
        active = heading.textContent?.trim() ?? "";
      } else {
        break;
      }
    }
    onSection(active);
  }

  function focusSegmentEdge(seg: DocumentSegment, edge: "start" | "end", column?: number) {
    if (seg.kind === "rich") {
      handlesRef.current.get(seg.id)?.focus(edge);
      return;
    }
    const textarea = canvasRef.current?.querySelector<HTMLTextAreaElement>(
      `[data-segment-id="${seg.id}"] textarea`,
    );
    if (!textarea) return;
    textarea.focus();
    const pos =
      column === undefined
        ? edge === "start"
          ? 0
          : textarea.value.length
        : Math.max(0, Math.min(column, textarea.value.length));
    textarea.setSelectionRange(pos, pos);
  }

  function handleCanvasKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented) return;
    if (isComposing(event.nativeEvent) || canvasComposingRef.current) return;
    if (
      headingVisibilityActive &&
      event.target instanceof HTMLElement &&
      event.target.matches(".milkdown .editor")
    ) {
      const id = event.target.closest<HTMLElement>("[data-segment-id]")?.dataset.segmentId;
      const handle = id && handlesRef.current.get(id);
      if (
        handle &&
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "a" &&
        handle.selectVisible()
      ) {
        event.preventDefault();
        return;
      }
      if (handle && event.key === "Enter" && headingFolded?.size) {
        const seg = segmentsRef.current.find((item) => item.id === id);
        const block =
          seg &&
          editorSourceBlocks(handle.editor, raw.slice(seg.start, seg.end))?.[
            handle.selectionIndex()
          ];
        const entry =
          seg &&
          block &&
          headingOutline?.find((item) => item.startOffset === seg.start + block.from);
        if (entry && headingFolded.has(entry.id)) onToggleHeadingFold?.(entry.id);
      }
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest(".cm-editor, .milkdown-code-block")) return;
    const segEl = target?.closest<HTMLElement>("[data-segment-index]");
    if (!segEl) return;
    const index = Number(segEl.dataset.segmentIndex);
    const seg = segmentsRef.current[index];
    if (!seg) return;
    let boundary: "start" | "end" | null = null;
    let column: number | undefined;
    if (target instanceof HTMLTextAreaElement) {
      if (target.selectionStart !== target.selectionEnd) return;
      const caret = target.selectionStart;
      const value = target.value;
      const onFirstLine = !value.slice(0, caret).includes("\n");
      const onLastLine = !value.slice(caret).includes("\n");
      const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
      if (event.key === "ArrowLeft" && caret === 0) boundary = "start";
      else if (event.key === "ArrowRight" && caret === value.length) boundary = "end";
      else if (event.key === "ArrowUp" && onFirstLine) {
        boundary = "start";
        column = caret - lineStart;
      } else if (event.key === "ArrowDown" && onLastLine) {
        boundary = "end";
        column = caret - lineStart;
      } else return;
    } else {
      const editor = target?.closest<HTMLElement>(".milkdown .editor");
      if (!editor) return;
      const selection = window.getSelection();
      if (!selection || !selection.isCollapsed || selection.rangeCount === 0) return;
      const range = selection.getRangeAt(0);
      if (!editor.contains(range.startContainer)) return;
      const before = document.createRange();
      before.selectNodeContents(editor);
      before.setEnd(range.startContainer, range.startOffset);
      const after = document.createRange();
      after.selectNodeContents(editor);
      after.setStart(range.endContainer, range.endOffset);
      const atStart = before.toString().length === 0;
      const atEnd = after.toString().length === 0;
      if (event.key === "ArrowLeft" && atStart) boundary = "start";
      else if (event.key === "ArrowRight" && atEnd) boundary = "end";
      else if (event.key === "ArrowUp" && atStart) boundary = "start";
      else if (event.key === "ArrowDown" && atEnd) boundary = "end";
      else return;
    }
    if (!boundary) return;
    const nextSeg = segmentsRef.current[index + (boundary === "start" ? -1 : 1)];
    if (!nextSeg) return;
    event.preventDefault();
    focusSegmentEdge(nextSeg, boundary === "start" ? "end" : "start", column);
  }

  const empty = !raw.trim();
  const sourceEol = MD.eol(raw);

  return (
    <div
      ref={canvasRef}
      className={
        "md notion-canvas" +
        (empty ? " empty-document" : "") +
        (headingFoldEnabled ? " heading-fold-canvas" : "")
      }
      id={embedded ? undefined : "blocks"}
      data-heading-fold={headingFoldEnabled ? "true" : undefined}
      data-readonly={readOnly ? "true" : undefined}
      aria-label={t("blocks.listAriaLabel")}
      onClickCapture={(event) => {
        if (!embedded) return;
        const target = event.target as Element | null;
        if (target?.closest?.("a")) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onAuxClickCapture={(event) => {
        if (!embedded) return;
        const target = event.target as Element | null;
        if (target?.closest?.("a")) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onCompositionStartCapture={() => {
        canvasComposingRef.current = true;
      }}
      onCompositionEndCapture={() => {
        canvasComposingRef.current = false;
      }}
      onKeyDownCapture={handleCanvasKeyDown}
      onFocusCapture={() => {
        queueMicrotask(reportSectionFromSelection);
      }}
      onMouseUp={() => queueMicrotask(reportSectionFromSelection)}
      onKeyUp={() => queueMicrotask(reportSectionFromSelection)}
      onClick={(event) => {
        if (readOnly) return;
        if (event.target !== event.currentTarget) return;
        const lastRich = [...segmentsRef.current].reverse().find((s) => s.kind === "rich");
        if (lastRich) handlesRef.current.get(lastRich.id)?.focus("end");
      }}
    >
      {segments.map((seg, index) => {
        const key = `${documentKey}:${epoch}:${seg.id}`;
        const slice = rawRef.current.slice(seg.start, seg.end);
        if (seg.kind === "rich") {
          const initialMarkdown =
            seg.pending && seg.separator && slice.startsWith(seg.separator)
              ? slice.slice(seg.separator.length)
              : slice;
          const lineEnding: "\n" | "\r\n" =
            slice.includes("\r\n") || seg.separator?.includes("\r\n")
              ? "\r\n"
              : slice.includes("\n") || seg.separator === "\n"
                ? "\n"
                : sourceEol;
          return (
            <RichSegmentEditor
              key={key}
              initialMarkdown={initialMarkdown}
              sourceSlice={slice}
              slashHostRef={slashHostRef}
              lineEnding={lineEnding}
              crepeLocale={crepeLocale}
              placeholder={t("blocks.placeholder")}
              ariaLabel={t("blocks.editorAriaLabel")}
              autoFocus={false}
              readOnly={readOnly}
              segmentIndex={index}
              segmentId={seg.id}
              sourceStart={seg.start}
              sourceEnd={seg.end}
              onFocusSegment={() => queueMicrotask(reportSectionFromSelection)}
              onCaretMoved={reportSectionFromSelection}
              onDocumentLink={requestDocumentLink}
              linkDocumentLabel={t("blocks.crepe.linkDocument")}
              linkDocumentDescription={t("blocks.crepe.linkDocumentDescription")}
              onHandle={(handle) => {
                if (handle) {
                  handlesRef.current.set(seg.id, handle);
                  syncVisibilityRef.current(seg.id);
                } else handlesRef.current.delete(seg.id);
              }}
              onChange={(nextText) => patchSegment(seg.id, nextText)}
            />
          );
        }
        return (
          <RawSegmentBlock
            key={key}
            slice={slice}
            hidden={!isVisibleInRanges(visibleRanges, seg.start, seg.end)}
            blockType={seg.blockType}
            previewHtml={rawPreviews[seg.id]}
            readOnly={readOnly}
            segmentIndex={index}
            segmentId={seg.id}
            sourceStart={seg.start}
            sourceEnd={seg.end}
            onFocusSegment={() => queueMicrotask(reportSectionFromSelection)}
            onChange={(nextText) => patchSegment(seg.id, nextText)}
            onDelete={() => deleteSegment(seg.id)}
          />
        );
      })}
      {headingFoldEnabled && headingControls.length > 0 && (
        <div className="heading-fold-controls">
          {headingControls.map((item) => {
            const label = t(item.folded ? "headings.expandNamed" : "headings.collapseNamed", {
              title: item.title,
            });
            return (
              <button
                key={item.id}
                type="button"
                className="heading-fold-button"
                data-heading-control="fold"
                data-heading-id={item.id}
                data-heading-level={item.level}
                aria-expanded={!item.folded}
                aria-label={label}
                title={label}
                style={{ top: `${item.top}px` }}
                onClick={(event) => {
                  event.stopPropagation();
                  onToggleHeadingFold?.(item.id);
                }}
              >
                <span className="heading-fold-chevron" aria-hidden="true">
                  {item.folded ? "▸" : "▾"}
                </span>
              </button>
            );
          })}
        </div>
      )}
      <DocumentLinkDialog
        open={linkPickerOpen && !readOnly}
        embedded={embedded}
        api={api}
        sectionLinkSource={sectionLinkSource}
        notes={notes}
        notesRequestGenerationRef={notesRequestGenerationRef}
        notesAppliedGeneration={notesAppliedGeneration}
        currentId={embedded ? `template:${documentKey}` : documentKey}
        onSelect={(target) => finishDocumentLink(target)}
        onClose={() => finishDocumentLink()}
        onRestoreFocus={restoreLinkFocus}
      />
    </div>
  );
}
