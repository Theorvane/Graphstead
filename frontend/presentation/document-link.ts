import type { Ctx } from "@milkdown/kit/ctx";
import type { Editor } from "@milkdown/kit/core";
import { editorViewCtx, remarkStringifyOptionsCtx } from "@milkdown/kit/core";
import { TextSelection } from "@milkdown/kit/prose/state";

type StringifyOptions = (typeof remarkStringifyOptionsCtx)["_defaultValue"];
type StringifyHandlers = NonNullable<StringifyOptions["handlers"]>;
type Handle = NonNullable<StringifyHandlers["text"]>;

/** Stable slash item key and static icon matching the toolbar document-link glyph. */
export const LINK_DOCUMENT_KEY = "link-document";
export const LINK_DOCUMENT_SEARCH_LABEL = "Link to document 문서 링크";
export const linkDocumentIcon = `<svg class="doc-link-icon" xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M7 4H4v12h3M13 4h3v12h-3M8 10h4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export interface DocumentLinkTarget {
  /** Insert canonical link text at the captured cursor and return focus to the editor. */
  insert: (link: string) => boolean;
  /** Restore focus and selection without inserting anything. */
  cancel: () => void;
}

/** Remove the active slash query, keep the caret at the block start, and
 * expose a one-shot target bound to the exact editor state position. */
export function beginDocumentLink(
  ctx: Ctx,
  request: (target: DocumentLinkTarget) => void,
): boolean {
  const view = ctx.get(editorViewCtx);
  const { state } = view;
  const { $from, $to } = state.selection;
  const start = $from.start();
  const end = Math.max($from.pos, $to.pos);
  const tr = state.tr;
  if (end > start) tr.delete(start, end);
  const pos = Math.max(0, Math.min(start, tr.doc.content.size));
  tr.setSelection(TextSelection.create(tr.doc, pos));
  view.dispatch(tr);

  let active = true;
  const connected = () => Boolean(view.dom?.isConnected);
  request({
    insert(link) {
      if (!active || !connected()) return false;
      active = false;
      const { state: current } = view;
      const at = Math.max(0, Math.min(pos, current.doc.content.size));
      const insertTr = current.tr.insertText(link, at, at);
      const after = Math.min(at + link.length, insertTr.doc.content.size);
      insertTr.setSelection(TextSelection.create(insertTr.doc, after));
      view.dispatch(insertTr.scrollIntoView());
      view.focus();
      return true;
    },
    cancel() {
      if (!active) return;
      active = false;
      if (!connected()) return;
      const { state: current } = view;
      const at = Math.max(0, Math.min(pos, current.doc.content.size));
      if (current.selection.from !== at || current.selection.to !== at) {
        view.dispatch(current.tr.setSelection(TextSelection.create(current.doc, at)));
      }
      view.focus();
    },
  });
  return true;
}

const WIKILINK_PATTERN = /\[\[id:(?:\\.|[^\]\\|])+(?:\|(?:\\.|[^\]\\])*)?\]\]/g;

type HandleArgs = Parameters<Handle>;

function plainText(
  value: string,
  node: HandleArgs[0],
  parent: HandleArgs[1],
  state: HandleArgs[2],
  info: HandleArgs[3],
  afterOverride?: string,
  beforeOverride?: string,
): string {
  const next = afterOverride ?? info.after ?? "";
  const scoped = beforeOverride === undefined ? info : { ...info, before: beforeOverride };
  const lineEnd = /^[\r\n]/.test(next);
  if (lineEnd && parent?.children?.at(-1) !== node) return state.safe(value, scoped);
  let end = value.length;
  while (end > 0 && (value[end - 1] === " " || value[end - 1] === "\t")) end--;
  const trailing = value.slice(end);
  return (
    state.safe(value.slice(0, end), {
      ...scoped,
      after: lineEnd ? next : trailing + next,
    }) + trailing
  );
}

/** Keep canonical `[[id:...|...]]` text byte-for-byte while serializing rich
 * Markdown, so bracket escaping never corrupts the stored document link. */
export const wikilinkTextHandler: Handle = (node, parent, state, info) => {
  const value: string = node?.value ?? "";
  if (!value.includes("[[id:")) return plainText(value, node, parent, state, info);
  const pattern = new RegExp(WIKILINK_PATTERN.source, "g");
  let match: RegExpExecArray | null;
  let last = 0;
  let found = false;
  let out = "";
  while ((match = pattern.exec(value))) {
    found = true;
    if (match.index > last) {
      out += plainText(
        value.slice(last, match.index),
        node,
        parent,
        state,
        info,
        value.slice(match.index),
        last === 0 ? info.before : value[match.index - 1],
      );
    }
    out += match[0];
    last = match.index + match[0].length;
  }
  if (!found) return plainText(value, node, parent, state, info);
  if (last < value.length)
    out += plainText(value.slice(last), node, parent, state, info, undefined, "]");
  return out;
};

/** Register wikilink-preserving Markdown serialization before Crepe creates its editor. */
export function preserveWikilinksInMarkdown(editor: Editor): void {
  editor.config((ctx) => {
    ctx.update(remarkStringifyOptionsCtx, (options) => ({
      ...options,
      handlers: { ...(options.handlers ?? {}), text: wikilinkTextHandler },
    }));
  });
}
