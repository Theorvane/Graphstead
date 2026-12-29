import assert from "node:assert/strict";
import test from "node:test";
import {
  reorderRows,
  editingRows,
  movementRows,
  emptyAnchor,
  insertionText,
  buildSegments,
  shiftSegmentsAfterEdit,
} from "../frontend/presentation/block-session.ts";
import { isComposing } from "../frontend/presentation/events.ts";
import * as MD from "../frontend/domain/markdown.ts";
import { replaceSlice } from "../frontend/domain/document.ts";

test("empty active editor remains anchored through deletion and first input", () => {
  const active = { start: 8, end: 8, sourceOnly: false };
  const rows = editingRows([{ type: "h1", start: 0, end: 6, line: 0 }], active);
  assert.equal(rows[1].start, 8);
  assert.equal(editingRows([], { ...active, start: 0, end: 0 })[0].start, 0);
});

test("source neighbors survive expansion, deletion and Unicode/CRLF edits", () => {
  const prefix = "\ufeff---\r\nlabel: synthetic\r\n---\r\n\r\n";
  const original = "Existing paragraph.";
  const suffix = "\r\n\r\n[[Synthetic target|별]]\r\n";
  const raw = prefix + original + suffix;
  const start = prefix.length;
  const next = MD.applyLf(original, "# 제목\n\n- [ ] 확인");
  const result = replaceSlice(raw, start, start + original.length, next);
  assert.equal(result.slice(0, start), prefix);
  assert.equal(result.slice(start + next.length), suffix);
  assert.deepEqual(
    editingRows(MD.parse(result), { start, end: start + next.length, sourceOnly: false })
      .filter((block) => block.start >= start && block.start < start + next.length)
      .map((block) => block.start),
    [start],
  );
});

test("composition and Korean 229 commit keys bypass block shortcuts", () => {
  assert.equal(isComposing({ isComposing: true, keyCode: 13 }), true);
  assert.equal(isComposing({ nativeEvent: { isComposing: false, keyCode: 229 } }), true);
  assert.equal(isComposing({ isComposing: false, keyCode: 13 }), false);
});

test("blank BOM/whitespace source stays outside the new editing range", () => {
  const raw = "\ufeff  \r\n\r\n";
  const start = emptyAnchor(raw);
  const next = replaceSlice(raw, start, start, "Hello");
  assert.equal(next, "\ufeffHello  \r\n\r\n");
  assert.equal(editingRows(MD.parse(next), {start, end: start + 5, sourceOnly: false}).length, 1);
});

test("a multi-block active slice has one editor and preserves its neighbors", () => {
  const blocks = [0, 8, 15, 24].map((start) => ({ type: "p", start, end: start + 5, line: 0 }));
  assert.deepEqual(
    editingRows(blocks, { start: 8, end: 22, sourceOnly: false }).map((row) => row.start),
    [0, 8, 24],
  );
  assert.equal(editingRows(blocks, { start: 8, end: 22, sourceOnly: false })[1].end, 22);
});

test("pending insertions preserve bytes until input and remove their separator when cleared", () => {
  for (const raw of ["Existing", "Existing\r\n", "Existing\n\n"]) {
    const start = raw.length;
    const separator = MD.eol(raw).repeat(2);
    assert.equal(replaceSlice(raw, start, start, insertionText("", separator)), raw);
    const inserted = replaceSlice(raw, start, start, insertionText("Added 한국어", separator));
    assert.equal(inserted, raw + separator + "Added 한국어");
    assert.equal(replaceSlice(inserted, start, inserted.length, insertionText("", separator)), raw);
  }
});

test("pending insertion movement leaves its generated separator at the seam", () => {
  for (const ending of ["", "\n", "\n\n", "\r\n", "\r\n\r\n"]) {
    const original = "Existing." + ending;
    const eol = MD.eol(original);
    const separator = original.endsWith(eol.repeat(2)) ? "" : original.endsWith(eol) ? eol : eol.repeat(2);
    const raw = original + separator + "Alpha\n\nBeta";
    const active = { start: original.length, end: raw.length, separator, sourceOnly: false };
    const [first, last] = movementRows(MD.parse(raw), active);
    assert.equal(raw.slice(last.start, last.end), "Alpha\n\nBeta");
    assert.equal(raw.slice(first.end, last.start), ending + separator);
    assert.equal(editingRows(MD.parse(raw), active)[1].start, original.length);
    assert.equal(raw.slice(0, active.start), original);
  }
});

