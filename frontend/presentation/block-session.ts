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
