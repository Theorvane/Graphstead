/** Raw Markdown is canonical; presentation state must never normalize it. */
export function replaceSlice(raw: string, start: number, end: number, text: string): string {
  return raw.slice(0, start) + text + raw.slice(end);
}
export function canClearDirty(
  current: { raw: string; note: { title: string } | null },
  sent: { body: string; title: string },
): boolean {
  return current.raw === sent.body && current.note?.title === sent.title;
}
export interface EditHistory {
  undo: string[];
  redo: string[];
}
export function emptyHistory(): EditHistory {
  return { undo: [], redo: [] };
}
export function recordEdit(history: EditHistory, raw: string): void {
  history.undo.push(raw);
  history.undo = history.undo.slice(-100);
  history.redo = [];
}
