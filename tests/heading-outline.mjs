import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHeadingOutline,
  clearHeadingViewState,
  computeAncestorPath,
  computeFocusSubtree,
  computeVisibleRanges,
  emptyFoldState,
  emptyHeadingViewState,
  exitFocusSubtree,
  pruneFoldState,
  refreshFocusSubtree,
  revealLineInFoldState,
  revealOffsetInFoldState,
  toggleFold,
} from "../frontend/domain/heading-outline.ts";

const sorted = (values) => [...values].sort();
const ids = (entries) => entries.map((entry) => entry.id);

test("empty and heading-free documents stay untouched", () => {
  assert.deepEqual(buildHeadingOutline(""), []);
  assert.deepEqual(computeVisibleRanges("", [], emptyFoldState()), []);

  const raw = "just text\r\nno headings  ";
  assert.deepEqual(buildHeadingOutline(raw), []);
  assert.deepEqual(computeVisibleRanges(raw, [], emptyFoldState()), [
    { startLine: 0, endLine: 2, startOffset: 0, endOffset: raw.length },
  ]);
});

test("H1–H6 nesting, skipped levels and half-open section offsets are exact", () => {
  const raw = [
    "# One",
    "intro",
    "### Skip",
    "skip body",
    "## Two",
    "two body",
    "###### Six",
    "six",
    "# Next",
    "tail",
  ].join("\n");
  const outline = buildHeadingOutline(raw);
  assert.deepEqual(
    outline.map((entry) => [entry.level, entry.text, entry.lineStart, entry.lineEnd]),
    [
      [1, "One", 0, 1],
      [3, "Skip", 2, 3],
      [2, "Two", 4, 5],
      [6, "Six", 6, 7],
      [1, "Next", 8, 9],
    ],
  );
  assert.deepEqual(
    outline.map((entry) => [entry.lineStart, entry.sectionEndLine, entry.depth]),
    [
      [0, 8, 0],
      [2, 4, 1],
      [4, 8, 1],
      [6, 8, 2],
      [8, 10, 0],
    ],
  );
  assert.equal(outline[0].parentId, null);
  assert.equal(outline[1].parentId, outline[0].id);
  assert.equal(outline[2].parentId, outline[0].id);
  assert.equal(outline[3].parentId, outline[2].id);
  assert.equal(outline[4].parentId, null);
  for (const entry of outline) {
    assert.equal(
      raw.slice(entry.startOffset, entry.endOffset),
      raw.split("\n")[entry.lineStart],
    );
  }
  assert.equal(
    raw.slice(outline[0].startOffset, outline[0].sectionEndOffset),
    "# One\nintro\n### Skip\nskip body\n## Two\ntwo body\n###### Six\nsix\n",
  );
  assert.equal(
    raw.slice(outline[2].startOffset, outline[2].sectionEndOffset),
    "## Two\ntwo body\n###### Six\nsix\n",
  );
  assert.equal(outline[4].sectionEndOffset, raw.length);

  const allLevels = buildHeadingOutline("# A\n## B\n### C\n#### D\n##### E\n###### F\n");
  assert.deepEqual(
    allLevels.map((entry) => [entry.level, entry.text, entry.depth]),
    [
      [1, "A", 0],
      [2, "B", 1],
      [3, "C", 2],
      [4, "D", 3],
      [5, "E", 4],
      [6, "F", 5],
    ],
  );
});

test("fenced code pseudo-headings are ignored for backtick and tilde fences", () => {
  const raw = [
    "# Visible",
    "```md",
    "# fake",
    "```",
    "~~~~",
    "# fake tilde",
    "~~~",
    "# still fake",
    "~~~~~",
    "````",
    "```",
    "# still code",
    "````",
    "# After",
    "    # indented is not a heading",
    "##NoSpace",
  ].join("\n");
  const outline = buildHeadingOutline(raw);
  assert.deepEqual(
    outline.map((entry) => [entry.level, entry.text, entry.lineStart]),
    [
      [1, "Visible", 0],
      [1, "After", 13],
    ],
  );
  assert.equal(outline[0].sectionEndLine, 13);
  assert.equal(outline[0].sectionEndOffset, raw.indexOf("# After"));
});

