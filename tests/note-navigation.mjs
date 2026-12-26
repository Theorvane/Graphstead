import assert from "node:assert/strict";
import test from "node:test";
import { citationLink, accessFailure, linkAction, unresolvedTitle } from "../frontend/presentation/note-navigation.ts";
const id = "00000000-0000-4000-8000-000000000010";
test("citations target stable ID and exact anchor, with escaped bounded labels", () => {
  assert.equal(citationLink({ id, anchor: "section-1", title: "Shared title" }), `[[id:${id}#section-1|Shared title]]`);
  const link = citationLink({ id, anchor: "별", title: "A]]\\B\nC" });
  assert.equal(link, `[[id:${id}#별|A\\]\\]\\\\B C]]`);
  assert.ok(citationLink({ id, anchor: "a", title: "별".repeat(300) }).slice(2, -2).length <= 252);
  assert.throws(() => citationLink({ id, anchor: "a".repeat(300), title: "x" }));
});
test("preview links navigate by stable ID, offer missing titles and ignore other links", () => {
  const base = "https://wiki.example.invalid/?note=current";
  assert.deepEqual(linkAction(`/?note=${id}&anchor=part`, base), { kind: "note", id, anchor: "part" });
  assert.deepEqual(linkAction("/?title=New%20note", base), { kind: "title", title: "New note", anchor: null });
  assert.deepEqual(linkAction("#", base), { kind: "unavailable" });
  assert.equal(linkAction(`https://other.example.invalid/?note=${id}`, base), null);
  assert.equal(linkAction("mailto:nobody@example.invalid", base), null);
  assert.equal(linkAction("/static/help", base), null);
});
test("unresolved titles create a note unless ambiguous or an explicit ID", () => {
  assert.equal(unresolvedTitle("New note", [{ title: "Other" }]), "create");
  assert.equal(unresolvedTitle("Same", [{ title: "Same" }, { title: "Same" }]), "ambiguous");
  assert.equal(unresolvedTitle(`id:${id}`, []), "unavailable");
});
test("missing and revoked responses invalidate context, retryable conflicts keep edits", () => {
  for (const status of [401, 403, 404]) assert.equal(accessFailure(Object.assign(new Error("denied"), { status })), true);
  for (const status of [409, 503]) assert.equal(accessFailure(Object.assign(new Error("retry"), { status })), false);
});
