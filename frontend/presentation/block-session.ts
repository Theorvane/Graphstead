import type { MarkdownBlock } from "../contracts/markdown";

export interface BlockRange {
  start: number;
  end: number;
  sourceOnly: boolean;
  separator?: string;
}

/** A pending insertion changes no source bytes until it contains text. */
export function insertionText(text: string, separator = ""): string {
  return text ? separator + text : "";
}

/** Insert before blank source bytes, but after a BOM, without normalizing either. */
export function emptyAnchor(raw: string): number {
  return raw.startsWith("\ufeff") ? 1 : 0;
}

/** Keep the active editor row mounted even when its Markdown parses as empty. */
export function editingRows(blocks: MarkdownBlock[], active: BlockRange | null): MarkdownBlock[] {
  if (!active) return blocks;
  const rows = blocks
    .filter((block) => block.start <= active.start || block.start >= active.end)
    .map((block) => (block.start === active.start ? { ...block, end: active.end } : block));
  if (!rows.some((block) => block.start === active.start)) {
    rows.push({ type: "p", start: active.start, end: active.end, line: 0 });
  }
  return rows.sort((a, b) => a.start - b.start);
}

/** An insertion's leading separator is a seam, not movable row content.
 * Keep the full range for editing/deletion so clearing an insertion restores bytes.
 */
export function movementRows(blocks: MarkdownBlock[], active: BlockRange | null): MarkdownBlock[] {
  return editingRows(blocks, active).map((row) =>
    active && row.start === active.start && active.end > active.start
      ? { ...row, start: row.start + (active.separator?.length || 0) }
      : row,
  );
}

export interface DocumentSegment {
  id: string;
  kind: "rich" | "raw";
  start: number;
  end: number;
  separator?: string;
  pending?: boolean;
  blockType?: string;
}

/** Group adjacent rich-editable Markdown blocks into contiguous Notion-like canvases
 * while isolating unsupported slices (frontmatter, wikilinks, raw HTML) to exact byte ranges.
 */
export function buildSegments(
  raw: string,
  blocks: MarkdownBlock[],
  isSupported: (block: MarkdownBlock, source: string) => boolean,
  eol = "\n",
): DocumentSegment[] {
  if (!blocks.length) {
    const anchor = emptyAnchor(raw);
    return [{ id: "seg-0", kind: "rich", start: anchor, end: anchor, pending: true }];
  }
  const segments: DocumentSegment[] = [];
  for (const block of blocks) {
    if (isSupported(block, raw)) {
      const prev = segments.at(-1);
      if (prev && prev.kind === "rich" && !prev.pending) {
        prev.end = block.end;
      } else {
        segments.push({
          id: `seg-${segments.length}`,
          kind: "rich",
          start: block.start,
          end: block.end,
        });
      }
    } else {
      segments.push({
        id: `seg-${segments.length}`,
        kind: "raw",
        start: block.start,
        end: block.end,
        blockType: block.type,
      });
    }
  }
  // Ensure the user can always continue writing naturally below a trailing raw/frontmatter block.
  if (segments.at(-1)?.kind === "raw") {
    const separator = raw.endsWith(eol.repeat(2)) ? "" : raw.endsWith(eol) ? eol : eol.repeat(2);
    segments.push({
      id: `seg-${segments.length}`,
      kind: "rich",
      start: raw.length,
      end: raw.length,
      separator,
      pending: true,
    });
  }
  return segments;
}

/** Update the edited segment's end offset and shift all following segments by delta. */
export function shiftSegmentsAfterEdit(
  segments: DocumentSegment[],
  index: number,
  replacementLength: number,
): DocumentSegment[] {
  const target = segments[index];
  if (!target) return segments;
  const delta = replacementLength - (target.end - target.start);
  return segments.map((seg, i) => {
    if (i === index) {
      return {
        ...seg,
        end: seg.start + replacementLength,
        pending: replacementLength === 0 && seg.pending,
      };
    }
    if (i > index) {
      return { ...seg, start: seg.start + delta, end: seg.end + delta };
    }
    return seg;
  });
}

/** Move entire displayed rows; source seams stay in their original slots. */
export function reorderRows(raw: string, rows: MarkdownBlock[], from: number, to: number): string {
  if (from === to || from < 0 || to < 0 || from >= rows.length || to >= rows.length) return raw;
  if (rows.some((row, i) => row.start > row.end || (i > 0 && row.start < rows[i - 1].end)))
    return raw;
  if (rows.slice(Math.min(from, to), Math.max(from, to) + 1).some((row) => row.start === row.end))
    return raw;
  const content = rows.map((row) => raw.slice(row.start, row.end));
  const [moved] = content.splice(from, 1);
  content.splice(to, 0, moved);
  return (
    raw.slice(0, rows[0].start) +
    rows.map((row, i) => content[i] + raw.slice(row.end, rows[i + 1]?.start ?? raw.length)).join("")
  );
}