test("Unicode line separators remain inside scanned lines for headings and fences", () => {
  const headings = buildHeadingOutline("# a\u2028b\n# c\u2029d\n");
  assert.deepEqual(
    headings.map((entry) => entry.text),
    ["a\u2028b", "c\u2029d"],
  );
  assert.deepEqual(
    headings.map((entry) => [entry.level, entry.lineStart, entry.lineEnd]),
    [
      [1, 0, 1],
      [1, 1, 2],
    ],
  );

  for (const separator of ["\u2028", "\u2029"]) {
    const raw = `~~~a${separator}b\n# code\n~~~\n# after\n`;
    const outline = buildHeadingOutline(raw);
    assert.deepEqual(
      outline.map((entry) => [entry.level, entry.text, entry.lineStart]),
      [[1, "after", 3]],
    );
  }
});

test("duplicate headings get distinct deterministic keys that never collide", () => {
  const raw = "# Same\na\n# Same\nb\n## Same\nc\n";
  const first = buildHeadingOutline(raw);
  const second = buildHeadingOutline(raw);
  assert.equal(first.length, 3);
  assert.equal(new Set(first.map((entry) => entry.id)).size, 3);
  assert.deepEqual(ids(first), ids(second));
  assert.deepEqual(
    first.map((entry) => entry.parentId),
    [null, null, first[1].id],
  );

  const folded = toggleFold(emptyFoldState(), first[1].id);
  const visible = computeVisibleRanges(raw, first, folded);
  assert.deepEqual(
    visible.map((range) => [range.startLine, range.endLine]),
    [[0, 3]],
  );
});

test("BOM, CRLF, LF, NFD and Korean headings preserve exact offsets and text", () => {
  const raw = "\uFEFF# 한국어 제목\r\n\r\n## Cafe\u0301\r\n본문\r\n";
  const outline = buildHeadingOutline(raw);
  assert.equal(outline.length, 2);
  assert.equal(outline[0].startOffset, 1);
  assert.equal(raw.slice(outline[0].startOffset, outline[0].endOffset), "# 한국어 제목");
  assert.equal(outline[0].text, "한국어 제목");
  assert.equal(outline[1].text, "Cafe\u0301");
  assert.notEqual(outline[1].text, "Café");
  assert.equal(outline[1].text.normalize("NFC"), "Café");
  assert.equal(outline[0].sectionEndOffset, raw.length);
  assert.equal(outline[1].sectionEndOffset, raw.length);
  assert.equal(outline[0].sectionEndLine, 4);
  assert.equal(outline[1].sectionEndLine, 4);
  assert.equal(
    raw.slice(outline[1].startOffset, outline[1].endOffset),
    "## Cafe\u0301",
  );

  const lf = "## 제목\n\n본문\n";
  const lfOutline = buildHeadingOutline(lf);
  assert.equal(lfOutline.length, 1);
  assert.equal(lf.slice(lfOutline[0].startOffset, lfOutline[0].endOffset), "## 제목");
  assert.equal(lfOutline[0].sectionEndLine, 3);
  assert.equal(lfOutline[0].sectionEndOffset, lf.length);

  const forms = buildHeadingOutline("# Cafe\u0301\n# Café\n");
  assert.equal(forms[0].text, "Cafe\u0301");
  assert.equal(forms[1].text, "Café");
  assert.notEqual(forms[0].id, forms[1].id);
});

