import * as Y from "yjs";
import type { SourceEdit } from "../../contracts/collaboration";

/** JS/Yjs positions are UTF-16; prohibit splitting a Unicode scalar. */
export function scalarBoundary(text: string, index: number): boolean {
  if (!Number.isSafeInteger(index) || index < 0 || index > text.length) return false;
  const left = text.charCodeAt(index - 1);
  const right = text.charCodeAt(index);
  return !(left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff);
}

export function scalarText(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

/** Validate one immutable projection before any Yjs mutation. Ambiguous patches
 * at the same start and overlapping replacements are rejected. Adjacent ranges
 * are allowed; offsets never depend on caller iteration order.
 */
export function orderedSourceEdits(raw: string, edits: readonly SourceEdit[]): SourceEdit[] {
  if (edits.length > 128) throw new Error("Source transaction capacity exceeded");
  const ordered = edits.map((edit) => ({ ...edit })).sort((a, b) => a.from - b.from);
  for (let index = 0; index < ordered.length; index++) {
    const edit = ordered[index];
    const previous = ordered[index - 1];
    if (
      !scalarBoundary(raw, edit.from) ||
      !scalarBoundary(raw, edit.to) ||
      edit.to < edit.from ||
      !scalarText(edit.insert) ||
      (previous && (previous.to > edit.from || previous.from === edit.from))
    )
      throw new Error("Invalid source transaction");
  }
  return ordered;
}

/** Minimal scalar-safe delta; no Markdown parsing or newline normalization. */
export function sourceDelta(before: string, after: string): SourceEdit {
  let from = 0;
  while (from < before.length && from < after.length && before[from] === after[from]) from++;
  while (!scalarBoundary(before, from) || !scalarBoundary(after, from)) from--;
  let to = before.length;
  let end = after.length;
  while (to > from && end > from && before[to - 1] === after[end - 1]) {
    to--;
    end--;
  }
  while (!scalarBoundary(before, to) || !scalarBoundary(after, end)) {
    to++;
    end++;
  }
  return { from, to, insert: after.slice(from, end) };
}

export class SourceReplica {
  readonly doc = new Y.Doc({ gc: false });
  readonly body = this.doc.getText("body");
  readonly title = this.doc.getText("title");
  readonly localOrigin = {};
  readonly remoteOrigin = {};
  readonly undo = new Y.UndoManager([this.body, this.title], {
    trackedOrigins: new Set([this.localOrigin]),
    captureTimeout: 0,
  });

  /** Only an already-seeded server snapshot may initialize a live epoch. */
  merge(update: Uint8Array): void {
    Y.applyUpdate(this.doc, update, this.remoteOrigin);
  }

  edit(edit: SourceEdit, field: "body" | "title" = "body"): void {
    this.editBatch([edit], field);
  }

  /** Atomic local undo unit. All offsets refer to the same pre-edit source.
   * This is not a rich-text serializer or a permission/epoch capability.
   */
  editBatch(edits: readonly SourceEdit[], field: "body" | "title" = "body"): boolean {
    if (this.doc.isDestroyed) throw new Error("Source replica disposed");
    const text = this[field];
    const raw = text.toString();
    const ordered = orderedSourceEdits(raw, edits).filter(
      (edit) => raw.slice(edit.from, edit.to) !== edit.insert,
    );
    if (!ordered.length) return false;
    let applied = false;
    let started: Y.Transaction | null = null;
    const observeStart = (transaction: Y.Transaction) => {
      if (started === null) started = transaction;
    };
    const admissionOrigin = this.remoteOrigin;
    this.doc.on("beforeTransaction", observeStart);
    try {
      this.doc.transact((transaction) => {
        // Admission is untracked: nested peer merges must never inherit a local
        // undo/outbox origin when this batch is declined. Only an owned, pristine
        // standalone transaction may be promoted immediately before our writes.
        if (started !== transaction) return;
        transaction.origin = admissionOrigin;
        if (
          this.doc.isDestroyed ||
          !transaction.local ||
          transaction.changed.size > 0 ||
          transaction.deleteSet.clients.size > 0 ||
          text.toString() !== raw
        )
          return;
        transaction.origin = this.localOrigin;
        for (const edit of ordered.reverse()) {
          text.delete(edit.from, edit.to - edit.from);
          text.insert(edit.from, edit.insert);
        }
        applied = true;
      }, admissionOrigin);
    } finally {
      this.doc.off("beforeTransaction", observeStart);
    }
    return applied;
  }

  anchor(index: number, assoc = 0): Y.RelativePosition {
    if (!scalarBoundary(this.body.toString(), index)) throw new Error("Invalid source position");
    return Y.createRelativePositionFromTypeIndex(this.body, index, assoc);
  }

  resolve(position: Y.RelativePosition): number | null {
    const absolute = Y.createAbsolutePositionFromRelativePosition(position, this.doc);
    return absolute?.type === this.body ? absolute.index : null;
  }

  destroy(): void {
    this.undo.destroy();
    this.doc.destroy();
  }
}

/** A stale UI projection must never replace a slice after a remote edit.
 * Retry only after updating the editor projection/selection, including IME.
 */
export class SourceSlice {
  private start: Y.RelativePosition;
  private end: Y.RelativePosition;
  constructor(
    readonly replica: SourceReplica,
    from: number,
    to: number,
  ) {
    if (to < from) throw new Error("Invalid source range");
    this.start = replica.anchor(from, -1);
    this.end = replica.anchor(to, 0);
  }

  range(): { from: number; to: number; text: string } | null {
    const from = this.replica.resolve(this.start);
    const to = this.replica.resolve(this.end);
    if (from === null || to === null || to < from) return null;
    return { from, to, text: this.replica.body.toString().slice(from, to) };
  }

  apply(expected: string, edit: SourceEdit): boolean {
    const range = this.range();
    if (!range || range.text !== expected) return false;
    if (edit.from < 0 || edit.to > expected.length) throw new Error("Invalid slice edit");
    const patch = { ...edit, from: range.from + edit.from, to: range.from + edit.to };
    // Preserve the legacy slice API's successful no-op result, but propagate a
    // declined batch when a transaction listener changed the source projection.
    const noOp = this.replica.body.toString().slice(patch.from, patch.to) === patch.insert;
    return this.replica.editBatch([patch]) || noOp;
  }
}
