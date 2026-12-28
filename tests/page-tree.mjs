import assert from "node:assert/strict";
import test from "node:test";
import { pageRows, canReparent } from "../frontend/presentation/page-tree.ts";

const page = (id, title, parent_id = null) => ({ id, title, parent_id, rev: 1, indexed: 1, updated: "synthetic" });
test("visible parent IDs establish hierarchy even across notebook labels", () => {
  const notes = [page("child", "Other: Child", "root"), page("root", "Workspace: Parent")];
  const rows = pageRows(notes, "", new Set());
  assert.deepEqual(rows.map(r => [r.note.id, r.root.id, r.depth, r.parentId]), [["root", "root", 0, null], ["child", "root", 1, "root"]]);
  assert.equal(rows[0].hasChildren, true);
});
test("missing parents never create a placeholder or reveal an absent title", () => {
  const rows = pageRows([page("visible", "Visible child", "not-returned-by-server")], "", new Set());
  assert.deepEqual(rows.map(r => [r.note.id, r.parentId, r.depth]), [["visible", null, 0]]);
});
test("filtering retains matching pages and their visible ancestors, not unrelated siblings", () => {
  const rows = pageRows([page("root", "Parent"), page("a", "Target", "root"), page("b", "Unrelated", "root")], "target", new Set(["root"]));
  assert.deepEqual(rows.map(r => r.note.id), ["root", "a"]);
  assert.equal(rows[0].expanded, true);
});
test("collapse follows stable IDs rather than duplicate titles", () => {
  const notes = [page("a", "Same"), page("b", "Same"), page("x", "Child A", "a"), page("y", "Child B", "b")];
  assert.deepEqual(pageRows(notes, "", new Set(["a"])).map(r => r.note.id), ["a", "b", "y"]);
});
test("cycles and self links cannot hide or duplicate a visible page", () => {
  const rows = pageRows([page("b", "B", "a"), page("a", "A", "b"), page("self", "Self", "self")], "", new Set());
  assert.deepEqual(rows.map(r => r.note.id), ["a", "b", "self"]);
  assert.equal(new Set(rows.map(r => r.note.id)).size, 3);
});
test("the maximum server list can form a deep chain without recursive stack growth", () => {
  const notes = Array.from({ length: 5000 }, (_, i) => page(String(i), `Page ${i}`, i ? String(i - 1) : null));
  const rows = pageRows(notes, "", new Set());
  assert.equal(rows.length, 5000);
  assert.equal(rows.at(-1).depth, 4999);
  assert.equal(pageRows(notes, "", new Set(["0"])).length, 1);
});

test("canReparent prevents self-parenting, cycles, and no-op moves while allowing valid moves", () => {
  const notes = [page("root", "Root"), page("child", "Child", "root"), page("grand", "Grand", "child"), page("other", "Other")];
  assert.equal(canReparent(notes, "root", "root"), false);
  assert.equal(canReparent(notes, "root", "child"), false);
  assert.equal(canReparent(notes, "root", "grand"), false);
  assert.equal(canReparent(notes, "child", "root"), false); // already parent
  assert.equal(canReparent(notes, "root", null), false); // already root
  assert.equal(canReparent(notes, "child", null), true); // move to root
  assert.equal(canReparent(notes, "child", "other"), true); // move under other
  assert.equal(canReparent(notes, "other", "grand"), true); // nest deeply
});