test("nested fold/unfold hides content but keeps heading lines and nested keys", () => {
  const raw = [
    "# Root",
    "root body",
    "## Alpha",
    "alpha body",
    "### Deep",
    "deep body",
    "## Beta",
    "beta body",
  ].join("\n");
  const outline = buildHeadingOutline(raw);
  const [root, alpha, deep, beta] = outline;
  const base = emptyFoldState();
  const alphaFolded = toggleFold(base, alpha.id);
  assert.equal(base.size, 0, "toggleFold must not mutate the input set");
  assert.deepEqual(sorted(alphaFolded), [alpha.id]);

  const visibleAlpha = computeVisibleRanges(raw, outline, alphaFolded);
  assert.deepEqual(
    visibleAlpha.map((range) => [range.startLine, range.endLine]),
    [
      [0, 3],
      [6, 8],
    ],
  );
  assert.equal(visibleAlpha[0].startOffset, 0);
  assert.equal(visibleAlpha[0].endOffset, raw.indexOf("alpha body"));
  assert.equal(visibleAlpha[1].startOffset, raw.indexOf("## Beta"));
  assert.equal(visibleAlpha[1].endOffset, raw.length);

  const nested = toggleFold(alphaFolded, deep.id);
  const rootNested = toggleFold(nested, root.id);
  assert.deepEqual(sorted(rootNested), sorted([root.id, alpha.id, deep.id]));
  assert.deepEqual(
    computeVisibleRanges(raw, outline, rootNested).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [[0, 1]],
  );

  const rootExpanded = toggleFold(rootNested, root.id);
  assert.deepEqual(sorted(rootExpanded), sorted([alpha.id, deep.id]));
  assert.deepEqual(
    computeVisibleRanges(raw, outline, rootExpanded).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [
      [0, 3],
      [6, 8],
    ],
  );

  const alphaExpanded = toggleFold(rootExpanded, alpha.id);
  assert.deepEqual(sorted(alphaExpanded), [deep.id]);
  assert.deepEqual(
    computeVisibleRanges(raw, outline, alphaExpanded).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [
      [0, 5],
      [6, 8],
    ],
  );
  assert.equal(computeVisibleRanges(raw, outline, alphaExpanded)[0].endOffset, raw.indexOf("deep body"));
  assert.equal(beta.parentId, root.id);
  assert.equal(alpha.depth, 1);
});

test("offset reveal keeps visible CRLF characters folded and unfolds exact hidden content", () => {
  const raw = "# A\r\nx";
  const outline = buildHeadingOutline(raw);
  const folded = new Set([outline[0].id]);
  assert.deepEqual(computeVisibleRanges(raw, outline, folded), [
    { startLine: 0, endLine: 1, startOffset: 0, endOffset: 5 },
  ]);
  for (const entries of [outline, outline.map((entry) => ({ ...entry }))]) {
    const keys = new Set([entries[0].id]);
    assert.equal(revealOffsetInFoldState(keys, entries, 3), keys);
    assert.equal(revealOffsetInFoldState(keys, entries, 4), keys);
    const revealed = revealOffsetInFoldState(keys, entries, 5);
    assert.equal(revealed.has(entries[0].id), false);
  }
  const revealed = revealOffsetInFoldState(folded, outline, 5);
  assert.deepEqual(computeVisibleRanges(raw, outline, revealed), [
    { startLine: 0, endLine: 2, startOffset: 0, endOffset: raw.length },
  ]);
});

