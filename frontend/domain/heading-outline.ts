/**
 * Local-only heading outline, fold visibility and subtree focus rules.
 *
 * Clean-room Graphstead design; no upstream editor code is imported. Every rule
 * operates on the canonical Markdown string without mutating it. Heading IDs are
 * deterministic local view-state keys for fold/focus state only — they are never
 * durable server anchor IDs (see docs/heading-section-anchors-rfc.md).
 */

export type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

export interface HeadingEntry {
  /** Deterministic local view-state key; never a durable server anchor ID. */
  id: string;
  level: HeadingLevel;
  /** ATX heading text after markers/closing hashes, preserving Unicode form. */
  text: string;
  /** Zero-based inclusive line index of the heading line. */
  lineStart: number;
  /** Zero-based exclusive line index of the heading line. */
  lineEnd: number;
  /** Zero-based exclusive line index ending the heading's section. */
  sectionEndLine: number;
  /** Inclusive character offset of the heading line (after a leading BOM on line 0). */
  startOffset: number;
  /** Exclusive character offset of the heading line before its line ending. */
  endOffset: number;
  /** Exact character offset where the next line starts after the heading line ending. */
  bodyStartOffset: number;
  /** Exclusive character offset where the heading's section ends. */
  sectionEndOffset: number;
  /** Local section-body fingerprint for edit continuity; never a durable anchor. */
  bodyDigest: string;
  parentId: string | null;
  /** Zero-based depth in the heading tree. */
  depth: number;
}

export type FoldState = ReadonlySet<string>;

export interface VisibleRange {
  /** Zero-based inclusive line index. */
  startLine: number;
  /** Zero-based exclusive line index. */
  endLine: number;
  /** Inclusive character offset. */
  startOffset: number;
  /** Exclusive character offset. */
  endOffset: number;
}

export interface FocusSnapshot {
  caretOffset: number;
  scrollTop: number;
}

export interface SubtreeFocusState {
  headingId: string;
  /** Inclusive start and exclusive end of the focused subtree section. */
  range: VisibleRange;
  /** Strict ancestors from root heading to the focused heading's parent. */
  ancestorPath: HeadingEntry[];
  /** Breadcrumb from root heading through the focused heading. */
  breadcrumb: HeadingEntry[];
  /** Caller-supplied return position captured when focus began. */
  snapshot: FocusSnapshot;
}

export interface SubtreeFocusExit {
  focus: null;
  snapshot: FocusSnapshot;
}

export interface HeadingViewState {
  folded: FoldState;
  focus: SubtreeFocusState | null;
}

function bodyFingerprint(raw: string, start: number, end: number): string {
  let first = 0x811c9dc5;
  let second = 0x9e3779b9;
  for (let i = start; i < end; i++) {
    const code = raw.charCodeAt(i);
    first = Math.imul(first ^ code, 0x01000193) >>> 0;
    second = Math.imul(second ^ code, 0x85ebca6b) >>> 0;
  }
  return `${end - start}:${first.toString(16)}:${second.toString(16)}`;
}

interface SourceLine {
  /** Physical start offset of the line, including a BOM on line 0. */
  start: number;
  /** Exclusive offset of line content before the line ending. */
  contentEnd: number;
  /** Offsets after the line ending, or raw.length at EOF. */
  next: number;
  /** Line text without a BOM on line 0. */
  text: string;
}

function scanLines(raw: string): SourceLine[] {
  const out: SourceLine[] = [];
  const re = /([^\r\n]*)(\r\n|\n|\r|$)/g;
  let p = 0;
  while (p < raw.length) {
    re.lastIndex = p;
    const match = re.exec(raw);
    if (!match || match[0].length === 0) break;
    const content = match[1];
    const text = p === 0 ? content.replace(/^\uFEFF/, "") : content;
    out.push({
      start: p,
      contentEnd: p + content.length,
      next: p + match[0].length,
      text,
    });
    p += match[0].length;
  }
  return out;
}

function lineStartOffset(line: SourceLine, text: string): number {
  // The first line's BOM stays in the source but is not part of heading text.
  return text.length === line.contentEnd - line.start ? line.start : line.start + 1;
}

