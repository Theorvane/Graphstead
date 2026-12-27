import type { NoteSummary } from "../contracts/wiki";

export interface PageRow {
  note: NoteSummary;
  root: NoteSummary;
  parentId: string | null;
  depth: number;
  hasChildren: boolean;
  expanded: boolean;
  position: number;
  size: number;
}

/** Only the current server-visible summaries participate. Missing parents are
 * roots, never a reason to fetch or reveal another note. Iterative traversal also
 * bounds work for long chains and tolerates malformed cyclic input. */
export function pageRows(
  notes: NoteSummary[],
  filter: string,
  closed: ReadonlySet<string>,
): PageRow[] {
  const byId = new Map(notes.map((note) => [note.id, note]));
  const parents = new Map(
    notes.map((note) => [
      note.id,
      note.parent_id && note.parent_id !== note.id && byId.has(note.parent_id)
        ? note.parent_id
        : null,
    ]),
  );
  const settled = new Set<string>();
  for (const note of notes) {
    const chain: string[] = [],
      positions = new Map<string, number>();
    let id: string | null = note.id;
    while (id && !settled.has(id)) {
      const at = positions.get(id);
      if (at !== undefined) {
        // One deterministic root per cycle; no page disappears or repeats.
        parents.set(chain.slice(at).sort()[0], null);
        break;
      }
      positions.set(id, chain.length);
      chain.push(id);
      id = parents.get(id) ?? null;
    }
    chain.forEach((id) => settled.add(id));
  }
  const kept = new Set<string>(),
    query = filter.toLocaleLowerCase();
  for (const note of notes) {
    if (query && !note.title.toLocaleLowerCase().includes(query)) continue;
    let id: string | null = note.id;
    while (id && !kept.has(id)) {
      kept.add(id);
      id = parents.get(id) ?? null;
    }
  }
  const children = new Map<string | null, NoteSummary[]>();
  for (const note of byId.values()) {
    if (!kept.has(note.id)) continue;
    const parent = parents.get(note.id) ?? null;
    const siblings = children.get(parent) ?? [];
    siblings.push(note);
    children.set(parent, siblings);
  }
  const rows: PageRow[] = [];
  const roots = children.get(null) ?? [];
  const pending = roots
    .map((note, index) => ({ note, root: note, depth: 0, position: index + 1, size: roots.length }))
    .reverse();
  while (pending.length) {
    const current = pending.pop()!;
    const nested = children.get(current.note.id) ?? [];
    const expanded = !!query || !closed.has(current.note.id);
    rows.push({
      ...current,
      parentId: parents.get(current.note.id) ?? null,
      hasChildren: !!nested.length,
      expanded,
    });
    if (expanded)
      for (let i = nested.length - 1; i >= 0; i--)
        pending.push({
          note: nested[i],
          root: current.root,
          depth: current.depth + 1,
          position: i + 1,
          size: nested.length,
        });
  }
  return rows;
}

/** Return true when moving `noteId` under `targetParentId` (or root when null) is acyclic and changes parent. */
export function canReparent(
  notes: readonly NoteSummary[],
  noteId: string,
  targetParentId: string | null,
): boolean {
  if (!noteId || noteId === targetParentId) return false;
  const byId = new Map(notes.map((n) => [n.id, n]));
  const current = byId.get(noteId);
  if (!current) return false;
  const currentParent =
    current.parent_id && byId.has(current.parent_id) ? current.parent_id : null;
  if (currentParent === targetParentId) return false;
  if (targetParentId === null) return true;
  if (!byId.has(targetParentId)) return false;
  const seen = new Set<string>();
  let cursor: string | null = targetParentId;
  while (cursor && !seen.has(cursor)) {
    if (cursor === noteId) return false;
    seen.add(cursor);
    cursor = byId.get(cursor)?.parent_id ?? null;
  }
  return true;
}