test("subtree focus limits visible ranges, returns breadcrumbs and restores snapshots", () => {
  const raw = [
    "# Root",
    "root body",
    "## Alpha",
    "alpha body",
    "### Deep",
    "deep body",
    "## Beta",
    "beta body",
  ].join("\n");
  const outline = buildHeadingOutline(raw);
  const [root, alpha, deep] = outline;
  const snapshot = { caretOffset: 42, scrollTop: 180 };
  const focusAlpha = computeFocusSubtree(outline, alpha.id, snapshot);
  snapshot.caretOffset = 999;
  snapshot.scrollTop = 999;
  assert.ok(focusAlpha);
  assert.equal(focusAlpha.headingId, alpha.id);
  assert.deepEqual(focusAlpha.range, {
    startLine: 2,
    endLine: 6,
    startOffset: alpha.startOffset,
    endOffset: alpha.sectionEndOffset,
  });
  assert.deepEqual(ids(focusAlpha.ancestorPath), [root.id]);
  assert.deepEqual(ids(focusAlpha.breadcrumb), [root.id, alpha.id]);
  assert.deepEqual(focusAlpha.snapshot, { caretOffset: 42, scrollTop: 180 });

  const visibleFocus = computeVisibleRanges(raw, outline, emptyFoldState(), focusAlpha);
  assert.deepEqual(visibleFocus, [
    {
      startLine: 2,
      endLine: 6,
      startOffset: alpha.startOffset,
      endOffset: alpha.sectionEndOffset,
    },
  ]);

  const focusAlphaFolded = computeVisibleRanges(
    raw,
    outline,
    toggleFold(emptyFoldState(), alpha.id),
    focusAlpha,
  );
  assert.deepEqual(focusAlphaFolded, [
    {
      startLine: 2,
      endLine: 3,
      startOffset: alpha.startOffset,
      endOffset: raw.indexOf("alpha body"),
    },
  ]);

  const focusDeep = computeFocusSubtree(outline, deep.id);
  assert.deepEqual(ids(focusDeep.ancestorPath), [root.id, alpha.id]);
  assert.deepEqual(ids(focusDeep.breadcrumb), [root.id, alpha.id, deep.id]);

  const ancestorHidden = computeVisibleRanges(
    raw,
    outline,
    toggleFold(emptyFoldState(), root.id),
    focusAlpha,
  );
  assert.deepEqual(
    ancestorHidden.map((range) => [range.startLine, range.endLine]),
    [[2, 6]],
    "focus ignores folds anchored above the focused subtree",
  );

  const exited = exitFocusSubtree(focusAlpha);
  assert.deepEqual(exited, {
    focus: null,
    snapshot: { caretOffset: 42, scrollTop: 180 },
  });
  assert.equal(exitFocusSubtree(null), null);
  assert.equal(computeFocusSubtree(outline, "missing-key"), null);
});

test("focus bounds follow current outline and refresh clears missing or ambiguous focus", () => {
  const initial = "# A\nlong body\n# B\ny\n";
  const initialOutline = buildHeadingOutline(initial);
  const snapshot = { caretOffset: 12, scrollTop: 90 };
  const focused = computeFocusSubtree(initialOutline, initialOutline[0].id, snapshot);
  assert.ok(focused);

  const shrunk = "# A\nx\n# B\ny\n";
  const shrunkOutline = buildHeadingOutline(shrunk);
  assert.deepEqual(
    computeVisibleRanges(shrunk, shrunkOutline, emptyFoldState(), focused).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [[0, 2]],
  );
  const refreshedShrink = refreshFocusSubtree(focused, shrunkOutline, initialOutline);
  assert.ok(refreshedShrink);
  assert.equal(refreshedShrink.range.endLine, 2);
  assert.deepEqual(refreshedShrink.snapshot, snapshot);

  const grown = "# A\nx\nmore\n# B\ny\n";
  const grownOutline = buildHeadingOutline(grown);
  assert.deepEqual(
    computeVisibleRanges(grown, grownOutline, emptyFoldState(), focused).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [[0, 3]],
  );
  const refreshedGrowth = refreshFocusSubtree(focused, grownOutline, initialOutline);
  assert.ok(refreshedGrowth);
  assert.equal(refreshedGrowth.range.endLine, 3);
  assert.deepEqual(refreshedGrowth.snapshot, snapshot);

  const deleted = "# B\ny\n";
  const deletedOutline = buildHeadingOutline(deleted);
  assert.equal(refreshFocusSubtree(focused, deletedOutline, initialOutline), null);
  assert.deepEqual(
    computeVisibleRanges(deleted, deletedOutline, emptyFoldState(), focused).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [[0, 2]],
  );

  const duplicated = "# A\none\n# A\ntwo\n";
  const duplicatedOutline = buildHeadingOutline(duplicated);
  const duplicateFocus = computeFocusSubtree(duplicatedOutline, duplicatedOutline[0].id, snapshot);
  const survivor = "# A\ntwo\n";
  const survivorOutline = buildHeadingOutline(survivor);
  assert.equal(refreshFocusSubtree(duplicateFocus, survivorOutline, duplicatedOutline), null);
});

