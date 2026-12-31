import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const dist = process.argv[2] || "frontend/dist";

function awarenessState(overrides = {}) {
  return {
    opt_out: false,
    deployment_enabled: false,
    scope: "editors_only",
    ...overrides,
  };
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    for (const theme of ["light", "dark"]) {
      for (const lang of ["en", "ko"]) {
        const page = await browser.newPage({
          locale: lang === "ko" ? "ko-KR" : "en-US",
          viewport: { width, height },
          colorScheme: theme,
        });
        page.setDefaultTimeout(2500);
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        const puts = [];
        let state = awarenessState();
        const wid = "00000000-0000-0000-0000-000000000001";
        const note = {
          id: "a",
          workspace_id: wid,
          title: "Synthetic note",
          body: "Body",
          rev: 2,
          indexed: 2,
          updated: "2026-01-01T00:00:00Z",
        };
        await page.addInitScript(
          ({ theme, lang }) => {
            localStorage.setItem("wiki-theme", theme);
            localStorage.setItem("graphstead-lang", lang);
          },
          { theme, lang },
        );
        await page.route("**/*", async (route) => {
          const req = route.request();
          const path = new URL(req.url()).pathname;
          const api = path.slice(4);
          if (path === "/") return route.fulfill({ path: "app/static/index.html" });
          if (path.startsWith("/static/")) {
            const file = join(dist, basename(path));
            return route.fulfill({
              path: existsSync(file) ? file : join("app", path),
            });
          }
          if (api === "/settings/awareness" && req.method() === "GET") {
            return route.fulfill({ json: state });
          }
          if (api === "/settings/awareness" && req.method() === "PUT") {
            const body = req.postDataJSON();
            puts.push(body);
            state = awarenessState({ opt_out: Boolean(body.opt_out) });
            return route.fulfill({ json: state });
          }
          const responses = {
            "/session": {
              csrf: "synthetic",
              workspace_id: wid,
              role: "owner",
              user: { id: "owner", display_name: "Owner", is_admin: true },
            },
            "/workspaces": [{ id: wid, name: "Synthetic workspace", role: "owner" }],
            "/notes": [note],
            "/graph": { nodes: [], edges: [] },
            "/status": { jobs: [], indexed: 1, total: 1 },
            "/organization/settings": { enabled: false, rev: 1 },
            "/setup/status": { enabled: false },
            "/preview-blocks": { html: ["<p>Body</p>"] },
            "/agent/settings": {
              enabled: false,
              provider_id: null,
              config_id: null,
              base_url: "",
              model: "",
              has_api_key: false,
              reasoning_effort: null,
              providers: [],
            },
            "/agent/models": { config_id: null, groups: [] },
            "/agent/desktop-status": {
              running: true,
              connected: false,
              pending: false,
            },
            "/workspace/me/navigation": {
              rev: 0,
              updated_at: null,
              pinned_note_ids: [],
              recent_note_ids: [],
              recent_enabled: true,
              section_order: ["favorites", "recent", "shared", "collections", "pages"],
              section_hidden: [],
              section_collapsed: [],
              landing_note_id: null,
            },
            "/notes/a": note,
            "/notes/a/annotations": {
              manual: { rev: 0, tags: [], categories: [], related: [], suppressions: {} },
              related: [],
              derived: null,
            },
            "/notes/a/permissions": {
              id: "a",
              read: true,
              write: true,
              admin: true,
              restricted: false,
              parent_id: null,
              grants: [],
            },
            "/notes/a/versions": {
              id: "a",
              current_rev: 2,
              items: [],
              next_before_rev: null,
              collaborative: false,
            },
          };
          return route.fulfill({ json: responses[api] ?? [] });
        });

        async function openSettings() {
          await page.goto("https://example.invalid/?workspace=" + wid + "&note=a");
          await page.locator("#note-title").waitFor();
          if (width === 390 && !(await page.locator(".drawer").isVisible())) {
            await page.locator("[data-sidebar-toggle=true]:visible").first().click();
          }
          await page.locator(".account:visible").first().click();
          const menu = page.locator(".pop.account-menu");
          await menu.waitFor();
          await menu
            .locator('[role="menuitem"]')
            .filter({ hasText: lang === "ko" ? "설정" : "Settings" })
            .click();
          await page.locator(".settings-dialog, .settings-dlg").first().waitFor();
          const section = page.locator(".awareness-settings");
          await section.waitFor();
          return section;
        }

        try {
          const section = await openSettings();
          const toggle = section.locator('[data-awareness-toggle="true"]');
          assert.equal(await toggle.getAttribute("aria-checked"), "true");
          assert.equal(
            await toggle.getAttribute("aria-label"),
            lang === "ko"
              ? "같은 문서의 편집자에게 내 이름과 커서 표시"
              : "Show my name and cursor to editors on the same page",
          );

          const banner = section.locator('[data-awareness-deployment="false"]');
          assert.equal(await banner.count(), 1);
          assert.equal(await banner.getAttribute("data-awareness-scope"), "editors_only");
          const bannerText = await banner.innerText();
          if (lang === "ko") {
            assert.ok(bannerText.includes("실시간 커서 동기화가 현재 꺼져 있습니다"), bannerText);
            assert.ok(bannerText.includes("설정은 활성화될 때를 위해 저장됩니다"), bannerText);
          } else {
            assert.ok(
              bannerText.includes("Live cursor sync is currently off for this deployment"),
              bannerText,
            );
            assert.ok(bannerText.includes("Your preference is saved for when it is enabled"), bannerText);
          }

          const visibilityNote = await section.locator("#awareness-visibility-note").innerText();
          if (lang === "ko") {
            assert.ok(visibilityNote.includes("같은 문서에 편집 권한이 있는 사용자에게만 표시됩니다"));
            assert.ok(visibilityNote.includes("보기 권한 사용자는"));
            assert.ok(visibilityNote.includes("열려 있는 모든 탭에서"));
          } else {
            assert.ok(
              visibilityNote.includes("Visible only to users with edit permission on the same page"),
            );
            assert.ok(visibilityNote.includes("Viewers never see or broadcast presence"));
            assert.ok(visibilityNote.includes("open tabs"));
          }

          await toggle.click();
          assert.equal(await toggle.getAttribute("aria-checked"), "false");
          const saveButton = section.locator('button[type="submit"]');
          await Promise.all([
            page.waitForResponse(
              (response) =>
                response.url().endsWith("/api/settings/awareness") &&
                response.request().method() === "PUT",
            ),
            saveButton.click(),
          ]);
          assert.equal(puts.length, 1);
          assert.deepEqual(puts[0], { opt_out: true });
          assert.equal(
            await section.locator(".awareness-success").innerText(),
            lang === "ko" ? "프레즌스 설정을 저장했습니다." : "Awareness settings saved.",
          );
          assert.equal(await section.locator('[role="alert"]').count(), 0);

          const reloadedSection = await openSettings();
          const reloadedToggle = reloadedSection.locator('[data-awareness-toggle="true"]');
          assert.equal(await reloadedToggle.getAttribute("aria-checked"), "false");
          assert.equal(
            await reloadedSection.locator('[data-awareness-deployment="false"]').count(),
            1,
          );
          assert.equal(puts.length, 1);

          assert.equal(
            await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
            true,
          );
          assert.equal(
            await reloadedSection.evaluate((el) => {
              const body = el.closest(".settings-tab-body");
              return !body || body.scrollWidth <= body.clientWidth + 1;
            }),
            true,
          );
          assert.deepEqual(errors, []);
          console.log("PASS", width, height, theme, lang);
        } catch (error) {
          console.error("FAIL", width, height, theme, lang, errors.slice(0, 2), error.stack);
          process.exitCode = 1;
        } finally {
          await page.close();
        }
      }
    }
  }
} finally {
  await browser.close();
}
