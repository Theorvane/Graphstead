import assert from "node:assert/strict";
import test from "node:test";
import {
	validatePermissions,
	validateNoteShares,
	validateShareLinks,
	summarizeNonAdminScope,
	summarizeOwnerScope,
	unknownShareSummary,
	loadingShareSummary,
	workspaceOnlyShareSummary,
} from "../frontend/domain/share-scope.ts";

const now = Date.parse("2026-01-01T00:00:00Z");
const owner = {
	id: "a",
	read: true,
	write: true,
	admin: true,
	restricted: false,
	parent_id: null,
	grants: [],
};
const page = {
	id: "00000000-0000-0000-0000-000000000001",
	workspace_id: "w",
	note_id: "a",
	scope_type: "note",
	access_mode: "public_read",
	role: "viewer",
	expires: null,
	created: new Date(now).toISOString(),
	token: "PRIVATE_TOKEN_EXAMPLE",
	url: "https://example.invalid/s/PRIVATE_TOKEN_EXAMPLE",
};
const ws = { ...page, scope_type: "workspace", note_id: null };
const invite = { ...page, access_mode: "invite", role: "editor" };
const direct = {
	id: "u",
	role: "editor",
	username: "hidden",
	display_name: "hidden",
};
const validate = (value) => validateShareLinks(value, "note", "w", "a", now);
test("viewer, editor and foreign direct recipient have no public-status claim", () => {
	for (const write of [false, true]) {
		const p = validatePermissions(
			{ id: "a", read: true, write, admin: false },
			"a",
		);
		const result = summarizeNonAdminScope(p);
		assert.equal(
			result.labelKey,
			"shareClarity.summaryCan" + (write ? "Edit" : "View"),
		);
		assert.equal(result.admin, false);
		assert.equal(result.restricted, null);
	}
	assert.equal(validatePermissions(owner, "b"), null);
	assert.equal(
		validatePermissions({ ...owner, restricted: undefined }, "a"),
		null,
	);
	assert.equal(validatePermissions({ ...owner, write: "false" }, "a"), null);
	assert.equal(validatePermissions(owner, "a").admin, true);
	assert.equal(unknownShareSummary().kind, "unavailable");
	assert.equal(loadingShareSummary().kind, "loading");
	assert.equal(workspaceOnlyShareSummary().kind, "idle");
});
for (const [label, notes, workspace, shares, restricted] of [
	["PagePublic", [page], [], [], false],
	["PagePublic", [page, invite], [ws], [direct], true],
	["WorkspacePublic", [invite], [ws], [direct], true],
	["WorkspacePublic", [], [ws], [], false],
	["PageInvite", [invite], [], [direct], true],
	["DirectShares", [], [], [direct], true],
	["Restricted", [], [], [], true],
	["NoPagePublic", [], [], [], false],
	["NoPagePublic", [], [{ ...ws, access_mode: "invite" }], [], false],
])
	test("summary priority " + label, () => {
		const result = summarizeOwnerScope(
			{ ...owner, restricted },
			shares,
			notes,
			workspace,
			null,
		);
		assert.equal(result.labelKey, "shareClarity.summary" + label);
		assert.equal(
			result.workspaceInviteActive,
			workspace.some((l) => l.access_mode === "invite"),
		);
		assert.equal(result.pagePublicActive, notes.includes(page));
		assert.equal(result.workspacePublicActive, workspace.includes(ws));
		assert.doesNotMatch(
			JSON.stringify(result),
			/PRIVATE_TOKEN|hidden|https:|token|username/,
		);
	});
test("expiry boundary, minimum and no expiry", () => {
	const future = { ...invite, expires: new Date(now + 5000).toISOString() };
	const result = validate([
		page,
		future,
		{ ...page, expires: new Date(now).toISOString() },
	]);
	assert.deepEqual(result.links, [page, future]);
	assert.equal(result.soonestExpiryMs, now + 5000);
	assert.equal(
		validateShareLinks([ws], "workspace", "w", null, now).links.length,
		1,
	);
});
test("reject malformed and wrong scope payloads", () => {
	for (const raw of [
		null,
		{},
		[null],
		[ws],
		[{ ...page, note_id: "b" }],
		[{ ...page, workspace_id: "x" }],
		[{ ...page, access_mode: "write" }],
		[{ ...page, role: "editor" }],
		[{ ...page, expires: "invalid" }],
		[{ ...page, token: 42 }],
		[{ ...page, id: null }],
	])
		assert.equal(validate(raw), null);
	assert.equal(validateNoteShares([direct]).length, 1);
	assert.equal(validateNoteShares([{ ...direct, role: "owner" }]), null);
});
test("empty link identity and missing expiry fail closed", () => {
	for (const patch of [
		{ id: "" },
		{ token: "" },
		{ expires: "" },
		{ expires: undefined },
	]) {
		assert.equal(
			validate([{ ...page, ...patch }]),
			null,
			JSON.stringify(patch),
		);
	}
});
test("admin requires a readable page and valid grants", () => {
	for (const patch of [
		{ read: false },
		{ grants: [null] },
		{ grants: undefined },
	]) {
		assert.equal(
			validatePermissions({ ...owner, ...patch }, "a"),
			null,
			JSON.stringify(patch),
		);
	}
});