test("pending trailing canvas retains its separator across repeated edits and clears exactly", () => {
  const isSupported = (block, source) => !source.includes("[[");
  for (const [source, eol] of [
    ["[[x]]", "\n"],
    ["[[x]]\r\n", "\r\n"],
    ["[[x]]\r\n\r\n", "\r\n"],
  ]) {
    let raw = source;
    let segments = buildSegments(raw, MD.parse(raw), isSupported, eol);
    assert.equal(segments.length, 2);
    assert.equal(segments[1].kind, "rich");
    assert.equal(segments[1].pending, true);
    const separator = segments[1].separator;
    function edit(text) {
      const seg = segments[1];
      const replacement = seg.pending ? insertionText(text, seg.separator) : text;
      raw = replaceSlice(raw, seg.start, seg.end, replacement);
      segments = shiftSegmentsAfterEdit(segments, 1, replacement.length);
      return raw;
    }
    assert.equal(edit("a"), source + (separator ?? "") + "a");
    assert.equal(edit("ab"), source + (separator ?? "") + "ab");
    assert.equal(edit("한글 입력"), source + (separator ?? "") + "한글 입력");
    assert.equal(edit(""), source);
    assert.equal(segments[1].start, source.length);
    assert.equal(segments[1].end, source.length);
    assert.equal(edit(""), source);
  }
});

test("mixed-source roundtrip keeps frontmatter, CRLF, BOM and wiki slices exact", () => {
  const isSupported = (block, source) =>
    !["raw", "meta"].includes(block.type) && !source.slice(block.start, block.end).includes("[[");
  const raw =
    "\ufeff---\r\nkind: synthetic\r\n---\r\n\r\n# Title\r\n\r\nBody\r\n\r\n[[Synthetic target|별]]\r\n";
  const segments = buildSegments(raw, MD.parse(raw), isSupported, MD.eol(raw));
  assert.deepEqual(
    segments.map((s) => s.kind),
    ["raw", "rich", "raw", "rich"],
  );
  let current = raw;
  for (const replacement of ["# Title\r\n\r\nLonger body", "# Title\r\n\r\nBody"]) {
    const seg = segments[1];
    current = replaceSlice(current, seg.start, seg.end, replacement);
    const next = shiftSegmentsAfterEdit(segments, 1, replacement.length);
    assert.equal(current.slice(next[0].start, next[0].end), "---\r\nkind: synthetic\r\n---");
    assert.equal(current.slice(next[1].start, next[1].end), replacement);
    assert.equal(current.slice(next[2].start, next[2].end), "[[Synthetic target|별]]");
    assert.equal(next[3].start, current.length);
    segments.splice(0, segments.length, ...next);
  }
  assert.equal(current, raw);
  // Clearing the pending trailing canvas restores the original mixed-source bytes.
  const trailing = segments[3];
  assert.equal(trailing.pending, true);
  assert.equal(trailing.separator, "\r\n");
  const replacement = insertionText("Tail", trailing.separator);
  const added = replaceSlice(current, trailing.start, trailing.end, replacement);
  const shifted = shiftSegmentsAfterEdit(segments, 3, replacement.length);
  assert.equal(added, raw + replacement);
  assert.equal(shifted[3].start, raw.length);
  assert.equal(shifted[3].pending, true);
  const cleared = replaceSlice(added, shifted[3].start, shifted[3].end, insertionText("", shifted[3].separator));
  assert.equal(cleared, raw);
});

