import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const dist = process.argv[2] || "frontend/dist";
const secret = "synthetic-browser-secret-key";

function embeddingState(overrides = {}) {
  return {
    backend: "minilm",
    external_enabled: false,
    provider: "minilm",
    base_url: "",
    base_url_present: false,
    base_url_host: "",
    model: "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
    dimension: 384,
    api_key_present: false,
    api_key_version: null,
    allow_loopback: false,
    active_generation_compatible: true,
    requires_generation_cutover: false,
    compatibility_reason: "compatible",
    live_http_enabled: false,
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
        let nextGetError = null;
        let nextPutError = null;
        let state = embeddingState();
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
          if (api === "/settings/embedding" && req.method() === "GET") {
            if (nextGetError) {
              const failure = nextGetError;
              nextGetError = null;
              return route.fulfill({ status: failure.status, json: { detail: failure.detail } });
            }
            return route.fulfill({ json: state });
          }
          if (api === "/settings/embedding" && req.method() === "PUT") {
            if (nextPutError) {
              const failure = nextPutError;
              nextPutError = null;
              return route.fulfill({ status: failure.status, json: { detail: failure.detail } });
            }
            const body = req.postDataJSON();
            puts.push(body);
            const external = body.backend === "external_api";
            const keyProvided = typeof body.api_key === "string" && body.api_key.length > 0;
            state = embeddingState({
              backend: body.backend,
              external_enabled: Boolean(body.external_enabled),
              provider: body.provider,
              base_url: external ? body.base_url : "",
              base_url_present: external && Boolean(body.base_url),
              base_url_host: external ? new URL(body.base_url).host : "",
              model: body.model,
              dimension: body.dimension,
              api_key_present: external ? keyProvided || state.api_key_present : false,
              api_key_version: external
                ? keyProvided
                  ? (state.api_key_version || 0) + 1
                  : state.api_key_version || 1
                : null,
              allow_loopback: Boolean(body.allow_loopback),
              active_generation_compatible: !external,
              requires_generation_cutover: external,
              compatibility_reason: external ? "generation_switch_required" : "compatible",
            });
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
        const tabName = lang === "ko" ? "임베딩" : "Embeddings";
        async function openSettingsSection() {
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
          await page
            .locator('.settings-tabs [role="tab"]')
            .filter({ hasText: tabName })
            .click();
          const opened = page.locator(".embedding-settings");
          await opened.waitFor();
          return opened;
        }
        try {
          await page.goto("https://example.invalid/?workspace=" + wid + "&note=a");
          await page.locator("#note-title").waitFor();
          const section = await openSettingsSection();
          assert.equal(await page.locator('input[value="minilm"]').isChecked(), true);
          assert.equal(await page.locator('input[value="external_api"]').isChecked(), false);
          const toggle = section.locator('.embedding-toggle-row [role="switch"]');
          assert.equal(await toggle.getAttribute("aria-checked"), "false");
          assert.equal(await toggle.isDisabled(), true);
          await page.locator('input[value="external_api"]').check();
          await toggle.waitFor();
          assert.equal(await toggle.isDisabled(), false);
          await toggle.click();
          assert.equal(await toggle.getAttribute("aria-checked"), "true");
          const keyInput = page.locator("#embedding-api-key");
          const saveButton = section.locator('button[type="submit"]');
          assert.equal(await keyInput.getAttribute("type"), "password");
          assert.equal(await keyInput.inputValue(), "");
          assert.equal(await section.locator(".embedding-inline-error").count(), 1);
          assert.equal(await section.locator('[role="alert"]').count(), 1);
          assert.equal(await saveButton.isDisabled(), true);
          await section
            .getByRole("textbox", { name: lang === "ko" ? "공급자" : "Provider", exact: true })
            .fill("iamrouter");
          await section
            .getByRole("textbox", {
              name: lang === "ko" ? "HTTPS 기본 URL" : "HTTPS base URL",
              exact: true,
            })
            .fill("https://router.invalid/v1");
          await section
            .getByRole("textbox", { name: lang === "ko" ? "모델" : "Model", exact: true })
            .fill("embed-browser-model");
          await section
            .getByRole("spinbutton", { name: lang === "ko" ? "차원" : "Dimension", exact: true })
            .fill("384");
          await keyInput.fill(secret);
          assert.equal(await section.locator('[role="alert"]').count(), 0);
          assert.equal(await saveButton.isDisabled(), false);
          await Promise.all([
            page.waitForResponse(
              (response) =>
                response.url().endsWith("/api/settings/embedding") &&
                response.request().method() === "PUT",
            ),
            saveButton.click(),
          ]);
          await page.locator(".embedding-banner.is-warning").waitFor();
          assert.equal(puts.length, 1);
          assert.equal(puts[0].api_key, secret);
          assert.equal(await keyInput.inputValue(), "");
          assert.equal(
            await section.locator(".embedding-key-badge").getAttribute("data-embedding-key-state"),
            lang === "ko" ? "저장됨" : "Saved",
          );
          // 503 llm_credential_unreadable means the stored envelope cannot be
          // decrypted with the current key, not that the server key is missing.
          nextPutError = { status: 503, detail: "llm_credential_unreadable" };
          await Promise.all([
            page.waitForResponse(
              (response) =>
                response.url().endsWith("/api/settings/embedding") &&
                response.request().method() === "PUT" &&
                response.status() === 503,
            ),
            saveButton.click(),
          ]);
          const unreadableError = section.locator(".embedding-error[role='alert']");
          await unreadableError.waitFor();
          const unreadableText = await unreadableError.innerText();
          if (lang === "ko") {
            assert.ok(unreadableText.includes("복호화할 수 없습니다"), unreadableText);
            assert.ok(unreadableText.includes("GRAPHSTEAD_LLM_KEY_PREVIOUS"), unreadableText);
            assert.ok(unreadableText.includes("로컬 MiniLM"), unreadableText);
            assert.equal(unreadableText.includes("설정되지 않았습니다"), false, unreadableText);
          } else {
            assert.ok(unreadableText.includes("cannot be decrypted"), unreadableText);
            assert.ok(unreadableText.includes("GRAPHSTEAD_LLM_KEY_PREVIOUS"), unreadableText);
            assert.ok(unreadableText.includes("Local MiniLM"), unreadableText);
            assert.equal(unreadableText.includes("is not configured"), false, unreadableText);
          }
          assert.equal(puts.length, 1);
          assert.equal(await keyInput.inputValue(), "");
          assert.equal(
            await section.locator(".embedding-key-badge").getAttribute("data-embedding-key-state"),
            lang === "ko" ? "저장됨" : "Saved",
          );
          // Missing/malformed server key keeps its distinct copy.
          nextPutError = { status: 503, detail: "llm_encryption_key_unavailable" };
          await Promise.all([
            page.waitForResponse(
              (response) =>
                response.url().endsWith("/api/settings/embedding") &&
                response.request().method() === "PUT" &&
                response.status() === 503,
            ),
            saveButton.click(),
          ]);
          await unreadableError.waitFor();
          const missingKeyText = await unreadableError.innerText();
          if (lang === "ko") {
            assert.ok(missingKeyText.includes("설정되지 않았습니다"), missingKeyText);
          } else {
            assert.ok(missingKeyText.includes("is not configured"), missingKeyText);
          }
          assert.equal(missingKeyText.includes("GRAPHSTEAD_LLM_KEY_PREVIOUS"), false, missingKeyText);
          assert.equal(puts.length, 1);
          // Clear now discards only unsaved input, leaving the stored key reusable.
          await keyInput.fill("synthetic-unsaved-replacement");
          assert.equal(
            await section.locator(".embedding-key-badge").getAttribute("data-embedding-key-state"),
            lang === "ko" ? "교체" : "Replace",
          );
          const clearButton = section.getByRole("button", {
            name: lang === "ko" ? "입력 지우기" : "Clear input",
          });
          await clearButton.click();
          assert.equal(await keyInput.inputValue(), "");
          assert.equal(await clearButton.isDisabled(), true);
          assert.equal(
            await section.locator(".embedding-key-badge").getAttribute("data-embedding-key-state"),
            lang === "ko" ? "저장됨" : "Saved",
          );
          assert.equal(await section.locator('[role="alert"]').count(), 0);
          assert.equal(await saveButton.isDisabled(), false);
          await Promise.all([
            page.waitForResponse(
              (response) =>
                response.url().endsWith("/api/settings/embedding") &&
                response.request().method() === "PUT",
            ),
            saveButton.click(),
          ]);
          assert.equal(puts.length, 2);
          assert.equal("api_key" in puts[1], false);
          assert.equal(await keyInput.inputValue(), "");
          assert.equal(await section.locator('[role="alert"]').count(), 0);
          // Switching back to Local MiniLM and saving removes the stored key.
          await page.locator('input[value="minilm"]').check();
          assert.equal(await page.locator("#embedding-api-key").count(), 0);
          await Promise.all([
            page.waitForResponse(
              (response) =>
                response.url().endsWith("/api/settings/embedding") &&
                response.request().method() === "PUT",
            ),
            saveButton.click(),
          ]);
          assert.equal(puts.length, 3);
          assert.equal(puts[2].backend, "minilm");
          assert.equal(puts[2].external_enabled, false);
          assert.equal(await section.locator('[role="alert"]').count(), 0);
          assert.equal(
            await page.evaluate(() =>
              document.querySelector(".embedding-key-badge") === null,
            ),
            true,
          );
          // GET 503 embedding_settings_unreadable keeps the generic load-failure
          // copy instead of claiming GRAPHSTEAD_LLM_KEY is missing.
          await page.keyboard.press("Escape");
          await page.locator(".settings-dialog, .settings-dlg").first().waitFor({ state: "hidden" });
          nextGetError = { status: 503, detail: "embedding_settings_unreadable" };
          const unreadableSection = await openSettingsSection();
          const genericLoadError = unreadableSection.locator(".embedding-error[role='alert']");
          await genericLoadError.waitFor();
          assert.equal(
            await genericLoadError.innerText(),
            lang === "ko"
              ? "임베딩 설정을 불러오지 못했습니다."
              : "Could not load embedding settings.",
          );
          assert.equal(
            (await genericLoadError.innerText()).includes("GRAPHSTEAD_LLM_KEY"),
            false,
          );
          // GET llm_credential_unreadable remains distinct from missing master key.
          await page.keyboard.press("Escape");
          await page.locator(".settings-dialog, .settings-dlg").first().waitFor({ state: "hidden" });
          nextGetError = { status: 503, detail: "llm_credential_unreadable" };
          const credentialSection = await openSettingsSection();
          const credentialError = credentialSection.locator(".embedding-error[role='alert']");
          await credentialError.waitFor();
          const credentialLoadText = await credentialError.innerText();
          if (lang === "ko") {
            assert.ok(credentialLoadText.includes("복호화할 수 없습니다"), credentialLoadText);
            assert.ok(credentialLoadText.includes("GRAPHSTEAD_LLM_KEY_PREVIOUS"), credentialLoadText);
            assert.equal(credentialLoadText.includes("설정되지 않았습니다"), false, credentialLoadText);
          } else {
            assert.ok(credentialLoadText.includes("cannot be decrypted"), credentialLoadText);
            assert.ok(credentialLoadText.includes("GRAPHSTEAD_LLM_KEY_PREVIOUS"), credentialLoadText);
            assert.equal(credentialLoadText.includes("is not configured"), false, credentialLoadText);
          }
          assert.equal(await page.locator("body").innerText().then((text) => text.includes(secret)), false);
          assert.equal(
            await page.evaluate(() => JSON.stringify(localStorage).includes("synthetic-browser-secret-key")),
            false,
          );
          assert.equal(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= window.innerWidth,
            ),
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
