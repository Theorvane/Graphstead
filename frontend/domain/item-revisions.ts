/**
 * Pure item revision graph. Local acknowledgments are followed only through
 * input→output edges whose linked snapshot matches the draft's rendered tuple.
 * A draft keeps its original content revision guard across sibling edits:
 * content advances only across a single matching step from the draft's guard.
 */

export interface ItemRevisionTuple {
  rev: number;
  noteRev?: number | null;
  propertiesRev?: number | null;
  contentRev?: number | null;
}

export type ItemAckEdge = { from: ItemRevisionTuple; to: ItemRevisionTuple };
export type ItemAckNotification = ItemAckEdge;
export type ItemAckToken = ItemAckEdge;

export interface DraftOriginTokens {
  expectedRev: number;
  expectedNoteRev?: number | null;
  expectedPropertiesRev?: number | null;
  expectedContentRev?: number | null;
}

export function sameLinkedSnapshot(
  a: { noteRev?: number | null; propertiesRev?: number | null },
  b: { noteRev?: number | null; propertiesRev?: number | null },
): boolean {
  return (
    (a.noteRev ?? null) === (b.noteRev ?? null) &&
    (a.propertiesRev ?? null) === (b.propertiesRev ?? null)
  );
}

export function sameAckSnapshot(a: ItemRevisionTuple, b: ItemRevisionTuple): boolean {
  return (
    a.rev === b.rev && sameLinkedSnapshot(a, b) && (a.contentRev ?? null) === (b.contentRev ?? null)
  );
}

function advancesContent(
  current: number | null | undefined,
  from: number | null | undefined,
  to: number | null | undefined,
): boolean {
  return (
    typeof current === "number" &&
    typeof from === "number" &&
    typeof to === "number" &&
    current === from &&
    to === current + 1
  );
}

/**
 * Follow one local acknowledgment edge from a draft tuple. Item rev and linked
 * tokens advance when the edge input matches the draft's revision and linked
 * snapshot. The content guard advances only when the edge is a single
 * contiguous step from the draft's own content revision; a peer revision that
 * makes the acknowledgment jump (B1 → B3) never overwrites the guard.
 */
export function followAckEdge(
  current: ItemRevisionTuple,
  edge: ItemAckEdge,
): ItemRevisionTuple | null {
  if (edge.from.rev !== current.rev) return null;
  if (edge.to.rev <= edge.from.rev) return null;
  if (!sameLinkedSnapshot(current, edge.from)) return null;
  return {
    rev: edge.to.rev,
    noteRev: edge.to.noteRev ?? current.noteRev,
    propertiesRev: edge.to.propertiesRev ?? current.propertiesRev,
    contentRev: advancesContent(current.contentRev, edge.from.contentRev, edge.to.contentRev)
      ? edge.to.contentRev
      : current.contentRev,
  };
}

/** Advance a draft's pinned origin across an acknowledgment using one rule. */
export function advanceOriginAcrossAck<T extends DraftOriginTokens>(
  origin: T,
  edge: ItemAckEdge,
): T | null {
  const next = followAckEdge(
    {
      rev: origin.expectedRev,
      noteRev: origin.expectedNoteRev,
      propertiesRev: origin.expectedPropertiesRev,
      contentRev: origin.expectedContentRev,
    },
    edge,
  );
  if (!next) return null;
  return {
    ...origin,
    expectedRev: next.rev,
    expectedNoteRev: next.noteRev ?? origin.expectedNoteRev,
    expectedPropertiesRev: next.propertiesRev ?? origin.expectedPropertiesRev,
    expectedContentRev: next.contentRev ?? origin.expectedContentRev,
  };
}

/**
 * Resolve a draft's effective CAS tuple from local acknowledgment edges and
 * cached tokens. A cached token supplements only when its output linked
 * snapshot matches this exact draft and its input content guard matches the
 * draft's own guard (single contiguous step). A chain edge is followed only
 * when its input matches the draft's revision and linked snapshot.
 */
export function resolveRowAckSnapshot(
  start: ItemRevisionTuple,
  chain?: Map<number, ItemAckEdge>,
  tokens?: Map<number, ItemAckToken>,
): ItemRevisionTuple {
  let current: ItemRevisionTuple = { ...start };
  if (chain) {
    const seen = new Set<number>();
    while (!seen.has(current.rev)) {
      const edge = chain.get(current.rev);
      if (!edge) break;
      const next = followAckEdge(current, edge);
      if (!next) break;
      seen.add(current.rev);
      current = next;
    }
  }
  const token = tokens?.get(current.rev);
  if (token) {
    if (token.to.rev === current.rev && sameLinkedSnapshot(current, token.to)) {
      if (advancesContent(current.contentRev, token.from.contentRev, token.to.contentRev)) {
        current = {
          ...current,
          contentRev: token.to.contentRev,
        };
      }
    } else if (token.from.rev === current.rev) {
      const next = followAckEdge(current, token);
      if (next) current = next;
    }
  }
  return current;
}

/** Without a draft snapshot only unlinked edges can be followed safely. */
export function walkRowAckChain(
  chain: Map<number, ItemAckEdge> | undefined,
  baseRev: number,
): number {
  let rev = baseRev;
  if (!chain) return rev;
  const seen = new Set<number>();
  while (!seen.has(rev)) {
    const edge = chain.get(rev);
    if (!edge) break;
    if (edge.from.noteRev !== undefined || edge.from.propertiesRev !== undefined) break;
    seen.add(rev);
    rev = edge.to.rev;
  }
  return rev;
}

export function itemRevisionTuple(
  item: {
    rev: number;
    note_rev?: number | null;
    properties_rev?: number | null;
  },
  contentRev?: number | null,
): ItemRevisionTuple {
  return {
    rev: item.rev,
    noteRev: item.note_rev,
    propertiesRev: item.properties_rev,
    contentRev,
  };
}
