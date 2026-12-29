import {navigationFixture} from "./navigation-fixture.mjs";
// Run from repository root with playwright-core on NODE_PATH and a built frontend/dist.
// Intercept every request. No live session, database, or service is used.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
const { chromium } = createRequire(import.meta.url)("playwright-core");
const dist = process.argv[2] || "frontend/dist";
const browser = await chromium.launch({ channel: "chrome", headless: true });
const failures = [];
try {
	for (const width of [1440, 390]) {
		const page = await browser.newPage({
			viewport: { width, height: width === 390 ? 844 : 900 },
			locale: width === 390 ? "ko-KR" : "en-US",
		});
		page.setDefaultTimeout(3000);
		page.on("pageerror", (e) => failures.push(e.message));
		const common = "unchanged\n".repeat(14);
		const old = "\ufeff<img src=x>\r\n" + common + "old";
		const bodies = {
			1: "alpha-v1-line\n" + common + "beta-v1-line\n",
			2: old,
			3: "gamma-v3-line\n" + common + "delta-v3-line\n",
		};
		let note = {
			id: "n",
			workspace_id: "w",
			rev: 3,
			title: "Current",
			body: "new\n" + common + "end\n",
			indexed: 3,
		};
		let mode = "normal",
			posts = [],
			reads = 0,
			delayed = false,
			pendingDelays = [];
		const navMock=navigationFixture();
	await page.route("**/*", async (route) => {
        if(new URL(route.request().url()).pathname==="/api/workspace/me/navigation")return navMock.serve(route);
			const req = route.request(),
				path = new URL(req.url()).pathname;
			if (path === "/") return route.fulfill({ path: "app/static/index.html" });
			if (path.startsWith("/static/")) {
				const file = basename(path),
					built = join(dist, file);
				return route.fulfill({
					path: existsSync(built) ? built : join("app", path),
				});
			}
			const head = mode === "stale" ? 4 : note.rev;
			const items = [3, 2, 1].map((rev) => ({
				rev,
				title: "Version " + rev,
				actor_name: null,
				created_at: null,
				deleted: false,
			}));
			const row = { id: "n", current_rev: head };
			const data = {
				"/preview-blocks": { html: ["<p>Fixture</p>"] },
				"/session": {
					csrf: "fixture",
					role: "owner",
					workspace_id: "w",
					user: { id:"u", display_name: "Owner" },
				},
				"/workspaces": [{ id: "w", role: "owner", name: "Sample" }],
				"/setup/status": { enabled: false },
				"/notes": [note],
				"/notes/n": note,
                "/notes/n/permissions": {id:"n", read:true, write:true, admin:true, restricted:false, parent_id:null, grants:[]},
				"/graph": { nodes: [], edges: [] },
				"/status": { jobs: [], total: 1, indexed: 1 },
				"/organization/settings": { enabled: false },
				"/notes/n/annotations": {
					manual: { tags: [], categories: [], related: [] },
					derived: null,
					related: [],
				},
				"/notes/n/versions": {
					...row,
					items,
					collaborative: mode === "collab",
					next_before_rev: null,
				},
			};
			const key = path.slice(4);
			if (key === "/notes/n") reads++;
			if (key.endsWith("/restore")) {
				posts.push([key, req.postDataJSON()]);
				note = { ...note, rev: 4, title: "Restored", body: old };
				return route.fulfill({ json: { id: "n", rev: 4, restored_from: 2 } });
			}
			if (key === "/notes/n/versions" && delayed) {
				const response = (async () => {
					await new Promise((resolve) => setTimeout(resolve, 120));
					try {
						return await route.fulfill({ json: data[key] });
					} catch (err) {
						if (!delayed) throw err;
					}
				})();
				pendingDelays.push(response);
				return response;
			}
			if (key.includes("/versions/")) {
				const rev = Number(key.at(-1));
				const response = (async () => {
					if (delayed)
						await new Promise((resolve) =>
							setTimeout(resolve, rev === 1 ? 220 : rev === 3 ? 40 : 100),
						);
					try {
						return await route.fulfill({
							json: {
								...row,
								...items.find((r) => r.rev === rev),
								body: bodies[rev],
							},
						});
					} catch (err) {
						if (!delayed) throw err;
					}
				})();
				if (delayed) pendingDelays.push(response);
				return response;
			}
			return route.fulfill({ json: data[key] ?? [] });
		});
		const loc = (s) => page.locator(s);
		async function open() {
			await loc('[aria-label="Page menu"],[aria-label="문서 메뉴"]')
				.first()
				.click();
			await loc(".page-style-menu")
				.getByText(/Version history|버전 기록/)
				.first()
				.click();
		}
		async function detail() {
			if (width === 390) await loc(".version-item").nth(1).click();
			await loc(".version-diff").waitFor();
		}
		try {
			await page.goto(
				"https://example.invalid/?workspace=w&note=n&history=1&version=1&rev=3",
			);
			await loc("#note-title").waitFor();
			try {
				await loc(".version-diff").waitFor({ timeout: 2500 });
				assert.match(await loc(".version-detail-meta").innerText(), /v1/);
				await loc(".version-head-actions .icon").click();
				assert.equal(new URL(page.url()).search, "?workspace=w&note=n&rev=3");
			} catch (e) {
				failures.push(width + " deep link " + e.message.split("\n")[0]);
			}
			if (await loc(".version-panel").count())
				await loc(".version-head-actions .icon").click();
			await open();
			await detail();
			assert.match(await loc(".version-markers").innerText(), /BOM/);
			assert.equal(await loc(".version-eol").first().textContent(), "CRLF");
			await loc(".version-collapsed").click();
			assert.equal(await loc(".version-collapsed").count(), 0);
			await loc(".version-mode-tabs button").last().click();
			assert.equal(await loc(".version-raw").textContent(), old);
			assert.equal(await loc(".version-panel img").count(), 0);
			await loc(".version-mode-tabs button").first().click();
			if (width === 390) {
				await loc(".version-back-btn").click();
				await loc(".version-list").waitFor();
				await detail();
			}
			const restore = loc(".version-footer .primary");
			await restore.click();
			assert(await restore.isDisabled());
			await loc(".version-confirm-actions .line").click();
			assert.equal(posts.length, 0);
			console.log(
				width,
				"diff, EOL, collapse, raw, navigation and cancel passed",
			);
			await loc(".version-head-actions .icon").click();
			delayed = true;
			pendingDelays = [];
			await open();
			await loc(".version-item").first().waitFor();
			await page.evaluate(() => {
				window.__staleDiffs = [];
				const root = document.querySelector(".version-panel");
				const check = () => {
					const active = root
						?.querySelector('.version-item[aria-current="true"] b')
						?.textContent?.trim();
					const meta = root
						?.querySelector(".version-detail-meta h3")
						?.textContent?.match(/v(\d+)\s*→/);
					const diff = root?.querySelector(".version-diff");
					if (!active || !meta || !diff) return;
					if (diff.getBoundingClientRect().height > 0 && `v${meta[1]}` !== active)
						window.__staleDiffs.push(`${active} vs ${meta[0]}`);
				};
				new MutationObserver(check).observe(root, {
					childList: true,
					subtree: true,
					characterData: true,
					attributes: true,
					attributeFilter: ["class", "aria-current"],
				});
				window.__checkStaleDiffs = check;
			});
			const mounted = await page.evaluate(
				() =>
					new Promise((resolve) => {
						window.dispatchEvent(new Event("focus"));
						requestAnimationFrame(() =>
							resolve(document.querySelectorAll(".version-item").length),
						);
					}),
			);
			assert.equal(mounted, 3, `${width} version list detached during reload`);
			await loc(".version-item").last().click();
			await page.waitForFunction(() => {
				const meta = document.querySelector(".version-detail-meta h3")?.textContent || "";
				const diff = document.querySelector(".version-diff")?.textContent || "";
				return (
					meta.includes("v1 →") &&
					diff.includes("alpha-v1-line") &&
					diff.includes("beta-v1-line")
				);
			});
			for (const rev of [1, 2, 1, 3]) {
				if (width === 390) {
					await loc(".version-back-btn").click();
					await loc(".version-list").waitFor();
				}
				await loc(".version-item").nth(3 - rev).click();
			}
			await page.waitForFunction(() => {
				const meta = document.querySelector(".version-detail-meta h3")?.textContent || "";
				const diff = document.querySelector(".version-diff");
				const text = diff?.textContent || "";
				return (
					meta.includes("v3 →") &&
					text.includes("gamma-v3-line") &&
					text.includes("delta-v3-line") &&
					Boolean(diff) &&
					diff.getBoundingClientRect().height > 0
				);
			});
			await Promise.allSettled(pendingDelays);
			await page.evaluate(
				() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
			);
			delayed = false;
			assert.match(await loc(".version-detail-meta").innerText(), /v3/);
			assert.match(await loc(".version-diff").innerText(), /gamma-v3-line/);
			assert.match(await loc(".version-diff").innerText(), /delta-v3-line/);
			const staleDiffs = await page.evaluate(() => {
				window.__checkStaleDiffs();
				return window.__staleDiffs;
			});
			assert.deepEqual(staleDiffs, [], `${width} stale diff rendered after selection change`);
			console.log(width, "delayed and rapid repeat switching passed");
			for (mode of ["stale", "collab", "normal"]) {
				await loc(".version-head-actions .icon").click();
				await open();
				await detail();
				if (mode !== "normal") {
					await loc(".version-banner").waitFor();
					assert(await restore.isDisabled());
				}
			}
			await restore.click();
			const overflow = await loc(".version-panel").evaluate(
				(e) => e.scrollWidth - e.clientWidth,
			);
			if (overflow > 1)
				failures.push(width + " horizontal overflow " + overflow);
			const before = reads;
			await loc(".version-confirm input").check();
			await restore.click();
			await loc(".version-panel").waitFor({ state: "hidden" });
			assert.deepEqual(posts, [
				[
					"/notes/n/versions/2/restore",
					{ expected_rev: 3, confirm_current_access: true },
				],
			]);
            await page.waitForFunction(() => document.querySelector("#note-title")?.value === "Restored");
			assert(reads > before);
			assert.equal(await loc("#note-title").inputValue(), "Restored");
			await loc("#note-title").fill("Draft");
			await loc('[aria-label="Page menu"],[aria-label="문서 메뉴"]').first().click();
            const blocked = loc('[role="option"][id$="core.versionHistory"][aria-disabled="true"]');
            await blocked.getByText(/Save changes first|먼저 저장|변경 사항.*저장/).waitFor();
            await page.keyboard.press("Escape");
            assert.equal(await loc(".version-panel").count(), 0);
			console.log(
				width,
				"stale, collaboration, checkbox, restore, reload, dirty passed; overflow",
				overflow,
			);
		} catch (e) {
			failures.push(width + " " + e.stack.slice(0, 550));
		}
		await page.close();
	}
} finally {
	await browser.close();
}
if (failures.length) {
	console.error(failures);
	process.exitCode = 1;
}