test("search jump reveal unfolds only folded sections enclosing a line or offset", () => {
  const raw = [
    "# A",
    "a",
    "## B",
    "b",
    "### C",
    "c body",
    "## D",
    "d",
    "# E",
    "e",
  ].join("\n");
  const outline = buildHeadingOutline(raw);
  const [a, b, c, , e] = outline;
  assert.deepEqual(ids(computeAncestorPath(outline, c.id)), [a.id, b.id]);
  assert.deepEqual(ids(computeAncestorPath(outline, a.id)), []);
  assert.deepEqual(computeAncestorPath(outline, "missing-key"), []);

  const folded = new Set([a.id, b.id, e.id]);
  const revealedLine = revealLineInFoldState(folded, outline, 5);
  assert.deepEqual(sorted(revealedLine), [e.id]);
  assert.equal(revealLineInFoldState(folded, outline, 0), folded);
  assert.equal(revealLineInFoldState(folded, outline, -1), folded);

  const allFolded = new Set([a.id, b.id, c.id, e.id]);
  const headingTarget = revealLineInFoldState(allFolded, outline, 4);
  assert.deepEqual(sorted(headingTarget), sorted([c.id, e.id]));
  const bodyTarget = revealLineInFoldState(allFolded, outline, 5);
  assert.deepEqual(sorted(bodyTarget), [e.id]);

  const offsetAtHeading = revealOffsetInFoldState(allFolded, outline, c.startOffset);
  assert.deepEqual(sorted(offsetAtHeading), sorted([c.id, e.id]));
  const offsetAtBody = revealOffsetInFoldState(allFolded, outline, raw.indexOf("c body"));
  assert.deepEqual(sorted(offsetAtBody), [e.id]);
  const offsetAtBHeading = revealOffsetInFoldState(allFolded, outline, b.startOffset);
  assert.deepEqual(sorted(offsetAtBHeading), sorted([b.id, c.id, e.id]));
  assert.equal(revealOffsetInFoldState(allFolded, outline, 0), allFolded);
  assert.equal(revealOffsetInFoldState(allFolded, outline, raw.length + 1), allFolded);

  const visible = computeVisibleRanges(raw, outline, revealedLine);
  assert.ok(visible.some((range) => range.startLine <= 5 && range.endLine > 5));
});

test("remote edits prune obsolete keys and never hide unrelated content", () => {
  const initial = "# Title\nintro\n## Child\nchild body\n";
  const outline = buildHeadingOutline(initial);
  const [title, child] = outline;
  const folded = new Set([child.id]);

  const editedInside = "# Title\nintro\n## Child\nchild body edited\nmore\n";
  const editedOutline = buildHeadingOutline(editedInside);
  const kept = pruneFoldState(folded, editedOutline, outline);
  assert.deepEqual(sorted(kept), [editedOutline[1].id]);
  assert.deepEqual(
    computeVisibleRanges(editedInside, editedOutline, kept).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [[0, 3]],
  );
  assert.equal(
    computeVisibleRanges(editedInside, editedOutline, kept)[0].endOffset,
    editedInside.indexOf("child body"),
  );

  const deleted = "# Title\nintro\nchild body\n## Other\nother body\n";
  const deletedOutline = buildHeadingOutline(deleted);
  const prunedDeleted = pruneFoldState(folded, deletedOutline, outline);
  assert.equal(prunedDeleted.size, 0);
  assert.deepEqual(computeVisibleRanges(deleted, deletedOutline, prunedDeleted), [
    { startLine: 0, endLine: 5, startOffset: 0, endOffset: deleted.length },
  ]);

  const renamed = "# Title\nintro\n## Renamed\nchild body\n";
  const renamedOutline = buildHeadingOutline(renamed);
  const prunedRenamed = pruneFoldState(folded, renamedOutline, outline);
  assert.equal(prunedRenamed.size, 0);
  assert.deepEqual(
    computeVisibleRanges(renamed, renamedOutline, prunedRenamed).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [[0, 4]],
  );
  const liveSet = new Set([title.id]);
  assert.equal(pruneFoldState(liveSet, outline, outline), liveSet);
  assert.equal(
    pruneFoldState(liveSet, outline).size,
    0,
    "without previous context folds clear conservatively",
  );
});