function headingText(content: string): string {
  const trimmed = content.trim();
  if (/^#+$/.test(trimmed)) return "";
  return trimmed.replace(/[ \t]+#+[ \t]*$/, "").trim();
}

/** Parse ATX headings H1–H6 outside fenced code, preserving every source byte. */
export function buildHeadingOutline(raw: string): HeadingEntry[] {
  const lines = scanLines(raw);
  const entries: Omit<
    HeadingEntry,
    "sectionEndLine" | "sectionEndOffset" | "bodyDigest" | "parentId" | "depth"
  >[] = [];

  let fence: { char: string; length: number } | null = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const text = line.text;

    if (fence) {
      const closing = new RegExp(`^ {0,3}${fence.char}{${fence.length},}[ \\t]*$`);
      if (closing.test(text)) fence = null;
      continue;
    }

    const fenceMatch = text.match(/^ {0,3}(`{3,}|~{3,})(.*)$/s);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const info = fenceMatch[2];
      const char = marker[0];
      const validInfo = char === "~" || !info.includes("`");
      if (validInfo) {
        fence = { char, length: marker.length };
        continue;
      }
    }

    const headingMatch = text.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/s);
    if (!headingMatch) continue;

    const level = headingMatch[1].length as HeadingLevel;
    const headingContent = headingText(headingMatch[2] ?? "");
    entries.push({
      id: `h:${index}:${level}:${headingContent}`,
      level,
      text: headingContent,
      lineStart: index,
      lineEnd: index + 1,
      startOffset: lineStartOffset(line, text),
      endOffset: line.contentEnd,
      bodyStartOffset: line.next,
    });
  }

  const outline: HeadingEntry[] = entries.map((entry) => ({
    ...entry,
    sectionEndLine: lines.length,
    sectionEndOffset: raw.length,
    bodyDigest: "",
    parentId: null,
    depth: 0,
  }));

  // Next heading with level <= current determines the section's half-open end.
  const nextBoundary = new Array<number>(outline.length).fill(-1);
  const stack: number[] = [];
  for (let i = outline.length - 1; i >= 0; i--) {
    while (stack.length > 0 && outline[stack[stack.length - 1]].level > outline[i].level) {
      stack.pop();
    }
    nextBoundary[i] = stack.length > 0 ? stack[stack.length - 1] : -1;
    stack.push(i);
  }
  for (let i = 0; i < outline.length; i++) {
    const boundary = nextBoundary[i];
    if (boundary >= 0) {
      outline[i].sectionEndLine = outline[boundary].lineStart;
      outline[i].sectionEndOffset = outline[boundary].startOffset;
    }
  }

  // Parents and depth come from the nearest preceding open heading.
  const ancestors: number[] = [];
  for (let i = 0; i < outline.length; i++) {
    while (
      ancestors.length > 0 &&
      outline[ancestors[ancestors.length - 1]].level >= outline[i].level
    ) {
      ancestors.pop();
    }
    const parentIndex = ancestors.length > 0 ? ancestors[ancestors.length - 1] : -1;
    outline[i].parentId = parentIndex >= 0 ? outline[parentIndex].id : null;
    outline[i].depth = ancestors.length;
    ancestors.push(i);
  }

  for (let i = 0; i < outline.length; i++) {
    outline[i].bodyDigest = bodyFingerprint(
      raw,
      outline[i].bodyStartOffset,
      outline[i].sectionEndOffset,
    );
  }

  return outline;
}

export function emptyFoldState(): FoldState {
  return new Set<string>();
}

export function toggleFold(folded: FoldState, headingId: string): FoldState {
  const next = new Set(folded);
  if (next.has(headingId)) next.delete(headingId);
  else next.add(headingId);
  return next;
}

function sameHeadingIdentity(left: HeadingEntry, right: HeadingEntry): boolean {
  return left.level === right.level && left.text === right.text;
}

function identityPopulation(outline: readonly HeadingEntry[], target: HeadingEntry): number {
  let count = 0;
  for (const entry of outline) {
    if (sameHeadingIdentity(entry, target)) count++;
  }
  return count;
}

function headingContinues(
  previous: HeadingEntry,
  current: HeadingEntry,
  outline: readonly HeadingEntry[],
  previousOutline: readonly HeadingEntry[],
  currentById: ReadonlyMap<string, HeadingEntry>,
  previousById: ReadonlyMap<string, HeadingEntry>,
): boolean {
  const oldDigest = previous.bodyDigest;
  const newDigest = current.bodyDigest;
  if (!oldDigest || !newDigest) {
    return (
      identityPopulation(previousOutline, previous) === 1 &&
      identityPopulation(outline, current) === 1
    );
  }

  // If the duplicate-title population changed and the retained key's body also
  // changed, a delete/insert plus edit is ambiguous; drop state conservatively.
  if (
    identityPopulation(previousOutline, previous) !== identityPopulation(outline, current) &&
    oldDigest !== newDigest
  ) {
    return false;
  }

  // If the previous body now appears on an unexplained sibling with the same title,
  // the key was reassigned by an insertion or section move.
  for (const entry of outline) {
    if (entry.id === current.id || !sameHeadingIdentity(entry, previous)) continue;
    if (entry.bodyDigest !== oldDigest) continue;
    const counterpart = previousById.get(entry.id);
    if (
      !counterpart ||
      !sameHeadingIdentity(counterpart, previous) ||
      counterpart.bodyDigest !== oldDigest
    ) {
      return false;
    }
  }

  // If the current body matches a different previous duplicate whose own key no
  // longer carries it, the surviving duplicate was mistaken for the folded one.
  for (const entry of previousOutline) {
    if (entry.id === previous.id || !sameHeadingIdentity(entry, current)) continue;
    if (entry.bodyDigest !== newDigest) continue;
    const counterpart = currentById.get(entry.id);
    if (
      !counterpart ||
      !sameHeadingIdentity(counterpart, current) ||
      counterpart.bodyDigest !== newDigest
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Drop folded keys that no longer match a heading, preserving the rest.
 *
 * Callers MUST supply `previousOutline` when reconciling Markdown edits. Without
 * it continuity cannot be proven, so all folds are cleared conservatively rather
 * than risking a duplicate-title or edit transfer. With it, combined duplicate
 * population changes and body edits are rejected while unique body edits stay folded.
 */
export function pruneFoldState(
  folded: FoldState,
  outline: readonly HeadingEntry[],
  previousOutline?: readonly HeadingEntry[],
): FoldState {
  const currentById = new Map(outline.map((entry) => [entry.id, entry]));
  let changed = false;
  const next = new Set<string>();
  if (!previousOutline) {
    return folded.size === 0 ? folded : new Set<string>();
  }

  const previousById = new Map(previousOutline.map((entry) => [entry.id, entry]));
  for (const id of folded) {
    const current = currentById.get(id);
    const previous = previousById.get(id);
    if (
      !current ||
      !previous ||
      !headingContinues(previous, current, outline, previousOutline, currentById, previousById)
    ) {
      changed = true;
      continue;
    }
    next.add(id);
  }
  return changed ? next : folded;
}

export function computeAncestorPath(
  outline: readonly HeadingEntry[],
  headingId: string,
): HeadingEntry[] {
  const byId = new Map(outline.map((entry) => [entry.id, entry]));
  const target = byId.get(headingId);
  if (!target) return [];
  const path: HeadingEntry[] = [];
  const seen = new Set<string>();
  let parentId = target.parentId;
  while (parentId !== null && !seen.has(parentId)) {
    const parent = byId.get(parentId);
    if (!parent) break;
    seen.add(parentId);
    path.push(parent);
    parentId = parent.parentId;
  }
  path.reverse();
  return path;
}

/** Remove only folded sections that hide the target line. */
export function revealLineInFoldState(
  folded: FoldState,
  outline: readonly HeadingEntry[],
  line: number,
): FoldState {
  if (!Number.isFinite(line) || line < 0) return folded;
  let removed = false;
  const next = new Set(folded);
  for (const entry of outline) {
    if (!next.has(entry.id)) continue;
    if (line >= entry.lineEnd && line < entry.sectionEndLine) {
      next.delete(entry.id);
      removed = true;
    }
  }
  return removed ? next : folded;
}

/** Remove only folded sections that hide the target character offset. */
export function revealOffsetInFoldState(
  folded: FoldState,
  outline: readonly HeadingEntry[],
  offset: number,
): FoldState {
  if (!Number.isFinite(offset) || offset < 0) return folded;
  let removed = false;
  const next = new Set(folded);
  for (const entry of outline) {
    if (!next.has(entry.id)) continue;
    if (offset >= entry.bodyStartOffset && offset < entry.sectionEndOffset) {
      next.delete(entry.id);
      removed = true;
    }
  }
  return removed ? next : folded;
}

function mergedHiddenIntervals(
  outline: readonly HeadingEntry[],
  folded: FoldState,
  baseStartLine: number,
  baseEndLine: number,
  insideFocus: boolean,
): Array<[number, number]> {
  const hidden: Array<[number, number]> = [];
  for (const entry of outline) {
    if (!folded.has(entry.id)) continue;
    if (entry.lineEnd >= entry.sectionEndLine) continue;
    if (insideFocus && (entry.lineStart < baseStartLine || entry.lineStart >= baseEndLine)) {
      continue;
    }
    const start = Math.max(entry.lineEnd, baseStartLine);
    const end = Math.min(entry.sectionEndLine, baseEndLine);
    if (start < end) hidden.push([start, end]);
  }
  hidden.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [];
  for (const [start, end] of hidden) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

function focusRange(entry: HeadingEntry): VisibleRange {
  return {
    startLine: entry.lineStart,
    endLine: entry.sectionEndLine,
    startOffset: entry.startOffset,
    endOffset: entry.sectionEndOffset,
  };
}

/**
 * Visible half-open ranges of the canonical document after folding and optional
 * subtree focus. Folded heading lines stay visible; their hidden content is the
 * section after the heading line. Focus bounds are always resolved from the
 * current outline, never from a cached range snapshot.
 */
export function computeVisibleRanges(
  raw: string,
  outline: readonly HeadingEntry[],
  folded: FoldState,
  focus: SubtreeFocusState | null = null,
): VisibleRange[] {
  const lines = scanLines(raw);
  const focusedEntry = focus ? outline.find((entry) => entry.id === focus.headingId) : undefined;
  const activeRange = focusedEntry ? focusRange(focusedEntry) : null;
  const baseStartLine = activeRange ? activeRange.startLine : 0;
  const baseEndLine = activeRange ? activeRange.endLine : lines.length;
  const baseStartOffset = activeRange ? activeRange.startOffset : 0;
  const baseEndOffset = activeRange ? activeRange.endOffset : raw.length;
  if (baseStartLine >= baseEndLine) return [];

  const hidden = mergedHiddenIntervals(
    outline,
    folded,
    baseStartLine,
    baseEndLine,
    activeRange !== null,
  );
  const ranges: VisibleRange[] = [];
  const pushRange = (startLine: number, endLine: number) => {
    if (startLine >= endLine) return;
    const startOffset =
      startLine === baseStartLine ? baseStartOffset : (lines[startLine]?.start ?? raw.length);
    const endOffset =
      endLine === baseEndLine ? baseEndOffset : (lines[endLine]?.start ?? raw.length);
    ranges.push({ startLine, endLine, startOffset, endOffset });
  };

  let cursor = baseStartLine;
  for (const [start, end] of hidden) {
    if (start > cursor) pushRange(cursor, start);
    cursor = Math.max(cursor, end);
  }
  if (cursor < baseEndLine) pushRange(cursor, baseEndLine);
  return ranges;
}

export function computeFocusSubtree(
  outline: readonly HeadingEntry[],
  headingId: string,
  snapshot: FocusSnapshot = { caretOffset: 0, scrollTop: 0 },
): SubtreeFocusState | null {
  const entry = outline.find((item) => item.id === headingId);
  if (!entry) return null;
  const ancestorPath = computeAncestorPath(outline, headingId);
  return {
    headingId,
    range: focusRange(entry),
    ancestorPath,
    breadcrumb: [...ancestorPath, entry],
    snapshot: { caretOffset: snapshot.caretOffset, scrollTop: snapshot.scrollTop },
  };
}

/**
 * Re-resolve retained focus against the current outline while preserving the
 * caller return snapshot. Missing or ambiguous headings clear focus.
 *
 * Callers MUST supply `previousOutline` when reconciling Markdown edits so
 * duplicate-population changes combined with body edits clear focus
 * conservatively. Without it, bounds are only re-resolved for an unchanged
 * outline identity.
 */
export function refreshFocusSubtree(
  focus: SubtreeFocusState | null,
  outline: readonly HeadingEntry[],
  previousOutline?: readonly HeadingEntry[],
): SubtreeFocusState | null {
  if (!focus) return null;
  const current = outline.find((entry) => entry.id === focus.headingId);
  if (!current) return null;
  if (previousOutline) {
    const previous = previousOutline.find((entry) => entry.id === focus.headingId);
    if (!previous) return null;
    const currentById = new Map(outline.map((entry) => [entry.id, entry]));
    const previousById = new Map(previousOutline.map((entry) => [entry.id, entry]));
    if (!headingContinues(previous, current, outline, previousOutline, currentById, previousById)) {
      return null;
    }
  }
  return computeFocusSubtree(outline, focus.headingId, focus.snapshot);
}

export function exitFocusSubtree(focus: SubtreeFocusState | null): SubtreeFocusExit | null {
  if (!focus) return null;
  return {
    focus: null,
    snapshot: {
      caretOffset: focus.snapshot.caretOffset,
      scrollTop: focus.snapshot.scrollTop,
    },
  };
}

export function emptyHeadingViewState(): HeadingViewState {
  return { folded: new Set<string>(), focus: null };
}

/** Clearing fold and focus state on an access or context change returns defaults. */
export function clearHeadingViewState(): HeadingViewState {
  return emptyHeadingViewState();
}
