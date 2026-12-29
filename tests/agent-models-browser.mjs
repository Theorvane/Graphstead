import {chatFixture} from "./chat-fixture.mjs";
import { createRequire } from "node:module";
import { join, basename } from "node:path";
import { existsSync } from "node:fs";
import assert from "node:assert/strict";
import { navigationFixture } from "./navigation-fixture.mjs";
const { chromium } = createRequire(import.meta.url)("playwright-core");
const browser = await chromium.launch({ channel: "chrome", headless: true });

async function check(width, ko, desktop, closeDuringProbe = false) {
  const page = await browser.newPage({
    locale: ko ? "ko-KR" : "en-US",
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  await page.addInitScript((dark) => localStorage.setItem("wiki-theme", dark ? "dark" : "light"), !ko);
  page.setDefaultTimeout(9000);
  const errors = [],
    nav = navigationFixture(),
    role = desktop ? "owner" : "viewer",
    writes = [],
    probes = [],
    selections = [],
    runs = [];
  let desktopRequests = 0,
    probe = false,
    failList = true,
    providerSeq = 0,
    providerRevSeq = 0,
    configSeq = 0;
  const emptySettings = () => ({
    enabled: false,
    provider_id: null,
    config_id: null,
    base_url: "",
    model: "",
    has_api_key: false,
    reasoning_effort: null,
    providers: [],
  });
  let state = emptySettings();
  const settingsCopy = () => ({
    ...state,
    providers: state.providers.map((p) => ({ ...p })),
  });
  const items = [
    "GPT-6.3-Astra",
    "GPT-6.2-Sol",
    "GPT-6.2-Astra",
    "GPT-6.1-Terra",
    "GPT-6-Astra",
    "GPT-6-Sol",
    "GPT-6-Luna",
    "GPT-5.6-Luna",
  ].map((label) => ({
    id: label.toLowerCase(),
    label,
    default_effort: null,
    efforts: desktop && label === "GPT-6.3-Astra" ? ["low", "medium", "high", "xhigh", "max"] : [],
  }));
  const kindName = (kind) =>
    kind === "openai" ? "OpenAI" : kind === "gemini" ? "Gemini" : kind === "codex" ? "ChatGPT" : kind === "ollama" ? "Ollama" : kind === "lmstudio" ? "LM Studio" : "";
  const groups = () =>
    state.enabled
      ? state.providers.map((p) => ({
          provider_id: p.provider_id,
          provider_rev: p.provider_rev,
          name: p.name,
          items,
          error: null,
        }))
      : [];
  const data = {
    "/session": {
      csrf: "fixture",
      workspace_id: "w",
      role,
      user: { id: desktop ? "admin" : "reader", display_name: "User", is_admin: desktop },
    },
    "/workspaces": [{ id: "w", role, name: "Alpha" }],
    "/notes": [],
    "/graph": { nodes: [], edges: [] },
    "/status": { jobs: [], indexed: 0, total: 0 },
    "/organization/settings": { enabled: false },
    "/setup/status": { enabled: false },
    "/agent/desktop-status": { running: true, connected: true, pending: false },
  };
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => d.accept());
  const chats = chatFixture();
  await page.route("**/*", async (route) => {
    const req = route.request(),
      path = new URL(req.url()).pathname,
      k = path.slice(4);
    if (k.startsWith("/agent/sessions")) return chats.serve(route);
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const f = join(process.argv[2], basename(path));
      return route.fulfill({ path: existsSync(f) ? f : join("app", path) });
    }
    if (k === "/workspace/me/navigation") return nav.serve(route);
    if (k.startsWith("/agent/desktop")) desktopRequests++;
    const post = req.method() === "POST",
      body = post || req.method() === "PUT" ? req.postDataJSON() : {};
    if (k === "/agent/settings" && !post) return route.fulfill({ json: settingsCopy() });
    if (k === "/agent/settings" && post) {
      writes.push(body);
      if (body.remove === true) {
        const target = state.providers.find((p) => p.provider_id === body.provider_id);
        if (!target || target.provider_rev !== body.expected_provider_rev || body.expected_config_id !== state.config_id)
          return route.fulfill({ status: 409, json: { detail: "agent_settings_changed" } });
        const active = state.provider_id === target.provider_id;
        const remaining = state.providers.filter((p) => p.provider_id !== target.provider_id);
        if (active) {
          if (remaining.length) {
            const next = remaining[0];
            state = {
              ...state,
              providers: remaining,
              provider_id: next.provider_id,
              base_url: next.base_url,
              has_api_key: next.has_api_key,
              model: "",
              reasoning_effort: null,
              config_id: "revision-" + ++configSeq,
            };
          } else {
            state = emptySettings();
          }
        } else {
          state = { ...state, providers: remaining };
        }
        return route.fulfill({ json: settingsCopy() });
      }
      if (body.expected_config_id !== (state.enabled ? state.config_id : null))
        return route.fulfill({ status: 409, json: { detail: "agent_settings_changed" } });
      if (body.provider_id) {
        const existing = state.providers.find((p) => p.provider_id === body.provider_id);
        if (!existing || existing.provider_rev !== body.expected_provider_rev)
          return route.fulfill({ status: 409, json: { detail: "agent_settings_changed" } });
        if (body.name) existing.name = body.name;
        if (body.base_url) existing.base_url = body.base_url;
        if (body.api_key !== undefined) existing.has_api_key = Boolean(body.api_key);
        existing.provider_rev = "r" + ++providerRevSeq;
      } else {
        const provider = {
          provider_id: "p" + ++providerSeq,
          provider_rev: "r" + ++providerRevSeq,
          kind: body.kind,
          name: body.kind === "custom" ? body.name : kindName(body.kind),
          base_url: body.base_url ?? (body.kind === "openai" ? "https://api.openai.com/v1" : body.kind === "gemini" ? "https://generativelanguage.googleapis.com/v1beta/openai" : "codex://desktop"),
          has_api_key: Boolean(body.api_key),
        };
        state.providers.push(provider);
        if (!state.enabled) {
          state = {
            ...state,
            enabled: true,
            provider_id: provider.provider_id,
            config_id: "initial",
            base_url: provider.base_url,
            has_api_key: provider.has_api_key,
            model: "",
            reasoning_effort: null,
          };
        }
      }
      return route.fulfill({ json: settingsCopy() });
    }
    if (k === "/agent/selection") {
      selections.push(body);
      const provider = state.providers.find((p) => p.provider_id === body.provider_id);
      if (
        !state.enabled ||
        body.expected_config_id !== state.config_id ||
        !provider ||
        body.expected_provider_rev !== provider.provider_rev
      )
        return route.fulfill({ status: 409, json: { detail: "agent_settings_changed" } });
      state = {
        ...state,
        provider_id: provider.provider_id,
        base_url: provider.base_url,
        has_api_key: provider.has_api_key,
        model: body.model,
        reasoning_effort: body.reasoning_effort,
        config_id: "revision-" + ++configSeq,
      };
      return route.fulfill({ json: settingsCopy() });
    }
    if (k === "/agent/models") {
      await new Promise((r) => setTimeout(r, 150));
      if (failList) return route.fulfill({ status: 503, json: { detail: "offline" } });
      return route.fulfill({ json: { config_id: state.enabled ? state.config_id : null, groups: groups() } });
    }
    if (k === "/agent/test") probes.push(body);
    if (k === "/agent/test" && probe && closeDuringProbe) await new Promise((r) => setTimeout(r, 1000));
    if (k === "/agent/test")
      return route.fulfill({
        json: probe ? { ok: true, model_count: items.length, elapsed_ms: 10 } : { ok: false, error: "model" },
      });
    if (k === "/agent/run") {
      runs.push(body);
      return route.fulfill({
        json: {
          ...chats.append(body, "reply"),
          answer: "reply",
          mode: "llm_rag",
          citations: [],
          steps: [],
          suggested_links: [],
          tasks: [],
          action: "ask",
          suggested_title: "",
          replace_allowed: false,
          source_truncated: false,
          insertable_markdown: "",
        },
      });
    }
    if (k === "/agent/desktop-oauth")
      return route.fulfill({ json: { connected: false, pending: false, error: "", model: "" } });
    return route.fulfill({ json: data[k] ?? [] });
  });
  const l = (s) => page.locator(s).first(),
    button = l(".agent-composer-model:visible"),
    menu = l(".agent-model-menu");
  const send = async () => {
    await l(".agent-composer-input:visible").fill("question");
    await l(".agent-send-btn:visible").click();
  };
  const none = ko ? "없음" : "None",
    manage = menu.getByText(ko ? "모델 연결 / 설정" : "Connect / manage models", { exact: true }),
    connect = ko ? "연결" : "Connect",
    edit = ko ? "수정" : "Edit",
    removeLabel = ko ? "등록 해제" : "Remove agent",
    testLabel = ko ? "연결 테스트" : "Test connection";
  const fit = async () =>
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  try {
    await page.goto("https://example.invalid/");
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page
      .locator(".nav-quick-item:visible")
      .getByText(ko ? "AI 에이전트" : "AI agent", { exact: true })
      .click();
    await button.getByText(none, { exact: true }).waitFor();
    await l(".agent-scope-select:visible").selectOption("chat");
    await send();
    await page
      .getByText(ko ? /대화하려면 설정/ : /Register a provider in Settings/)
      .first()
      .waitFor();
    assert.equal(runs.length, 0);
    await button.click();
    await menu.locator("[aria-disabled=true]").first().waitFor();
    await menu.getByText(ko ? "연결된 모델 없음" : "No connected models").waitFor();
    assert.doesNotMatch(await menu.innerText(), /Local RAG|로컬 RAG/i);
    await manage.click();
    const form = l("form.agent-management"),
      heading = form.locator('[data-setting-id="agent.provider"]');
    await heading.waitFor();
    assert.equal(await form.locator('[role=switch]').count(), 0);
    for (const name of ["model", "effort", "external"])
      assert.equal(await form.locator('[data-setting-id="agent.' + name + '"]').count(), 0);
    await fit();
    const row = (name) => form.locator(".agent-provider-row").filter({ hasText: name }).first();
    const editor = l(".agent-provider-editor");
    const openaiRow = row("OpenAI");
    await openaiRow.getByText(connect, { exact: true }).click();
    await editor.waitFor();
    assert.equal(await editor.locator("input[type=password]").count(), 1);
    assert.equal(await editor.locator("input[type=url],input[type=hidden],[readonly]").count(), 0);
    assert.doesNotMatch(await editor.innerText(), /API Base URL/);
    await editor.locator("input[type=password]").fill("synthetic");
    await editor.getByText(testLabel, { exact: true }).click();
    await form.locator(".agent-warning").waitFor();
    assert.equal(writes.length, 0);
    probe = true;
    const started = page.waitForRequest((r) => r.url().endsWith("/agent/test"));
    await editor.getByText(testLabel, { exact: true }).click();
    await started;
    if (closeDuringProbe) {
      await l(".settings-dlg .settings-detail > header button").click();
      await form.waitFor({ state: "hidden" });
      await page.waitForTimeout(1300);
      assert.equal(writes.length, 0);
      console.log("PASS", width, ko, "close during test");
      return;
    }
    const auto = page.waitForRequest((r) => r.url().endsWith("/agent/models"));
    await form.locator("button[type=submit]").click();
    await auto;
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0], { kind: "openai", api_key: "synthetic", expected_config_id: null });
    assert.deepEqual(Object.keys(probes[1]).sort(), ["api_key", "expected_config_id", "kind"]);
    assert.equal(probes[1].kind, "openai");
    await openaiRow.getByText(edit, { exact: true }).waitFor();
    await openaiRow.getByText(removeLabel, { exact: true }).waitFor();
    assert.match(await openaiRow.innerText(), ko ? /연결됨/ : /Connected/);
    await page.keyboard.press("Escape");
    await form.waitFor({ state: "hidden" });
    await button.getByText(none, { exact: true }).waitFor();
    await button.click();
    const retry = menu.getByText(ko ? "목록 다시 불러오기" : "Retry loading models");
    await retry.waitFor();
    failList = false;
    await retry.click();
    const search = menu.locator(".agent-model-search-input");
    await menu.getByText("GPT-6.3-Astra", { exact: true }).waitFor();
    assert.equal(await menu.locator(".agent-model-group-label").first().innerText(), "OpenAI");
    await search.fill("openai");
    assert.equal(await menu.locator(".agent-model-row").count(), items.length);
    await search.fill("6.2-sOL");
    assert.equal(await menu.locator(".agent-model-row").count(), 1);
    assert.match(await menu.locator(".agent-model-row").innerText(), /GPT-6.2-Sol/);
    await search.fill("missing-xyz");
    await menu.getByText(ko ? "검색 결과가 없습니다" : "No matching models").waitFor();
    await search.press("Escape");
    await button.click();
    assert.equal(await search.inputValue(), "");
    const refresh = page.waitForResponse(
      (r) => r.url().endsWith("/agent/models") && r.request().method() === "GET",
    );
    await menu.locator(".agent-model-refresh").click();
    assert.equal((await refresh).status(), 200);
    await menu.getByText("GPT-6.3-Astra", { exact: true }).click();
    await button.getByText(/GPT-6\.3-Astra/).waitFor();
    assert.deepEqual(selections[0], {
      expected_config_id: "initial",
      provider_id: "p1",
      expected_provider_rev: state.providers[0].provider_rev,
      model: "gpt-6.3-astra",
      reasoning_effort: null,
    });
    await button.click();
    await menu.locator(".agent-model-row.is-selected .agent-model-check").waitFor();
    assert.equal(await menu.locator(".agent-model-row.is-selected").count(), 1);
    const range = menu.locator(".agent-effort-range");
    if (desktop) {
      const label = menu.locator(".agent-effort-label");
      assert.equal(await menu.locator(".agent-effort-dot").count(), 6);
      await menu.locator(".agent-model-refresh:enabled").waitFor();
      await page.waitForTimeout(250);
      await range.focus();
      await page.keyboard.down("ArrowRight");
      await page.waitForTimeout(60);
      assert.equal(await label.innerText(), ko ? "낮음" : "Low");
      const commit = () =>
        page.waitForResponse(
          (r) => r.url().endsWith("/agent/selection") && r.request().method() === "PUT",
        );
      const keyCommit = commit();
      await page.keyboard.up("ArrowRight");
      await keyCommit;
      assert.deepEqual(selections[1], {
        expected_config_id: "revision-1",
        provider_id: "p1",
        expected_provider_rev: state.providers[0].provider_rev,
        model: "gpt-6.3-astra",
        reasoning_effort: "low",
      });
      await menu.locator(".agent-effort-range:enabled").waitFor();
      const box = await range.boundingBox();
      await page.mouse.move(box.x + box.width * 0.2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.6, box.y + box.height / 2, { steps: 6 });
      await page.waitForTimeout(70);
      assert.equal(await label.innerText(), ko ? "높음" : "High");
      assert.equal(await range.getAttribute("aria-valuetext"), await label.innerText());
      const pointerCommit = commit();
      await page.mouse.up();
      await pointerCommit;
      assert.equal(selections[2].reasoning_effort, "high");
      assert.equal(selections[2].expected_config_id, "revision-2");
      await page.mouse.move(1, 1);
      await page.waitForTimeout(250);
      if (process.argv[3])
        await menu.screenshot({
          path: join(process.argv[3], "popover-" + (ko ? "" : "dark-") + width + ".png"),
        });
    } else assert.equal(await range.count(), 0);
    await fit();
    assert(
      await menu.evaluate((el) => {
        const b = el.getBoundingClientRect();
        return (
          b.left >= 0 &&
          b.right <= innerWidth &&
          b.top >= 0 &&
          b.bottom <= innerHeight &&
          el.scrollHeight <= el.clientHeight + 1 &&
          [
            el,
            ...el.querySelectorAll(
              ".agent-model-search,.agent-model-list,.agent-effort-bar,.agent-model-footer",
            ),
          ].every((n) => n.scrollWidth <= n.clientWidth + 1)
        );
      }),
      "popover overflow",
    );
    await page.keyboard.press("Escape");
    if (desktop) await button.getByText(ko ? /높음/ : /High/).waitFor();
    await page.reload();
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page
      .locator(".nav-quick-item:visible")
      .getByText(ko ? "AI 에이전트" : "AI agent", { exact: true })
      .click();
    await button.getByText(/GPT-6\.3-Astra/).waitFor();
    await l(".agent-scope-select:visible").selectOption("chat");
    await send();
    await page.waitForTimeout(200);
    assert.equal(runs.at(-1).engine, "llm");
    assert.equal(runs.at(-1).expected_config_id, state.config_id);
    assert.equal(runs.at(-1).model, "gpt-6.3-astra");
    assert.equal(runs.at(-1).reasoning_effort, desktop ? "high" : null);
    await button.click();
    await menu.getByText("GPT-6.2-Sol", { exact: true }).click();
    await button.getByText(/GPT-6\.2-Sol/).waitFor();
    assert.equal(selections.at(-1).reasoning_effort, null);
    await fit();
    await button.click();
    await menu.getByText(ko ? "선택 해제" : "Clear selection").click();
    await button.getByText(none, { exact: true }).waitFor();
    assert.equal(selections.at(-1).model, "");
    assert.equal(writes.length, 1);
    // Add a second compatible provider with name, URL and key fields.
    if (!(await manage.isVisible())) await button.click();
    await manage.click();
    await form.waitFor();
    const addCompatible = form.locator(".agent-provider-add button");
    await addCompatible.click();
    await editor.waitFor();
    const configBeforeCustom = state.config_id;
    assert.equal(await editor.locator("input[type=url]").count(), 1);
    assert.equal(await editor.locator("input[type=password]").count(), 1);
    await editor.locator('input[type="text"]').fill("Team");
    await editor.locator('input[type="url"]').fill("https://team.invalid/v1");
    await editor.locator('input[type="password"]').fill("team-key");
    await form.locator("button[type=submit]").click();
    await form.locator(".agent-provider-row").filter({ hasText: "Team" }).waitFor();
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], {
      kind: "custom",
      name: "Team",
      base_url: "https://team.invalid/v1",
      api_key: "team-key",
      expected_config_id: configBeforeCustom,
    });
    const teamRow = form.locator(".agent-provider-row").filter({ hasText: "Team" });
    const teamProvider = state.providers.find((p) => p.name === "Team");
    await teamRow.getByText(removeLabel, { exact: true }).click();
    await teamRow.waitFor({ state: "hidden" });
    assert.equal(writes.length, 3);
    assert.deepEqual(writes[2], {
      remove: true,
      provider_id: teamProvider.provider_id,
      expected_provider_rev: teamProvider.provider_rev,
      expected_config_id: configBeforeCustom,
    });
    const openaiProvider = state.providers[0];
    await openaiRow.getByText(removeLabel, { exact: true }).click();
    await form.locator(".agent-provider-row").filter({ hasText: "OpenAI" }).getByText(connect, { exact: true }).waitFor();
    assert.equal(writes.length, 4);
    assert.deepEqual(writes[3], {
      remove: true,
      provider_id: openaiProvider.provider_id,
      expected_provider_rev: openaiProvider.provider_rev,
      expected_config_id: configBeforeCustom,
    });
    await page.keyboard.press("Escape");
    await button.getByText(none, { exact: true }).waitFor();
    if (!desktop) assert.equal(desktopRequests, 0);
    assert.equal(runs.length, 1);
    assert.deepEqual(errors, []);
    console.log("PASS", width, ko, role);
  } catch (e) {
    console.log(
      "FAIL",
      width,
      ko,
      role,
      e.stack.slice(0, 1200),
      errors,
      (await page.locator("body").innerText()).slice(-340),
    );
    process.exitCode = 1;
  } finally {
    await page.close();
  }
}
async function checkDisconnect(width, ko, scenario) {
  const page = await browser.newPage({
    locale: ko ? "ko-KR" : "en-US",
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  await page.addInitScript(() => localStorage.setItem("wiki-theme", "light"));
  page.setDefaultTimeout(9000);
  const errors = [];
  const nav = navigationFixture();
  page.on("pageerror", (e) => errors.push(e.message));
  let registered = scenario !== "pre-register-disconnect";
  let bridge = { running: true, connected: true, pending: false };
  let statusFails = false;
  let settingsWrites = 0;
  let logoutCalls = 0;
  let statusCallsAfterLogout = 0;
  let sawLogout = false;
  const codexProvider = {
    provider_id: "p-codex",
    kind: "codex",
    name: "ChatGPT",
    base_url: "codex://desktop",
    has_api_key: false,
    provider_rev: "rev-1",
    updated_at: "2026-12-28T00:00:00Z",
  };
  await page.route("**/*", async (route) => {
    const req = route.request();
    const u = new URL(req.url());
    const k = u.pathname.slice(4);
    if (u.pathname === "/") return route.fulfill({ path: "app/static/index.html" });
    if (u.pathname.startsWith("/static/")) {
      const f = join(process.argv[2], basename(u.pathname));
      return route.fulfill({ path: existsSync(f) ? f : join("app", u.pathname) });
    }
    if (k === "/session")
      return route.fulfill({
        json: {
          csrf: "fixture",
          workspace_id: "w",
          role: "owner",
          user: { id: "u1", username: "owner", display_name: "Owner", is_admin: true },
        },
      });
    if (k === "/workspaces") return route.fulfill({ json: [{ id: "w", role: "owner", name: "Work" }] });
    if (k === "/notes") return route.fulfill({ json: [] });
    if (k === "/graph") return route.fulfill({ json: { nodes: [], edges: [] } });
    if (k === "/status") return route.fulfill({ json: { jobs: [], indexed: 0, total: 0 } });
    if (k === "/organization/settings") return route.fulfill({ json: { enabled: false } });
    if (k === "/setup/status") return route.fulfill({ json: { enabled: false } });
    if (k === "/workspace/me/navigation") return nav.serve(route);
    if (k === "/agent/sessions") return route.fulfill({ json: { sessions: [] } });
    if (k === "/agent/models") return route.fulfill({ status: 502, json: { detail: "catalog_unavailable" } });
    if (k === "/agent/settings") {
      if (req.method() === "POST") {
        settingsWrites++;
        return route.fulfill({ status: 502, json: { detail: "catalog_unavailable" } });
      }
      return route.fulfill({
        json: {
          enabled: registered,
          config_id: registered ? "cfg-1" : null,
          provider_id: registered ? "p-codex" : null,
          model: registered ? "gpt-5" : "",
          reasoning_effort: null,
          providers: registered ? [codexProvider] : [],
        },
      });
    }
    if (k === "/agent/desktop-status") {
      if (sawLogout) statusCallsAfterLogout++;
      if (statusFails) return route.fulfill({ status: 503, json: { detail: "bridge_down" } });
      return route.fulfill({ json: bridge });
    }
    if (k === "/agent/desktop-oauth" && JSON.parse(req.postData() || "{}").action === "logout") {
      logoutCalls++;
      sawLogout = true;
      if (scenario === "revoke-error") {
        bridge = { running: true, connected: false, pending: false, error: "revoke" };
        return route.fulfill({ json: bridge });
      }
      if (scenario === "transport-error-still-connected") {
        bridge = { running: true, connected: true, pending: false };
        return route.fulfill({ status: 502, json: { detail: "bridge_transport" } });
      }
      if (scenario === "transport-error-unknown") {
        statusFails = true;
        return route.fulfill({ status: 502, json: { detail: "bridge_transport" } });
      }
      if (scenario === "transport-error-revoke") {
        bridge = { running: true, connected: false, pending: false, error: "revoke" };
        return route.fulfill({ status: 502, json: { detail: "bridge_transport" } });
      }
      registered = false;
      bridge = { running: true, connected: false, pending: false };
      return route.fulfill({ json: bridge });
    }
    return route.fulfill({ json: [] });
  });
  try {
    await page.goto("https://example.invalid/?workspace=w");
    if (width === 390) await page.locator("[data-sidebar-toggle=true]:visible").click();
    await page.locator(`${width === 390 ? ".drawer" : "#side"} .account:visible`).first().click();
    await page.locator('.pop.account-menu [role="menuitem"]').filter({ hasText: ko ? "설정" : "Settings" }).click();
    await page.locator(".settings-dlg").waitFor();
    await page.getByRole("tab", { name: ko ? "AI 에이전트" : "AI agent" }).click();
    const codexRow = page.locator(".agent-provider-row").filter({ hasText: "ChatGPT" }).first();
    const disconnectBtn = codexRow.getByRole("button", { name: ko ? "ChatGPT 연결 해제" : "Disconnect ChatGPT" });
    await disconnectBtn.waitFor();
    if (scenario === "pre-register-disconnect") {
      const regBtn = codexRow.getByRole("button", { name: ko ? "에이전트 등록" : "Register agent" });
      await regBtn.waitFor();
      const failReg = page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/agent/settings");
      await regBtn.click();
      assert.equal((await failReg).status(), 502);
      assert.equal(settingsWrites, 1);
    }
    const writesBeforeDisconnect = settingsWrites;
    const postLogoutRefresh =
      scenario === "revoke-error" || scenario === "logout-ok" || scenario === "pre-register-disconnect"
        ? page.waitForResponse((r) => r.request().method() === "GET" && new URL(r.url()).pathname === "/api/agent/settings")
        : null;
    await disconnectBtn.click();
    if (postLogoutRefresh) {
      assert.equal((await postLogoutRefresh).status(), 200);
      const connectName = ko ? "연결" : "Connect";
      await page.waitForFunction((label) => {
        const row = [...document.querySelectorAll(".agent-provider-row")].find((r) => r.textContent.includes("ChatGPT"));
        const btn = row && [...row.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
        return Boolean(btn && !btn.disabled);
      }, connectName);
    }
    if (scenario === "revoke-error" || scenario === "transport-error-revoke") {
      await page.getByText(ko ? "PC에서 로그아웃했습니다. ChatGPT 설정에서 앱 권한을 해제하세요." : "Signed out locally. Revoke access in ChatGPT settings.", { exact: true }).waitFor();
      assert.equal(await codexRow.count(), 1);
      await codexRow.getByRole("button", { name: ko ? "수정" : "Edit", exact: true }).waitFor();
      assert.equal(settingsWrites, writesBeforeDisconnect);
    } else if (scenario === "transport-error-still-connected") {
      await page.getByText(ko ? "Codex 호출에 실패했습니다. 로그인과 구독 사용 한도를 확인하세요." : "Check your Codex sign-in and usage limits.", { exact: true }).waitFor();
      await codexRow.getByText(ko ? "ChatGPT 연결됨" : "ChatGPT connected", { exact: true }).waitFor();
      await disconnectBtn.waitFor();
      assert(statusCallsAfterLogout >= 1);
    } else if (scenario === "transport-error-unknown") {
      await page.getByText(ko ? "Codex 호출에 실패했습니다. 로그인과 구독 사용 한도를 확인하세요." : "Check your Codex sign-in and usage limits.", { exact: true }).waitFor();
      assert(statusCallsAfterLogout >= 1);
      await codexRow.getByText("…", { exact: true }).waitFor();
      assert.equal(await codexRow.getByText(ko ? "미연결" : "Not connected", { exact: true }).count(), 0);
    } else {
      const connectBtn = codexRow.getByRole("button", { name: ko ? "연결" : "Connect", exact: true });
      await connectBtn.waitFor();
      assert.equal(await connectBtn.isEnabled(), true);
      await codexRow.getByText(ko ? "미연결" : "Not connected", { exact: true }).waitFor();
      assert.equal(await codexRow.getByRole("button", { name: ko ? "수정" : "Edit", exact: true }).count(), 0);
      assert.equal(await disconnectBtn.count(), 0);
      if (scenario === "pre-register-disconnect") assert.equal(settingsWrites, writesBeforeDisconnect);
    }
    assert.equal(logoutCalls, 1);
    assert.deepEqual(errors, []);
    console.log("PASS", width, ko ? "ko" : "en", scenario);
  } finally {
    await page.close();
  }
}
try {
  for (const width of [1280, 390]) {
    for (const ko of [false, true]) await Promise.all([true, false].map((d) => check(width, ko, d)));
    await check(width, false, false, true);
    for (const ko of [false, true]) {
      for (const scenario of ["pre-register-disconnect", "revoke-error", "transport-error-revoke", "transport-error-still-connected", "transport-error-unknown", "logout-ok"]) {
        await checkDisconnect(width, ko, scenario);
      }
    }
  }
} finally {
  await browser.close();
}