test("combined duplicate change and body edit drops both fold and focus", () => {
  const snapshot = { caretOffset: 4, scrollTop: 20 };

  const deletedOld = "# A\none\n# A\ntwo\n# B\ny\n";
  const deletedOldOutline = buildHeadingOutline(deletedOld);
  const deletedFold = toggleFold(emptyFoldState(), deletedOldOutline[0].id);
  const deletedFocus = computeFocusSubtree(
    deletedOldOutline,
    deletedOldOutline[0].id,
    snapshot,
  );
  const deletedNew = "# A\ntwo!\n# B\ny\n";
  const deletedNewOutline = buildHeadingOutline(deletedNew);
  const deletedPruned = pruneFoldState(deletedFold, deletedNewOutline, deletedOldOutline);
  assert.equal(deletedPruned.size, 0);
  assert.deepEqual(
    computeVisibleRanges(deletedNew, deletedNewOutline, deletedPruned).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [[0, 4]],
  );
  assert.equal(refreshFocusSubtree(deletedFocus, deletedNewOutline, deletedOldOutline), null);

  const insertedOld = "# A\ntwo\n# B\ny\n";
  const insertedOldOutline = buildHeadingOutline(insertedOld);
  const insertedFold = toggleFold(emptyFoldState(), insertedOldOutline[0].id);
  const insertedFocus = computeFocusSubtree(
    insertedOldOutline,
    insertedOldOutline[0].id,
    snapshot,
  );
  const insertedNew = "# A\none\n# A\ntwo!\n# B\ny\n";
  const insertedNewOutline = buildHeadingOutline(insertedNew);
  const insertedPruned = pruneFoldState(insertedFold, insertedNewOutline, insertedOldOutline);
  assert.equal(insertedPruned.size, 0);
  assert.deepEqual(
    computeVisibleRanges(insertedNew, insertedNewOutline, insertedPruned).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [[0, 6]],
  );
  assert.equal(refreshFocusSubtree(insertedFocus, insertedNewOutline, insertedOldOutline), null);

  const uniqueEditOld = "# A\ntwo\n";
  const uniqueEditOldOutline = buildHeadingOutline(uniqueEditOld);
  const uniqueEditFold = toggleFold(emptyFoldState(), uniqueEditOldOutline[0].id);
  const uniqueEditFocus = computeFocusSubtree(
    uniqueEditOldOutline,
    uniqueEditOldOutline[0].id,
    snapshot,
  );
  const uniqueEditNew = "# A\ntwo!\n";
  const uniqueEditNewOutline = buildHeadingOutline(uniqueEditNew);
  assert.deepEqual(
    sorted(pruneFoldState(uniqueEditFold, uniqueEditNewOutline, uniqueEditOldOutline)),
    [uniqueEditNewOutline[0].id],
  );
  const refreshedUnique = refreshFocusSubtree(
    uniqueEditFocus,
    uniqueEditNewOutline,
    uniqueEditOldOutline,
  );
  assert.ok(refreshedUnique);
  assert.equal(refreshedUnique.headingId, uniqueEditNewOutline[0].id);
  assert.deepEqual(refreshedUnique.snapshot, snapshot);
});

