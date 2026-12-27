export type NavigationTarget = { noteId: string | null; epoch: number };

/** A deferred navigation frame must yield to a newer note or user editing. */
export function resetNoteScroll(
  root: HTMLElement | null,
  target: NavigationTarget,
  current: NavigationTarget,
): boolean {
  if (!root || !target.noteId || target.noteId !== current.noteId || target.epoch !== current.epoch)
    return false;
  const blocks = root.querySelector<HTMLElement>("#blocks");
  if (blocks && blocks.dataset.documentKey !== target.noteId) return false;
  const active = root.ownerDocument.activeElement;
  if (blocks?.contains(active) && active?.closest(".blk")) return false;
  root.querySelectorAll<HTMLElement>(".scroll").forEach((node) => {
    node.scrollTop = 0;
  });
  return true;
}
