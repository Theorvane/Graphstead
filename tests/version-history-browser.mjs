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
		const makeGate = () => {
			let resolve;
			const promise = new Promise((done) => {
				resolve = done;
			});
			return { promise, resolve };
		};
		const waitForEvent = (promise, label) => {
			let timer;
			return Promise.race([
				promise,
				new Promise((_, reject) => {
					timer = setTimeout(
						() => reject(new Error(`Timed out after 5000ms waiting for ${label}`)),
						5000,
					);
				}),
			]).finally(() => clearTimeout(timer));
		};
		const rowFor = (rev) => ({
			rev,
			title: `Version ${rev}`,
			actor_name: null,
			created_at: null,
			deleted: false,
		});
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
			listResponses = [],
			detailResponses = new Map(),
			listRequests = [],
			detailRequests = [],
			requestFailed = [];
		page.on("requestfailed", (req) =>
			requestFailed.push(new URL(req.url()).pathname),
		);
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
			const items = [3, 2, 1].map(rowFor);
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
			if (key === "/notes/n/versions") {
				listRequests.push(new URL(req.url()).search);
				const spec = listResponses.shift();
				if (spec) {
					spec.started?.resolve();
					if (spec.gate) await spec.gate.promise;
					try {
						if (spec.status)
							return await route.fulfill({ status: spec.status, json: spec.json });
						return await route.fulfill({ json: spec.json });
					} catch (err) {
						if (!spec.allowAbort) throw err;
						return;
					} finally {
						spec.finished?.resolve();
					}
				}
			}
			if (key.includes("/versions/")) {
				const rev = Number(key.split("/").pop());
				detailRequests.push(rev);
				const spec = detailResponses.get(rev)?.shift();
				const payload = {
					...row,
					...items.find((r) => r.rev === rev),
					body: bodies[rev],
				};
				if (spec) {
					spec.started?.resolve();
					if (spec.gate) await spec.gate.promise;
					try {
						if (spec.status)
							return await route.fulfill({ status: spec.status, json: spec.json });
						return await route.fulfill({ json: spec.json ?? payload });
					} catch (err) {
						if (!spec.allowAbort) throw err;
						return;
					} finally {
						spec.finished?.resolve();
					}
				}
				return route.fulfill({ json: payload });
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
		async function settle() {
			await page.evaluate(
				() =>
					new Promise((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(resolve)),
					),
			);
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
			listResponses = [];
			detailResponses.clear();
			listRequests = [];
			detailRequests = [];
			requestFailed = [];
			// Hold the default v2 detail response until v1 has been selected.
			const initialStarted = makeGate();
			const initialGate = makeGate();
			const initialFinished = makeGate();
			detailResponses.set(2, [
				{
					started: initialStarted,
					gate: initialGate,
					finished: initialFinished,
					allowAbort: true,
				},
			]);
			await open();
			await loc(".version-item").first().waitFor();
			await page.evaluate(() => {
				window.__staleDiffs = [];
				window.__detailErrors = [];
				window.__unhandled = [];
				window.addEventListener("unhandledrejection", (event) =>
					window.__unhandled.push(String(event.reason)),
				);
				window.addEventListener("error", (event) =>
					window.__unhandled.push(String(event.message)),
				);
				const root = document.querySelector(".version-panel");
				const check = () => {
					const active = root
						?.querySelector('.version-item[aria-current="true"] b')
						?.textContent?.trim();
					const meta = root
						?.querySelector(".version-detail-meta h3")
						?.textContent?.match(/v(\d+)\s*→/);
					const diff = root?.querySelector(".version-diff");
					if (active && meta && diff) {
						if (diff.getBoundingClientRect().height > 0 && `v${meta[1]}` !== active)
							window.__staleDiffs.push(`${active} vs ${meta[0]}`);
					}
					const error = root?.querySelector(
						".version-detail-pane .version-state[role=alert]",
					);
					if (error && error.getBoundingClientRect().height > 0) {
						const text = error.innerText;
						const last = window.__detailErrors.at(-1);
						if (!last || last.active !== active || last.text !== text)
							window.__detailErrors.push({ active, text });
					}
				};
				new MutationObserver(check).observe(root, {
					childList: true,
					subtree: true,
					characterData: true,
					attributes: true,
					attributeFilter: ["class", "aria-current"],
				});
				window.__checkDetailState = check;
			});
			await waitForEvent(initialStarted.promise, `${width} initial v2 detail request to start`);
			assert.ok(detailRequests.includes(2), `${width} initial v2 detail did not start`);
			assert.equal(await loc(".version-item.active b").innerText(), "v2");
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
			initialGate.resolve();
			await waitForEvent(initialFinished.promise, `${width} initial v2 detail request to finish`);
			await settle();
			assert.ok(
				requestFailed.includes("/api/notes/n/versions/2"),
				`${width} held initial v2 detail was not aborted`,
			);
			assert.match(await loc(".version-detail-meta").innerText(), /v1/);
			assert.match(await loc(".version-diff").innerText(), /alpha-v1-line/);
			assert.equal(
				await loc(".version-detail-pane .version-state[role=alert]").count(),
				0,
			);
			detailResponses.set(2, [
				{ status: 500, json: { detail: "version_storage_unavailable" } },
			]);
			if (width === 390) {
				await loc(".version-back-btn").click();
				await loc(".version-list").waitFor();
			}
			await loc(".version-item").nth(1).click();
			const detailError = loc(".version-detail-pane .version-state[role=alert]");
			await detailError.waitFor();
			assert.match(
				await detailError.innerText(),
				/Storage is temporarily unavailable|저장소에 잠시 연결할 수 없습니다/,
			);
			assert.equal(await loc(".version-detail-pane .version-diff").count(), 0);
			if (width === 390) {
				await loc(".version-back-btn").click();
				await loc(".version-list").waitFor();
			}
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
			assert.equal(
				await loc(".version-detail-pane .version-state[role=alert]").count(),
				0,
			);
			const staleErrorStarted = makeGate();
			const staleErrorGate = makeGate();
			const staleErrorFinished = makeGate();
			detailResponses.set(3, [
				{
					started: staleErrorStarted,
					gate: staleErrorGate,
					finished: staleErrorFinished,
					status: 500,
					json: { detail: "version_storage_unavailable" },
					allowAbort: true,
				},
			]);
			if (width === 390) {
				await loc(".version-back-btn").click();
				await loc(".version-list").waitFor();
			}
			await loc(".version-item").first().click();
			await waitForEvent(staleErrorStarted.promise, `${width} stale v3 error request to start`);
			if (width === 390) {
				await loc(".version-back-btn").click();
				await loc(".version-list").waitFor();
			}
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
			staleErrorGate.resolve();
			await waitForEvent(staleErrorFinished.promise, `${width} stale v3 error request to finish`);
			await settle();
			assert.ok(
				requestFailed.includes("/api/notes/n/versions/3"),
				`${width} stale v3 error request was not aborted`,
			);
			assert.match(await loc(".version-detail-meta").innerText(), /v1/);
			assert.equal(
				await loc(".version-detail-pane .version-state[role=alert]").count(),
				0,
			);
			const staleValidStarted = makeGate();
			const staleValidGate = makeGate();
			const staleValidFinished = makeGate();
			detailResponses.set(2, [
				{
					started: staleValidStarted,
					gate: staleValidGate,
					finished: staleValidFinished,
					allowAbort: true,
				},
			]);
			if (width === 390) {
				await loc(".version-back-btn").click();
				await loc(".version-list").waitFor();
			}
			await loc(".version-item").nth(1).click();
			await waitForEvent(staleValidStarted.promise, `${width} stale v2 request to start`);
			if (width === 390) {
				await loc(".version-back-btn").click();
				await loc(".version-list").waitFor();
			}
			await loc(".version-item").first().click();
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
			staleValidGate.resolve();
			await waitForEvent(staleValidFinished.promise, `${width} stale v2 request to finish`);
			await settle();
			assert.equal(
				requestFailed.filter((path) => path.endsWith("/api/notes/n/versions/2"))
					.length,
				2,
				`${width} stale v2 detail request was not aborted`,
			);
			assert.match(await loc(".version-detail-meta").innerText(), /v3/);
			assert.match(await loc(".version-diff").innerText(), /gamma-v3-line/);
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
			await settle();
			const observed = await page.evaluate(() => {
				window.__checkDetailState();
				return {
					stale: window.__staleDiffs,
					errors: window.__detailErrors,
					unhandled: window.__unhandled,
				};
			});
			assert.deepEqual(
				observed.stale,
				[],
				`${width} stale diff rendered after selection change`,
			);
			assert.ok(observed.errors.length > 0, `${width} expected detail error was not observed`);
			for (const entry of observed.errors) {
				assert.equal(entry.active, "v2", `${width} error flashed under ${entry.active}`);
				assert.match(
					entry.text,
					/Storage is temporarily unavailable|저장소에 잠시 연결할 수 없습니다/,
					`${width} unexpected error flash`,
				);
			}
			assert.deepEqual(observed.unhandled, [], `${width} unhandled page error`);
			console.log(width, "deterministic detail race and error handling passed");
			await loc(".version-head-actions .icon").click();
			listResponses = [];
			detailResponses.clear();
			listRequests = [];
			requestFailed = [];
			const oldRows = Array.from({ length: 50 }, (_, index) => rowFor(51 - index));
			const headRows = Array.from({ length: 50 }, (_, index) => rowFor(52 - index));
			listResponses.push({
				json: {
					id: "n",
					current_rev: 3,
					items: oldRows,
					collaborative: false,
					next_before_rev: 2,
				},
			});
			await open();
			await loc(".version-more").waitFor();
			assert.equal(await loc(".version-item").count(), 50);
			assert.equal(await loc(".version-item").first().locator("b").innerText(), "v51");
			assert.equal(await loc(".version-item").last().locator("b").innerText(), "v2");
			// Hold the focus refresh carrying v52 while Load more is clicked.
			const refreshStarted = makeGate();
			const refreshGate = makeGate();
			const refreshFinished = makeGate();
			const moreStarted = makeGate();
			const moreGate = makeGate();
			const moreFinished = makeGate();
			listResponses.push(
				{
					started: refreshStarted,
					gate: refreshGate,
					finished: refreshFinished,
					json: {
						id: "n",
						current_rev: 52,
						items: headRows,
						collaborative: false,
						next_before_rev: 3,
					},
				},
				{
					started: moreStarted,
					gate: moreGate,
					finished: moreFinished,
					json: {
						id: "n",
						current_rev: 52,
						items: [rowFor(3), rowFor(2), rowFor(2), rowFor(1)],
						collaborative: false,
						next_before_rev: null,
					},
				},
			);
			await page.evaluate(() => window.dispatchEvent(new Event("focus")));
			await waitForEvent(refreshStarted.promise, `${width} focus refresh request to start`);
			assert.equal(
				await loc(".version-item").count(),
				50,
				`${width} version list detached during held focus refresh`,
			);
			assert.ok(
				await loc(".version-item").first().isEnabled(),
				`${width} revision buttons disabled during held focus refresh`,
			);
			await loc(".version-more").click();
			assert.ok(
				!listRequests.some((search) => search.includes("before_rev")),
				`${width} pagination started before held focus refresh settled`,
			);
			assert.ok(
				!requestFailed.some((path) => path.endsWith("/api/notes/n/versions")),
				`${width} focus refresh was aborted by Load more`,
			);
			refreshGate.resolve();
			await waitForEvent(refreshFinished.promise, `${width} focus refresh request to finish`);
			await page.waitForFunction(
				() => document.querySelector(".version-item b")?.textContent === "v52",
			);
			await waitForEvent(moreStarted.promise, `${width} pagination request to start`);
			assert.match(listRequests.at(-1), /before_rev=3/);
			assert.equal(await loc(".version-item").first().locator("b").innerText(), "v52");
			moreGate.resolve();
			await waitForEvent(moreFinished.promise, `${width} pagination request to finish`);
			await page.waitForFunction(
				() => document.querySelectorAll(".version-item").length === 52,
			);
			const revisions = await loc(".version-item b").allInnerTexts();
			assert.deepEqual(
				revisions,
				Array.from({ length: 52 }, (_, index) => `v${52 - index}`),
				`${width} refreshed head and paginated rows not merged uniquely`,
			);
			assert.deepEqual(
				await page.evaluate(() => window.__unhandled),
				[],
				`${width} unhandled page error after pagination`,
			);
			listResponses = [];
			detailResponses.clear();
			console.log(width, "pagination during focus refresh passed");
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
