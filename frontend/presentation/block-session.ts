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
