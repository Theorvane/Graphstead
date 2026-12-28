/** Dependency-free exact line diff preserving EOLs, BOMs and Unicode forms. */

export type DiffKind = "equal" | "remove" | "add";

export interface DiffRow {
  kind: DiffKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface DiffResult {
  rows: DiffRow[];
  simplified: boolean;
}

export interface TextMarkers {
  bom: boolean;
  crlf: boolean;
  lf: boolean;
  cr: boolean;
  noFinalEol: boolean;
}

const LINE_RE = /[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g;
const MAX_DP_CELLS = 1_000_000;

export function tokenizeLines(text: string): string[] {
  if (!text) return [];
  return text.match(LINE_RE) ?? [];
}

export function stripLineEol(token: string): { content: string; eol: "\r\n" | "\n" | "\r" | "" } {
  if (token.endsWith("\r\n")) return { content: token.slice(0, -2), eol: "\r\n" };
  if (token.endsWith("\n")) return { content: token.slice(0, -1), eol: "\n" };
  if (token.endsWith("\r")) return { content: token.slice(0, -1), eol: "\r" };
  return { content: token, eol: "" };
}

export function detectTextMarkers(text: string): TextMarkers {
  const markers: TextMarkers = {
    bom: text.startsWith("\uFEFF"),
    crlf: false,
    lf: false,
    cr: false,
    noFinalEol: false,
  };
  if (!text) return markers;
  const tokens = tokenizeLines(text);
  for (const token of tokens) {
    if (token.endsWith("\r\n")) markers.crlf = true;
    else if (token.endsWith("\n")) markers.lf = true;
    else if (token.endsWith("\r")) markers.cr = true;
    else markers.noFinalEol = true;
  }
  return markers;
}

export function diffLines(oldText: string, newText: string): DiffResult {
  const a = tokenizeLines(oldText);
  const b = tokenizeLines(newText);

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix++;
  }

  let aEnd = a.length;
  let bEnd = b.length;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }

  const rows: DiffRow[] = [];
  for (let i = 0; i < prefix; i++) {
    rows.push({ kind: "equal", oldLine: i + 1, newLine: i + 1, text: a[i] });
  }

  const n = aEnd - prefix;
  const m = bEnd - prefix;
  let simplified = false;

  if (n === 0) {
    for (let j = 0; j < m; j++) {
      rows.push({ kind: "add", oldLine: null, newLine: prefix + j + 1, text: b[prefix + j] });
    }
  } else if (m === 0) {
    for (let i = 0; i < n; i++) {
      rows.push({ kind: "remove", oldLine: prefix + i + 1, newLine: null, text: a[prefix + i] });
    }
  } else if ((n + 1) * (m + 1) <= MAX_DP_CELLS) {
    const stride = m + 1;
    const dp = new Uint32Array((n + 1) * stride);
    for (let i = n - 1; i >= 0; i--) {
      const rowOffset = i * stride;
      const nextOffset = (i + 1) * stride;
      const ai = a[prefix + i];
      for (let j = m - 1; j >= 0; j--) {
        if (ai === b[prefix + j]) {
          dp[rowOffset + j] = dp[nextOffset + j + 1] + 1;
        } else {
          const down = dp[nextOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[prefix + i] === b[prefix + j]) {
        rows.push({
          kind: "equal",
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: a[prefix + i],
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)]) {
        // Deterministic tie-breaker: prefer deletion before addition.
        rows.push({ kind: "remove", oldLine: prefix + i + 1, newLine: null, text: a[prefix + i] });
        i++;
      } else {
        rows.push({ kind: "add", oldLine: null, newLine: prefix + j + 1, text: b[prefix + j] });
        j++;
      }
    }
    while (i < n) {
      rows.push({ kind: "remove", oldLine: prefix + i + 1, newLine: null, text: a[prefix + i] });
      i++;
    }
    while (j < m) {
      rows.push({ kind: "add", oldLine: null, newLine: prefix + j + 1, text: b[prefix + j] });
      j++;
    }
  } else {
    simplified = true;
    for (let i = 0; i < n; i++) {
      rows.push({ kind: "remove", oldLine: prefix + i + 1, newLine: null, text: a[prefix + i] });
    }
    for (let j = 0; j < m; j++) {
      rows.push({ kind: "add", oldLine: null, newLine: prefix + j + 1, text: b[prefix + j] });
    }
  }

  const suffixCount = a.length - aEnd;
  for (let k = 0; k < suffixCount; k++) {
    rows.push({
      kind: "equal",
      oldLine: aEnd + k + 1,
      newLine: bEnd + k + 1,
      text: a[aEnd + k],
    });
  }

  return { rows, simplified };
}

export type DisplayChunk =
  | { type: "row"; row: DiffRow; index: number }
  | { type: "collapsed"; start: number; count: number };

/** Collapse long runs of unchanged lines (leaving 2 lines of context). */
export function collapseEqualRuns(
  rows: DiffRow[],
  expandedStarts: Set<number>,
  context = 2,
  minCollapse = 6,
): DisplayChunk[] {
  const chunks: DisplayChunk[] = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind !== "equal") {
      chunks.push({ type: "row", row: rows[i], index: i });
      i++;
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j].kind === "equal") j++;
    const runLen = j - i;
    const hideStart = i === 0 ? i : i + context;
    const hideEnd = j === rows.length ? j : j - context;
    const hiddenLen = hideEnd - hideStart;
    if (runLen >= minCollapse && hiddenLen >= minCollapse && !expandedStarts.has(hideStart)) {
      for (let k = i; k < hideStart; k++) {
        chunks.push({ type: "row", row: rows[k], index: k });
      }
      chunks.push({ type: "collapsed", start: hideStart, count: hiddenLen });
      for (let k = hideEnd; k < j; k++) {
        chunks.push({ type: "row", row: rows[k], index: k });
      }
    } else {
      for (let k = i; k < j; k++) {
        chunks.push({ type: "row", row: rows[k], index: k });
      }
    }
    i = j;
  }
  return chunks;
}
