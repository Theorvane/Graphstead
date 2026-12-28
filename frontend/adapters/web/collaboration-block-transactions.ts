import type { SourceEdit } from "../../contracts/collaboration";
import { orderedSourceEdits, scalarBoundary, SourceReplica } from "./collaboration-source";

type SourceRange = Pick<SourceEdit, "from" | "to">;
interface AnchoredRange {
  from: ReturnType<SourceReplica["anchor"]>;
  to: ReturnType<SourceReplica["anchor"]>;
  expected: string;
}

/** Captures source patches/read dependencies, not rich-text intent. A future
 * renderer mapper must provide the complete read set for structural decisions.
 * Every plan is single-use, including failed/conflicting plans.
 */
export class AnchoredSourceTransaction {
  private readonly patches: { range: AnchoredRange; insert: string }[];
  private readonly reads: AnchoredRange[];
  private consumed = false;

  constructor(
    private readonly replica: SourceReplica,
    edits: readonly SourceEdit[],
    readRanges: readonly SourceRange[] = [],
  ) {
    if (replica.doc.isDestroyed) throw new Error("Source replica disposed");
    if (readRanges.length > 128) throw new Error("Source read-set capacity exceeded");
    const source = replica.body.toString();
    const capture = ({ from, to }: SourceRange): AnchoredRange => {
      if (!scalarBoundary(source, from) || !scalarBoundary(source, to) || to < from)
        throw new Error("Invalid source read range");
      return {
        from: replica.anchor(from, -1),
        to: replica.anchor(to, 0),
        expected: source.slice(from, to),
      };
    };
    this.patches = orderedSourceEdits(source, edits).map((edit) => ({
      range: capture(edit),
      insert: edit.insert,
    }));
    this.reads = readRanges.map(capture);
  }

  /** Rebase, verify all dependencies, then commit once. false means conflict,
   * disposed, consumed or no-op; none commits this plan's patches. No stale retry.
   */
  apply(): boolean {
    if (this.consumed || this.replica.doc.isDestroyed) return false;
    this.consumed = true;
    const source = this.replica.body.toString();
    const resolve = (range: AnchoredRange): SourceRange | null => {
      const from = this.replica.resolve(range.from);
      const to = this.replica.resolve(range.to);
      if (
        from === null ||
        to === null ||
        to < from ||
        !scalarBoundary(source, from) ||
        !scalarBoundary(source, to) ||
        source.slice(from, to) !== range.expected
      )
        return null;
      return { from, to };
    };
    if (this.reads.some((range) => !resolve(range))) return false;
    const edits: SourceEdit[] = [];
    for (const patch of this.patches) {
      const range = resolve(patch.range);
      if (!range) return false;
      edits.push({ ...range, insert: patch.insert });
    }
    // Remote deletion can collapse individually valid anchors onto one point.
    // Revalidate the rebased batch before editBatch starts its transaction.
    try {
      orderedSourceEdits(source, edits);
    } catch {
      return false;
    }
    return this.replica.editBatch(edits);
  }
}
