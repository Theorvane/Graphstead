import {navigationFixture} from "./navigation-fixture.mjs";
// Fresh Chrome, synthetic data only. Run from repo root with playwright-core on NODE_PATH.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join, basename } from "node:path";
const { chromium } = createRequire(import.meta.url)("playwright-core");
const dist = process.argv[2] || "frontend/dist";
const browser = await chromium.launch({ channel: "chrome", headless: true });
const failures = [];
const token = "synthetic_example_12345";
const home = "https://example.invalid";
const link = (scope_type, access_mode, note_id = null) => ({
	scope_type,
	access_mode,
	note_id,
	workspace_id: "w",
	id: "00000000-0000-0000-0000-000000000001",
	token,
	role: "viewer",
	expires: null,
	created: "2026-01-01T00:00:00Z",
	url: home + "/s/" + token,
});
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function scenario(width, mode, run) {
	const page = await browser.newPage({
		locale: "en-US",
		viewport: { width, height: width === 390 ? 844 : 900 },
	});
	page.setDefaultTimeout(2100);
	const gets = [],
		writes = [],
		errors = [];
	const role = ["viewer", "editor"].includes(mode) ? mode : "owner";
	const note = (id) => ({
		id,
		workspace_id: mode === "foreign" ? "external" : "w",
		title: "Page " + id,
		body: "Body",
		rev: 2,
		indexed: 2,
		updated: "2026-01-01T00:00:00Z",
	});
	const session = {
		csrf: "fixture",
		workspace_id: "w",
		role,
		user: { id:"u", display_name: "Owner" },
	};
	let calls = 0;
	page.on("pageerror", (e) => errors.push(e.message));
	await page.addInitScript(() =>
		Object.defineProperty(navigator, "clipboard", {
			value: {
				writeText: async (value) => {
					window.copied = value;
				},
			},
		}),
	);
	const navMock=navigationFixture();
	await page.route("**/*", async (route) => {
        if(new URL(route.request().url()).pathname==="/api/workspace/me/navigation")return navMock.serve(route);
		const req = route.request(),
			path = new URL(req.url()).pathname;
		if (path === "/" || path.startsWith("/s/"))
			return route.fulfill({ path: "app/static/index.html" });
		if (path.startsWith("/static/")) {
			const asset = join(dist, basename(path));
			return route.fulfill({
				path: existsSync(asset) ? asset : join("app", path),
			});
		}
		const k = path.slice(4);
		if (req.method() === "GET") gets.push(k);
		else if (/share-links|\/accept|\/shares|\/permissions/.test(k))
			writes.push([req.method(), k, req.postData()]);
		const data = {
			"/preview-blocks": { html: ["<p>Body</p>"] },
			"/session": session,
			"/login": session,
			"/trash": { items: [], has_more: false },
			"/workspaces": [
				{ id: "w", name: "Alpha", role },
				{ id: "z", name: "Second", role },
			],
			"/setup/status": { enabled: false },
			"/notes": [note("a"), note("b")],
			"/graph": { nodes: [], edges: [] },
			"/status": { jobs: [], indexed: 2, total: 2 },
			"/organization/settings": { enabled: false },
			"/trash": { items: [], has_more: false },
			"/workspace/share-links":
				mode === "owner"
					? [link("workspace", "public_read"), link("workspace", "invite")]
					: [],
		};
		if (mode === "slowScope" && k === "/workspace/members") await pause(450);
		if (k === "/session" && mode === "login")
			return route.fulfill({ status: 401, json: { detail: "Login required" } });
		if (k.startsWith("/public/share/"))
			return route.fulfill({
				json:
					mode === "public"
						? {
								kind: "public_read",
								scope_type: "note",
								workspace_name: "Alpha",
								note: { ...note("a"), html: "<p>Body</p>" },
							}
						: {
								kind: "invite",
								workspace_name: "Alpha",
								scope_type: "note",
								note_title: "Example invite",
								role: "editor",
								expires: "2031-02-03T12:00:00Z",
							},
			});
		for (const id of ["a", "b"]) {
			const base = "/notes/" + id;
			data[base] = note(id);
			data[base + "/annotations"] = {
				manual: { tags: [], categories: [], related: [] },
				related: [],
				derived: null,
			};
			data[base + "/permissions"] = {
				id,
				read: true,
				write: role !== "viewer",
				admin: role === "owner" && mode !== "foreign",
				restricted: false,
				parent_id: null,
				grants: [],
			};
			data[base + "/share-links"] =
				mode === "owner"
					? [link("note", "public_read", id), link("note", "invite", id)]
					: [];
			if (mode === "malformed")
				data[base + "/share-links"] = [link("note", "public_read", "wrong")];
			if (mode === "race" && k === base + "/permissions") {
				if (id === "a" && ++calls === 1) {
					await pause(900);
					data[k].restricted = true;
				}
				if (id === "b") {
					await pause(350);
					data[k].restricted = true;
				}
			}
			if (
				(mode === "failed" && k === base + "/share-links") ||
				(mode === "permFailed" && k === base + "/permissions")
			)
				return route.fulfill({ status: 503, json: { detail: "unavailable" } });
		}
		return route.fulfill({ json: data[k] ?? [] });
	});
	const l = (s) => page.locator(s);
	const badge = l(".access-state").first(),
		panel = l(".notion-share-panel");
	async function open(tab = 0) {
		await badge.click();
		if (width > 699)
			await l(".share-scope-menu")
				.getByText(tab ? "Anonymous publishing" : "Manage sign-in invites", {
					exact: true,
				})
				.click();
		else if (tab) await panel.getByRole("tab").nth(1).click();
		await panel.waitFor();
		assert.equal(
			await panel.getByRole("tab").nth(tab).getAttribute("aria-selected"),
			"true",
		);
	}
	try {
		const pub = ["login", "invite", "public"].includes(mode);
		await page.goto(
			home + (pub ? "/s/" + token : "/?workspace=w&note=a&version=3&rev=2"),
		);
		if (!pub) await l("#note-title").waitFor();
		await run({ page, l, badge, panel, open, gets, writes });
		assert.deepEqual(writes, []);
		assert.deepEqual(errors, []);
		console.log("PASS", width, mode);
	} catch (e) {
		failures.push([width, mode, e.stack.slice(0, 390)]);
	} finally {
		await page.close();
	}
}
try {
	for (const width of [1280, 390]) {
		await scenario(width, "trash", async ({ l }) => {
			if (width === 390)
				await l("[data-sidebar-toggle=true]:visible").first().click();
			await l(".nav-footer-bar .nav-quick-item:visible").first().click();
			await l(".trash-panel").waitFor();
			assert(
				await l(".trash-panel").evaluate(
					(e) => e.scrollWidth <= e.clientWidth + 1,
				),
			);
		});
		await scenario(width, "owner", async ({ page, l, badge, panel, open }) => {
			await l(".access-state[data-tone=public]").waitFor();
			if (width > 699) {
				await badge.click();
				await l(".share-scope-chip").nth(3).waitFor();
				assert.equal(
					await l(".share-scope-menu")
						.innerText()
						.then((t) => t.includes(token)),
					false,
				);
				await l(".share-scope-menu").getByText("Copy internal address").click();
				await page.waitForFunction(() => window.copied);
				assert.equal(
					await page.evaluate(() => window.copied),
					home + "/?workspace=w&note=a",
				);
			}
			await open();
			await l(".share-general-select:enabled").waitFor();
			await l(".share-copy-btn").click();
			assert.equal(
				await page.evaluate(() => window.copied),
				home + "/?workspace=w&note=a",
			);
			assert(await panel.evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
			await page.keyboard.press("Escape");
			await panel.waitFor({ state: "hidden" });
			await open(1);
			await l(".publish-live-card").waitFor();
			for (const sel of [
				".publish-actions-row button:first-of-type",
				".publish-unpublish-btn",
			]) {
				await l(sel).click();
				await l(".share-warn-box").getByText("Cancel").click();
			}
			await l(".publish-unpublish-btn").click();
			await page.keyboard.press("Escape");
			await panel.waitFor({ state: "hidden" });
		});
		await scenario(width, "unpublished", async ({ page, l, open, panel }) => {
			await open(1);
			await l(".publish-cta").click();
			await l(".share-warn-box").getByText("Cancel").click();
			await l(".publish-cta").click();
			await page.keyboard.press("Escape");
			await panel.waitFor({ state: "hidden" });
		});
		for (const mode of ["viewer", "editor", "foreign"])
			await scenario(width, mode, async ({ page, l, open, gets }) => {
				await l(".access-label")
					.getByText(/Can view|Can edit/)
					.first()
					.waitFor({ state: "attached" });
				assert.match(
					await l(".access-label").first().textContent(),
					mode === "viewer" ? /Can view/ : /Can edit/,
				);
				await open(1);
				await page.waitForTimeout(160);
				assert.deepEqual(
					gets.filter((k) => /share-links|\/shares|\/members/.test(k)),
					[],
				);
			});
		for (const mode of ["failed", "permFailed", "malformed"])
			await scenario(width, mode, async ({ page, l, open }) => {
				await l(".access-state[data-tone=unknown]").waitFor();
				await open(1);
				await page.waitForTimeout(160);
				assert.equal(await l(".publish-hero,.publish-live-card").count(), 0);
				assert.equal(
					await l(".share-warn-box button").count(),
					1,
					"retry missing",
				);
			});
		await scenario(width, "public", async ({ l }) => {
			await l(width === 390 ? ".pub-mobile-banner" : ".pub-badge")
				.getByText(/without signing in/)
				.waitFor();
		});
		for (const mode of ["invite", "login"])
			await scenario(width, mode, async ({ page, l }) => {
				if (mode === "login") {
					await l(".pub-invite-card .pri").click();
					await l('[name="username"]').fill("synthetic");
					await l('[name="password"]').fill("synthetic-password");
					await l('button[type="submit"]').first().click();
				}
				await l(".pub-invite-card").getByText("Cancel").waitFor();
				const text = await l(".pub-invite-card").innerText();
				assert.match(text, /Example invite/);
				assert.match(text, /editor/i);
				assert.match(text, /2031/);
				await l(".pub-invite-card").getByText("Cancel").click();
				await page.waitForURL(home + "/");
			});
	}
	await scenario(1280, "race", async ({ page, l, badge }) => {
		const select = async (id) =>
			l(".page-name:visible")
				.getByText("Page " + id, { exact: true })
				.first()
				.click();
		await select("b");
		await page.waitForFunction(
			() => document.querySelector("#note-title").value === "Page b",
		);
		assert.match(await badge.textContent(), /Checking/);
		await select("a");
		await page.waitForTimeout(1100);
		assert.match(await badge.textContent(), /No public links/);
		await l(".ws-trigger:visible").first().click();
		await l(".ws-item-name").getByText("Second").click();
		await l(".ws-trigger-name").getByText("Second").waitFor();
		assert.match(await badge.textContent(), /Workspace share/);
	});
	await scenario(1280, "slowScope", async ({ l, open, page }) => {
		await open(1);
		await l(".publish-cta").waitFor();
		await l(".share-scope-pill button").last().click();
		await page.waitForTimeout(80);
		assert.equal(
			await l(".publish-cta").count(),
			0,
			"workspace publish available before links loaded",
		);
	});
	await scenario(
		1280,
		"tabChange",
		async ({ page, l, open, panel, writes }) => {
			await open(1);
			await l(".publish-cta").click();
			await panel.getByRole("tab").first().click();
			const wrong = l(".share-warn-box").getByRole("button", {
				name: "Confirm revoke",
				exact: true,
			});
			if (await wrong.count()) {
				await wrong.click();
				await page.waitForTimeout(100);
				assert.deepEqual(writes, [], "Confirm revoke created a public link");
			}
		},
	);
} finally {
	await browser.close();
}
if (failures.length) {
	console.log(failures);
	process.exitCode = 1;
}