test("buildSegments merges contiguous rich blocks and isolates unsupported raw slices", () => {
  const isSupported = (b, source) =>
    !["raw", "meta"].includes(b.type) && !source.slice(b.start, b.end).includes("[[");

  // 1. Empty document yields one pending rich canvas after BOM
  const bomBlank = "\ufeff   ";
  const emptySegs = buildSegments(bomBlank, MD.parse(bomBlank), isSupported, "\n");
  assert.equal(emptySegs.length, 1);
  assert.equal(emptySegs[0].kind, "rich");
  assert.equal(emptySegs[0].start, 1);
  assert.equal(emptySegs[0].end, 1);
  assert.equal(emptySegs[0].pending, true);

  // 2. Normal Markdown with multiple blocks merges into a single continuous rich canvas
  const normal = "# Heading\n\nFirst paragraph.\n\n- item 1\n- item 2\n\n> quote";
  const normalSegs = buildSegments(normal, MD.parse(normal), isSupported, "\n");
  assert.equal(normalSegs.length, 1);
  assert.equal(normalSegs[0].kind, "rich");
  assert.equal(normal.slice(normalSegs[0].start, normalSegs[0].end), normal);

  // 3. Frontmatter + rich body + wikilink block preserves untouched raw slices and appends trailing canvas
  const mixed = "\ufeff---\r\ntitle: demo\r\n---\r\n\r\n# Hello\r\n\r\nBody text\r\n\r\nSee [[Other Note]]";
  const mixedSegs = buildSegments(mixed, MD.parse(mixed), isSupported, MD.eol(mixed));
  assert.deepEqual(
    mixedSegs.map((s) => s.kind),
    ["raw", "rich", "raw", "rich"],
  );
  assert.equal(mixed.slice(mixedSegs[0].start, mixedSegs[0].end), "---\r\ntitle: demo\r\n---");
  assert.equal(mixed.slice(mixedSegs[1].start, mixedSegs[1].end), "# Hello\r\n\r\nBody text");
  assert.equal(mixed.slice(mixedSegs[2].start, mixedSegs[2].end), "See [[Other Note]]");
  assert.equal(mixedSegs[3].pending, true);
  assert.equal(mixedSegs[3].separator, "\r\n\r\n");

  // 4. Editing the middle rich segment shifts later raw/trailing offsets accurately
  const replacement = "# Hello\r\n\r\nLonger body text here";
  const updated = replaceSlice(mixed, mixedSegs[1].start, mixedSegs[1].end, replacement);
  const shifted = shiftSegmentsAfterEdit(mixedSegs, 1, replacement.length);
  assert.equal(updated.slice(shifted[0].start, shifted[0].end), "---\r\ntitle: demo\r\n---");
  assert.equal(updated.slice(shifted[1].start, shifted[1].end), replacement);
  assert.equal(updated.slice(shifted[2].start, shifted[2].end), "See [[Other Note]]");
  assert.equal(shifted[3].start, updated.length);
});

test("nonadjacent drag reorders whole rows, keeping BOM, Unicode and source seams", () => {
  const raw = "\ufeffAlpha Cafe\u0301\r\n\r\nBeta\r\n\r\n[[Gamma|별]]\r\n";
  const rows = MD.parse(raw);
  const next = reorderRows(raw, rows, 0, 2);
  assert.equal(next, "\ufeffBeta\r\n\r\n[[Gamma|별]]\r\n\r\nAlpha Cafe\u0301\r\n");
  assert.equal(reorderRows(next, MD.parse(next), 2, 0), raw);
});

test("drag uses the active multi-block session and excludes its pending separator", () => {
  const before = "Before.\r\n\r\nMiddle.";
  const separator = "\r\n\r\n";
  const raw = before + separator + "Alpha\r\n\r\nBeta";
  const active = { start: before.length, end: raw.length, separator, sourceOnly: false };
  const rows = movementRows(MD.parse(raw), active);
  assert.equal(reorderRows(raw, rows, 2, 0), "Alpha\r\n\r\nBeta\r\n\r\nBefore.\r\n\r\nMiddle.");
  assert.equal(reorderRows(raw, rows, 2, 1), "Before.\r\n\r\nAlpha\r\n\r\nBeta\r\n\r\nMiddle.");
});

test("drag refuses empty anchors, invalid targets and overlapping ranges", () => {
  const raw = "Alpha\n\nBeta";
  const rows = MD.parse(raw);
  assert.equal(reorderRows(raw, rows, -1, 1), raw);
  assert.equal(reorderRows(raw, rows, 0, 8), raw);
  assert.equal(reorderRows(raw, [...rows, { type: "p", start: raw.length, end: raw.length, line: 0 }], 0, 2), raw);
  assert.equal(reorderRows(raw, [{ ...rows[0], end: raw.length }, rows[1]], 0, 1), raw);
  assert.equal(reorderRows(raw, [...rows, { type: "p", start: raw.length, end: raw.length, line: 0 }], 0, 1), "Beta\n\nAlpha");
});
