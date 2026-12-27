import * as MD from "../domain/markdown";
import type { MarkdownBlock } from "../contracts/markdown";
import type { WikiClient } from "../contracts/wiki";
import { isComposing } from "./events";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { replaceSlice } from "../domain/document";
import {
  buildSegments,
  insertionText,
  shiftSegmentsAfterEdit,
  type DocumentSegment,
} from "./block-session";
import { Crepe, type CrepeLocale } from "@milkdown/crepe";
import * as Menu from "@radix-ui/react-dropdown-menu";
import "@milkdown/crepe/theme/common/style.css";
import "@milkdown/crepe/theme/frame.css";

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
    /\{[^\n]*\}|<\/?[A-Za-z]|^\s*(import|export)\s|!\[|^\s*\[[^\]]+\]:/m.test(source)
  );
}

export function supported(block: MarkdownBlock, raw: string) {
  return !["raw", "meta"].includes(block.type) && !unsafe(raw.slice(block.start, block.end));
}

interface SegmentHandle {
  read: () => string;
  isDirty: () => boolean;
  focus: (edge?: "start" | "end") => void;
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
  crepeLocale,
  placeholder,
  ariaLabel,
  autoFocus,
  onChange,
  onHandle,
  onFocusSegment,
}: {
  initialMarkdown: string;
  crepeLocale: Partial<CrepeLocale>;
  placeholder: string;
  ariaLabel: string;
  autoFocus: boolean;
  onChange: (value: string) => void;
  onHandle: (handle: SegmentHandle | null) => void;
  onFocusSegment?: () => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const changeRef = useRef(onChange);
  const initialRef = useRef(initialMarkdown);
  const lastSyncedRef = useRef(initialMarkdown);
  const dirtyRef = useRef(false);
  const composingRef = useRef(false);
  const crepeRef = useRef<Crepe | null>(null);
  changeRef.current = onChange;

  useEffect(() => {
    if (!root.current) return;
    let disposed = false;
    let ready = false;

    // Crepe's slash menu listens on window capture. Register first so Korean/CJK IME
    // composition keys cannot be mistaken for slash-menu commands.
    const guardComposition = (event: KeyboardEvent) => {
      if (
        root.current?.contains(event.target as Node) &&
        (composingRef.current || isComposing(event)) &&
        ["Enter", "Escape", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)
      ) {
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", guardComposition, true);

    const instance = new Crepe({
      root: root.current,
      defaultValue: initialRef.current,
      preserveSource: true,
      ariaLabel,
      locale: crepeLocale,
      exclude: ["Html", "Image"],
      features: {
        [Crepe.Feature.Mdx]: false,
        [Crepe.Feature.AI]: false,
        [Crepe.Feature.ImageBlock]: false,
        [Crepe.Feature.Latex]: false,
        [Crepe.Feature.CodeMirror]: false,
        [Crepe.Feature.TopBar]: false,
        [Crepe.Feature.BlockEdit]: true,
        [Crepe.Feature.Toolbar]: true,
        [Crepe.Feature.Placeholder]: true,
        [Crepe.Feature.ListItem]: true,
        [Crepe.Feature.Table]: true,
        [Crepe.Feature.LinkTooltip]: true,
      },
      featureConfigs: {
        [Crepe.Feature.Placeholder]: {
          text: placeholder,
          mode: "block",
        },
      },
    });
    crepeRef.current = instance;

    const read = () => {
      const serialized = instance
        .getMarkdown()
        .replace(/\r?\n$/, "")
        .replace(/\r\n?/g, "\n");
      return MD.applyLf(initialRef.current, serialized);
    };

    instance.on((listener) =>
      listener.markdownUpdated(() => {
        if (!ready || disposed) return;
        const next = read();
        if (next === lastSyncedRef.current) return;
        dirtyRef.current = true;
        lastSyncedRef.current = next;
        changeRef.current(next);
      }),
    );

    instance.create().then(() => {
      ready = true;
      if (disposed) return;
      onHandle({
        read,
        isDirty: () => dirtyRef.current,
        focus: (edge = "end") => {
          const editor = root.current?.querySelector<HTMLElement>('[contenteditable="true"]');
          if (editor) placeCaretAtEdge(editor, edge);
        },
      });
      if (autoFocus) {
        const editor = root.current?.querySelector<HTMLElement>('[contenteditable="true"]');
        if (editor) placeCaretAtEdge(editor, "end");
      }
    });

    return () => {
      disposed = true;
      crepeRef.current = null;
      onHandle(null);
      window.removeEventListener("keydown", guardComposition, true);
      instance.destroy();
    };
  }, []);

  useEffect(() => {
    crepeRef.current?.setLocale(crepeLocale);
    const editor = root.current?.querySelector<HTMLElement>('[contenteditable="true"]');
    if (editor) editor.setAttribute("aria-label", ariaLabel);
  }, [crepeLocale, ariaLabel]);

  return (
    <div
      className="notion-segment rich-segment"
      onFocusCapture={() => onFocusSegment?.()}
      onCompositionStartCapture={() => {
        composingRef.current = true;
      }}
      onCompositionEndCapture={() => {
        composingRef.current = false;
      }}
    >
      <div ref={root} />
    </div>
  );
}

function RawSegmentBlock({
  slice,
  blockType,
  previewHtml,
  onChange,
  onDelete,
}: {
  slice: string;
  blockType?: string;
  previewHtml?: string;
  onChange: (next: string) => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const label =
    blockType && isBlockKind(blockType) ? t(`blocks.kinds.${blockType}`) : t("blocks.kinds.raw");

  return (
    <div
      className={"notion-segment raw-segment" + (editing ? " editing" : "")}
      data-t={blockType || "raw"}
      onClick={(event) => {
        if (editing) return;
        if ((event.target as Element).closest("a,button,textarea,input")) return;
        setEditing(true);
      }}
    >
      <div className="raw-segment-bar">
        <span className="raw-badge">{label}</span>
        <span className="raw-hint">{t("blocks.rawPreserved")}</span>
        <div className="raw-actions">
          <button
            type="button"
            className="btn raw-action-btn"
            onClick={(event) => {
              event.stopPropagation();
              setEditing((prev) => !prev);
            }}
          >
            {editing ? t("blocks.done") : t("blocks.edit")}
          </button>
          <Menu.Root>
            <Menu.Trigger
              type="button"
              className="btn raw-action-btn"
              aria-label={t("blocks.menuAriaLabel", { kind: label })}
              onClick={(event) => event.stopPropagation()}
            >
              ⋯
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content className="pop" align="end">
                <Menu.Item className="it" onSelect={() => setEditing(true)}>
                  {t("blocks.edit")}
                </Menu.Item>
                <Menu.Item className="it del" onSelect={onDelete}>
                  {t("blocks.deleteBlock")}
                </Menu.Item>
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        </div>
      </div>
      {editing ? (
        <textarea
          className="raw-textarea"
          aria-label={t("blocks.rawTextareaLabel")}
          value={slice}
          rows={Math.max(2, slice.split(/\r?\n/).length)}
          onChange={(e) => onChange(MD.applyLf(slice, e.target.value))}
          onBlur={() => setEditing(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !isComposing(e)) {
              e.preventDefault();
              setEditing(false);
            }
          }}
          autoFocus
        />
      ) : previewHtml && blockType !== "meta" && blockType !== "raw" ? (
        <div
          className="raw-preview"
          data-block-body
          dangerouslySetInnerHTML={{ __html: previewHtml }}
        />
      ) : (
        <pre className="raw-code" data-block-body>
          {slice}
        </pre>
      )}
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
  const { t, i18n } = useTranslation();
  const [epoch, setEpoch] = useState(0);
  const rawRef = useRef(raw);
  const segmentsRef = useRef<DocumentSegment[]>(
    buildSegments(raw, MD.parse(raw), supported, MD.eol(raw)),
  );
  const [segments, setSegments] = useState<DocumentSegment[]>(segmentsRef.current);
  const handlesRef = useRef(new Map<string, SegmentHandle>());
  const [rawPreviews, setRawPreviews] = useState<Record<string, string>>({});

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
      prevDocRef.current = documentKey;
      rawRef.current = raw;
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

  function patchSegment(segmentId: string, text: string) {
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
    setRaw(nextRaw);
    return nextRaw;
  }

  function deleteSegment(segmentId: string) {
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
    setRaw(nextRaw);
  }

  useEffect(() => {
    const flush = () => {
      for (const seg of [...segmentsRef.current]) {
        if (seg.kind !== "rich") continue;
        const handle = handlesRef.current.get(seg.id);
        if (handle?.isDirty()) {
          patchSegment(seg.id, handle.read());
        }
      }
      return rawRef.current;
    };
    window.wikiFlushBlock = flush;
    return () => {
      if (window.wikiFlushBlock === flush) delete window.wikiFlushBlock;
    };
  }, []);

  const empty = !raw.trim();

  function reportSection(segmentStart: number) {
    if (!onSection) return;
    const blocks = MD.parse(rawRef.current);
    const preceding = blocks.filter((b) => b.start <= segmentStart && /^h/.test(b.type)).at(-1);
    onSection(preceding ? MD.plain(rawRef.current.slice(preceding.start, preceding.end)) : "");
  }

  return (
    <div
      className={"md notion-canvas" + (empty ? " empty-document" : "")}
      id="blocks"
      aria-label={t("blocks.listAriaLabel")}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const lastRich = [...segmentsRef.current].reverse().find((s) => s.kind === "rich");
        if (lastRich) handlesRef.current.get(lastRich.id)?.focus("end");
      }}
    >
      {segments.map((seg) => {
        const key = `${documentKey}:${epoch}:${seg.id}`;
        const slice = rawRef.current.slice(seg.start, seg.end);
        if (seg.kind === "rich") {
          const initialMarkdown =
            seg.pending && seg.separator && slice.startsWith(seg.separator)
              ? slice.slice(seg.separator.length)
              : slice;
          return (
            <RichSegmentEditor
              key={key}
              initialMarkdown={initialMarkdown}
              crepeLocale={crepeLocale}
              placeholder={t("blocks.placeholder")}
              ariaLabel={t("blocks.editorAriaLabel")}
              autoFocus={false}
              onFocusSegment={() => reportSection(seg.start)}
              onHandle={(handle) => {
                if (handle) handlesRef.current.set(seg.id, handle);
                else handlesRef.current.delete(seg.id);
              }}
              onChange={(nextText) => patchSegment(seg.id, nextText)}
            />
          );
        }
        return (
          <RawSegmentBlock
            key={key}
            slice={slice}
            blockType={seg.blockType}
            previewHtml={rawPreviews[seg.id]}
            onChange={(nextText) => patchSegment(seg.id, nextText)}
            onDelete={() => deleteSegment(seg.id)}
          />
        );
      })}
    </div>
  );
}
