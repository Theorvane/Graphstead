import type { MarkdownBlock } from "../contracts/markdown";

export interface BlockRange {
  start: number;
  end: number;
  sourceOnly: boolean;
}

/** Insert before blank source bytes, but after a BOM, without normalizing either. */
export function emptyAnchor(raw: string): number {
  return raw.startsWith("\ufeff") ? 1 : 0;
}

/** Keep the active editor row mounted even when its Markdown parses as empty. */
export function editingRows(blocks: MarkdownBlock[], active: BlockRange | null): MarkdownBlock[] {
  if (!active) return blocks;
  const rows = blocks.filter((block) => block.start <= active.start || block.start >= active.end);
  if (!rows.some((block) => block.start === active.start)) {
    rows.push({ type: "p", start: active.start, end: active.end, line: 0 });
  }
  return rows.sort((a, b) => a.start - b.start);
}