test("duplicate section deletion and insertion never transfer a stale fold", () => {
  const duplicated = "# A\none\n# A\ntwo\n";
  const duplicatedOutline = buildHeadingOutline(duplicated);
  const firstFolded = toggleFold(emptyFoldState(), duplicatedOutline[0].id);

  const deletedFirst = "# A\ntwo\n";
  const deletedFirstOutline = buildHeadingOutline(deletedFirst);
  assert.equal(
    pruneFoldState(firstFolded, deletedFirstOutline, duplicatedOutline).size,
    0,
    "deleting the first duplicate must not transfer its fold to the survivor",
  );
  assert.deepEqual(
    computeVisibleRanges(
      deletedFirst,
      deletedFirstOutline,
      pruneFoldState(firstFolded, deletedFirstOutline, duplicatedOutline),
    ).map((range) => [range.startLine, range.endLine]),
    [[0, 2]],
  );

  const deletedSecond = "# A\none\n";
  const deletedSecondOutline = buildHeadingOutline(deletedSecond);
  assert.deepEqual(
    sorted(pruneFoldState(firstFolded, deletedSecondOutline, duplicatedOutline)),
    [deletedSecondOutline[0].id],
    "deleting a later duplicate keeps the unchanged first fold",
  );

  const unique = "# A\ntwo\n";
  const uniqueOutline = buildHeadingOutline(unique);
  const uniqueFolded = toggleFold(emptyFoldState(), uniqueOutline[0].id);
  const insertedBefore = "# A\none\n# A\ntwo\n";
  const insertedBeforeOutline = buildHeadingOutline(insertedBefore);
  assert.equal(
    pruneFoldState(uniqueFolded, insertedBeforeOutline, uniqueOutline).size,
    0,
    "inserting a duplicate before the folded heading drops the stale key",
  );
  assert.equal(pruneFoldState(uniqueFolded, insertedBeforeOutline, uniqueOutline).has(uniqueOutline[0].id), false);

  const insertedAfter = "# A\ntwo\n# A\nthree\n";
  const insertedAfterOutline = buildHeadingOutline(insertedAfter);
  const insertedAfterFolded = pruneFoldState(uniqueFolded, insertedAfterOutline, uniqueOutline);
  assert.deepEqual(sorted(insertedAfterFolded), [insertedAfterOutline[0].id]);
  assert.deepEqual(
    computeVisibleRanges(insertedAfter, insertedAfterOutline, insertedAfterFolded).map((range) => [
      range.startLine,
      range.endLine,
    ]),
    [
      [0, 1],
      [2, 4],
    ],
  );

  const identical = "# A\nsame\n# A\nsame\n";
  const identicalOutline = buildHeadingOutline(identical);
  const identicalFolded = toggleFold(emptyFoldState(), identicalOutline[0].id);
  const identicalSurvivor = buildHeadingOutline("# A\nsame\n");
  assert.equal(
    pruneFoldState(identicalFolded, identicalSurvivor, identicalOutline).size,
    0,
    "ambiguous identical duplicates drop rather than transfer",
  );
});

test("clearing focus and fold state on access or context loss returns defaults", () => {
  const raw = "# A\nbody\n## B\nmore\n";
  const outline = buildHeadingOutline(raw);
  const focused = computeFocusSubtree(outline, outline[0].id, { caretOffset: 7, scrollTop: 30 });
  assert.ok(focused);
  assert.equal(toggleFold(emptyFoldState(), outline[1].id).size, 1);
  assert.deepEqual(emptyHeadingViewState(), { folded: new Set(), focus: null });
  const cleared = clearHeadingViewState();
  assert.deepEqual(cleared, { folded: new Set(), focus: null });
  assert.equal(cleared.folded.size, 0);
  assert.equal(cleared.focus, null);
});
