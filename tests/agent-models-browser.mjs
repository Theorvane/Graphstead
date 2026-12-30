import {chatFixture, heldAgentStream, appendHeldResult} from "./chat-fixture.mjs";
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
  for (const width of [1440, 390]) for (const ko of [false, true]) for (const theme of ["light", "dark"])
    await effortMatrixCheck(width, ko, theme);
  for (const width of [1440, 390]) for (const ko of [false, true]) for (const theme of ["light", "dark"])
    await heldModelsCheck(width, ko, theme);
} finally {
  await browser.close();
}


async function effortMatrixCheck(width, ko, theme) {
  const page = await browser.newPage({
    locale: ko ? "ko-KR" : "en-US",
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  await page.addInitScript((value) => localStorage.setItem("wiki-theme", value), theme);
  page.setDefaultTimeout(9000);
  const errors = [];
  const consoleErrors = [];
  const nav = navigationFixture();
  const chats = chatFixture();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  const provider = {
    provider_id: "p1",
    provider_rev: "r1",
    kind: "openai",
    name: "OpenAI",
    base_url: "https://api.openai.com/v1",
    has_api_key: true,
  };
  const items = [
    { id: "gpt-5.1", label: "GPT-5.1", efforts: ["low", "medium", "high"], default_effort: null },
    { id: "gpt-5.4-mini", label: "GPT-5.4-mini", efforts: ["low", "medium", "high", "xhigh"], default_effort: null },
    { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium", "high", "xhigh"], default_effort: null },
    { id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high", "xhigh", "max"], default_effort: null },
    { id: "gpt-5.4-pro", label: "GPT-5.4-Pro", efforts: ["medium", "high", "xhigh"], default_effort: null },
    { id: "plain", label: "Plain", efforts: [], default_effort: null },
  ];
  const emptyState = () => ({
    enabled: false,
    provider_id: null,
    config_id: null,
    base_url: "",
    model: "",
    has_api_key: false,
    reasoning_effort: null,
    providers: [],
  });
  let state = {
    enabled: true,
    provider_id: "p1",
    config_id: "cfg-0",
    base_url: provider.base_url,
    model: "gpt-5.1",
    reasoning_effort: "max",
    has_api_key: true,
    providers: [{ ...provider }],
  };
  let configSeq = 0;
  const selections = [];
  let selectionConflictDetail = "";
  let modelsFail = false;
  let groupError = "";
  let modelsGate = null;
  let settingsDelay = 0;
  let runConflict = null;
  let settingsGets = 0;
  const settingsCopy = () => ({ ...state, providers: state.providers.map((p) => ({ ...p })) });
  const groups = () =>
    state.enabled
      ? [
          {
            provider_id: "p1",
            provider_rev: "r1",
            name: "OpenAI",
            items,
            error: null,
          },
        ]
      : [];
  const data = {
    "/session": {
      csrf: "fixture",
      workspace_id: "w",
      role: "owner",
      user: { id: "admin", display_name: "User", is_admin: true },
    },
    "/workspaces": [{ id: "w", role: "owner", name: "Alpha" }],
    "/notes": [],
    "/graph": { nodes: [], edges: [] },
    "/status": { jobs: [], indexed: 0, total: 0 },
    "/organization/settings": { enabled: false },
    "/setup/status": { enabled: false },
    "/agent/desktop-status": { running: true, connected: true, pending: false },
  };
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const k = path.slice(4);
    if (k.startsWith("/agent/sessions")) return chats.serve(route);
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const f = join(process.argv[2], basename(path));
      return route.fulfill({ path: existsSync(f) ? f : join("app", path) });
    }
    if (k === "/workspace/me/navigation") return nav.serve(route);
    if (k === "/agent/settings" && req.method() === "GET") {
      settingsGets++;
      if (settingsDelay > 0) {
        const delay = settingsDelay;
        settingsDelay = 0;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      return route.fulfill({ json: settingsCopy() });
    }
    if (k === "/agent/models") {
      if (modelsGate) await modelsGate.promise;
      if (modelsFail) return route.fulfill({ status: 503, json: { detail: "offline" } });
      return route.fulfill({
        json: {
          config_id: state.config_id,
          groups: groups().map((g) =>
            groupError ? { ...g, items: [], error: groupError } : g,
          ),
        },
      });
    }
    if (k === "/agent/selection" && req.method() === "PUT") {
      const body = req.postDataJSON();
      selections.push(body);
      const activeProvider = state.providers.find((p) => p.provider_id === body.provider_id);
      if (
        !state.enabled ||
        body.expected_config_id !== state.config_id ||
        !activeProvider ||
        body.expected_provider_rev !== activeProvider.provider_rev
      )
        return route.fulfill({ status: 409, json: { detail: "agent_settings_changed" } });
      if (selectionConflictDetail) {
        const detail = selectionConflictDetail;
        selectionConflictDetail = "";
        return route.fulfill({ status: 409, json: { detail } });
      }
      const item = items.find((it) => it.id === body.model);
      if (body.model && !item)
        return route.fulfill({ status: 409, json: { detail: "Selected model is unavailable" } });
      if (body.reasoning_effort !== null && (!item || !item.efforts.includes(body.reasoning_effort)))
        return route.fulfill({ status: 409, json: { detail: "Selected reasoning effort is unavailable" } });
      state = {
        ...state,
        provider_id: "p1",
        base_url: provider.base_url,
        has_api_key: true,
        model: body.model,
        reasoning_effort: body.reasoning_effort,
        config_id: "cfg-" + ++configSeq,
      };
      return route.fulfill({ json: settingsCopy() });
    }
    if (k === "/agent/run") {
      if (runConflict) {
        const conflict = runConflict;
        runConflict = null;
        if (conflict.fresh) state = conflict.fresh;
        if (conflict.settingsDelay) settingsDelay = conflict.settingsDelay;
        return route.fulfill({ status: 409, json: { detail: conflict.detail } });
      }
      const body = req.postDataJSON();
      const appended = chats.append(body, "reply");
      return route.fulfill({
        json: {
          ...appended,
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
    return route.fulfill({ json: data[k] ?? [] });
  });
  const l = (selector) => page.locator(selector).first();
  const menu = page.locator(".agent-model-menu:visible").first();
  const trigger = () => l(".agent-composer-model:visible");
  const copy = {
    stale: ko
      ? "저장된 추론 강도를 이 모델에서 더 이상 지원하지 않습니다."
      : "The saved reasoning effort is no longer supported by this model.",
    reset: ko ? "자동으로 초기화" : "Reset to Auto",
    auto: ko ? "자동" : "Automatic",
    loading: ko ? "추론 강도 선택지를 불러오는 중…" : "Loading reasoning effort options…",
    discovery: ko
      ? "추론 강도 선택지를 불러오지 못했습니다. 모델 목록을 새로고침하세요."
      : "Could not load reasoning effort options. Refresh the model list.",
    noModel: ko
      ? "추론 강도를 선택하려면 모델을 먼저 고르세요."
      : "Select a model to choose reasoning effort.",
    modelMissing: ko
      ? "저장된 모델이 이 제공자의 목록에 없습니다. 다른 모델을 선택하세요."
      : "The saved model is not available from this provider. Choose another model.",
    unavailable: ko
      ? "이 모델은 추론 강도 선택을 지원하지 않습니다"
      : "This model does not advertise reasoning effort options",
    selectedEffort: ko
      ? "선택한 추론 강도를 더 이상 사용할 수 없습니다. 다른 추론 강도를 선택하세요."
      : "The selected reasoning effort is no longer available. Choose another effort.",
    selectedModel: ko
      ? "선택한 모델을 더 이상 사용할 수 없습니다. 다른 모델을 선택하세요."
      : "The selected model is no longer available. Choose another model.",
    medium: ko ? "보통" : "Medium",
    timeout: ko ? "모델 응답 시간이 초과되었습니다." : "Model request timed out.",
    noModels: ko ? "연결된 모델 없음" : "No connected models",
  };
  const openAgent = async () => {
    await page.goto("https://example.invalid/");
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page
      .locator(".nav-quick-item:visible")
      .getByText(ko ? "AI 에이전트" : "AI agent", { exact: true })
      .click();
    await trigger().waitFor();
  };
  const openMenu = async () => {
    if ((await page.locator(".agent-model-menu:visible").count()) === 0) await trigger().click();
    await menu.waitFor();
  };
  const closeMenu = async () => {
    if ((await page.locator(".agent-model-menu:visible").count()) > 0) {
      await page.keyboard.press("Escape");
      await page.locator(".agent-model-menu:visible").waitFor({ state: "hidden" });
    }
  };
  const putSelection = async (action) => {
    const response = page.waitForResponse(
      (r) => r.url().endsWith("/api/agent/selection") && r.request().method() === "PUT",
    );
    await action();
    const res = await response;
    await page.waitForTimeout(30);
    return res;
  };
  const ensureLayout = async (layout) => {
    const panel = page.locator(`.agent-panel.agent-${layout}:visible`).first();
    if ((await panel.count()) === 0) {
      await l(".agent-panel:visible .chat-resize").click();
      await panel.waitFor();
    }
    return panel;
  };
  const focusRange = async (range) => {
    for (let attempt = 0; attempt < 8; attempt++) {
      await range.focus();
      await page.waitForTimeout(45);
      if (await range.evaluate((el) => document.activeElement === el)) {
        await page.waitForTimeout(60);
        if (await range.evaluate((el) => document.activeElement === el)) return;
      }
    }
    assert.equal(await range.evaluate((el) => document.activeElement === el), true, "range focused");
  };
  const checkGeometry = async (panel) => {
    const geometry = await page.evaluate(() => {
      const menuEl = document.querySelector(".agent-model-menu");
      const panelEl = document.querySelector(".agent-panel:not([hidden])");
      const menuRect = menuEl?.getBoundingClientRect();
      const panelRect = panelEl?.getBoundingClientRect();
      const children = menuEl
        ? [...menuEl.querySelectorAll(".agent-model-search,.agent-model-list,.agent-effort-bar,.agent-effort-hint,.agent-effort-stale,.agent-model-footer")]
        : [];
      return {
        docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
        panelOverflow: panelEl ? panelEl.scrollWidth > panelEl.clientWidth + 1 : false,
        menuOverflow: menuEl ? menuEl.scrollWidth > menuEl.clientWidth + 1 : false,
        menuInViewport:
          !menuRect ||
          (menuRect.left >= -1 &&
            menuRect.right <= innerWidth + 1 &&
            menuRect.top >= -1 &&
            menuRect.bottom <= innerHeight + 1),
        childOverflow: children.some((el) => el.scrollWidth > el.clientWidth + 1),
        panelInViewport:
          !panelRect || (panelRect.left >= -1 && panelRect.right <= innerWidth + 1),
      };
    });
    assert.equal(geometry.docOverflow, false, "document horizontal overflow");
    assert.equal(geometry.panelOverflow, false, "panel horizontal overflow");
    assert.equal(geometry.menuOverflow, false, "menu horizontal overflow");
    assert.equal(geometry.menuInViewport, true, "menu within viewport");
    assert.equal(geometry.childOverflow, false, "menu child overflow");
    assert.equal(geometry.panelInViewport, true, "panel within viewport");
  };
  try {
    // Initial stale effort with a loaded model that does have effort options.
    await openAgent();
    await ensureLayout("full");
    await openMenu();
    await menu.locator(".agent-model-row").first().waitFor();
    await menu.locator(".agent-effort-stale").waitFor();
    assert.equal((await menu.locator(".agent-effort-stale").innerText()).includes(copy.stale), true);
    assert.equal((await menu.locator(".agent-effort-reset").innerText()).trim(), copy.reset);
    assert.equal(await menu.locator(".agent-effort-bar").count(), 0, "stale hides slider");
    assert.equal(await menu.locator(".agent-effort-label").count(), 0, "no Automatic while stale");
    assert.equal(await menu.locator(".agent-effort-hint").count(), 0);
    const triggerStaleText = await trigger().innerText();
    assert.ok(!/Automatic|자동|Max|최대/.test(triggerStaleText), "stale effort not shown as Auto/Max");
    await putSelection(() => menu.locator(".agent-effort-reset").click());
    assert.deepEqual(selections.at(-1), {
      expected_config_id: "cfg-0",
      provider_id: "p1",
      expected_provider_rev: "r1",
      model: "gpt-5.1",
      reasoning_effort: null,
    });
    assert.equal(state.reasoning_effort, null);
    await openMenu();
    await menu.locator(".agent-effort-stale").waitFor({ state: "hidden" });
    await menu.locator(".agent-effort-range:enabled").waitFor();
    assert.equal((await menu.locator(".agent-effort-label").innerText()).trim(), copy.auto);
    assert.equal(await menu.locator(".agent-effort-dot").count(), 4, "GPT-5.1 stops incl Auto");
    // OpenAI effort tiers including Pro (no low).
    const tiers = [
      ["GPT-5.4-mini", 5],
      ["GPT-5.5", 5],
      ["GPT-5.4-Pro", 4],
      ["GPT-6.2-Sol", 6],
    ];
    for (const [label, dots] of tiers) {
      await openMenu();
      await menu.locator(".agent-model-row").filter({ hasText: label }).waitFor();
      await putSelection(() => menu.locator(".agent-model-row").filter({ hasText: label }).click());
      assert.equal(selections.at(-1).reasoning_effort, null);
      await trigger().getByText(label, { exact: false }).first().waitFor();
      await openMenu();
      await menu.locator(".agent-effort-range:enabled").waitFor();
      await menu.locator(".agent-effort-dot").first().waitFor();
      assert.equal(await menu.locator(".agent-effort-dot").count(), dots, label + " stops");
      assert.equal((await menu.locator(".agent-effort-label").innerText()).trim(), copy.auto);
      if (label === "GPT-5.4-Pro") {
        const range = menu.locator(".agent-effort-range");
        await focusRange(range);
        await putSelection(() => page.keyboard.press("ArrowRight"));
        assert.equal(selections.at(-1).reasoning_effort, "medium", "Pro omits low");
        assert.equal((await menu.locator(".agent-effort-label").innerText()).trim(), copy.medium);
      }
      await checkGeometry(await ensureLayout("full"));
    }
    // PageUp/PageDown commit on the active slider (GPT-6.2-Sol, 6 stops).
    await openMenu();
    await menu.locator(".agent-effort-range:enabled").waitFor();
    const range = menu.locator(".agent-effort-range");
    await focusRange(range);
    await putSelection(() => page.keyboard.press("PageUp"));
    const upEffort = selections.at(-1).reasoning_effort;
    assert.ok(["low", "medium", "high", "xhigh", "max"].includes(upEffort), "PageUp commits an effort");
    assert.notEqual((await menu.locator(".agent-effort-label").innerText()).trim(), copy.auto);
    await menu.locator(".agent-effort-range:enabled").waitFor();
    await focusRange(range);
    await putSelection(() => page.keyboard.press("PageDown"));
    const downEffort = selections.at(-1).reasoning_effort;
    assert.ok(
      downEffort === null || ["low", "medium", "high", "xhigh", "max"].includes(downEffort),
      "PageDown commits an effort",
    );
    assert.notEqual(downEffort, upEffort, "PageDown changed committed effort");
    // Pointer cancellation reverts preview without saving.
    await menu.locator(".agent-effort-range:enabled").waitFor();
    const beforeCancel = selections.length;
    const originalLabel = (await menu.locator(".agent-effort-label").innerText()).trim();
    const currentIndex = Number(await range.inputValue());
    const maxIndex = Number(await range.getAttribute("max"));
    const box = await range.boundingBox();
    assert.ok(box && box.width > 0);
    const startX = box.x + box.width * (currentIndex > maxIndex / 2 ? 0.85 : 0.15);
    const endX = box.x + box.width * (currentIndex > maxIndex / 2 ? 0.1 : 0.9);
    await page.mouse.move(startX, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(endX, box.y + box.height / 2, { steps: 6 });
    await page.waitForTimeout(80);
    const previewLabel = (await menu.locator(".agent-effort-label").innerText()).trim();
    assert.notEqual(previewLabel, originalLabel, "pointer drag previews effort");
    await range.dispatchEvent("pointercancel", {
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      bubbles: true,
      cancelable: true,
    });
    await range.evaluate((el) => {
      try {
        el.releasePointerCapture?.(1);
      } catch {}
    });
    await page.mouse.move(1, 1);
    await page.mouse.up();
    await page.waitForTimeout(140);
    assert.equal(
      (await menu.locator(".agent-effort-label").innerText()).trim(),
      originalLabel,
      "pointer cancel reverts preview",
    );
    assert.equal(selections.length, beforeCancel, "pointer cancel does not save");
    await closeMenu();
    await checkGeometry(await ensureLayout("full"));
    // Side layout keeps the same effort UI and geometry.
    const sidePanel = await ensureLayout("side");
    await openMenu();
    await menu.locator(".agent-model-row").first().waitFor();
    await menu.locator(".agent-effort-range:enabled").waitFor();
    assert.equal(await menu.locator(".agent-effort-dot").count(), 6);
    await checkGeometry(sidePanel);
    await closeMenu();
    // Hidden-slider stale effort (loaded model with no effort options).
    state = {
      ...state,
      model: "plain",
      reasoning_effort: "high",
      config_id: "cfg-" + ++configSeq,
    };
    await openAgent();
    await openMenu();
    await menu.locator(".agent-effort-stale").waitFor();
    assert.equal(await menu.locator(".agent-effort-bar").count(), 0, "slider hidden for no options");
    assert.equal((await menu.locator(".agent-effort-hint").innerText()).trim(), copy.unavailable);
    if (width === 390) {
      const resetHeight = await menu
        .locator(".agent-effort-reset")
        .evaluate((el) => el.getBoundingClientRect().height);
      assert.ok(resetHeight >= 44 - 0.5, "mobile reset tap target");
    }
    await putSelection(() => menu.locator(".agent-effort-reset").click());
    assert.equal(selections.at(-1).reasoning_effort, null);
    assert.equal(selections.at(-1).model, "plain");
    await openMenu();
    await menu.locator(".agent-effort-stale").waitFor({ state: "hidden" });
    assert.equal((await menu.locator(".agent-effort-hint").innerText()).trim(), copy.unavailable);
    assert.equal(await menu.locator(".agent-effort-bar").count(), 0);
    await closeMenu();
    // Missing saved model state.
    state = { ...state, model: "removed-model", reasoning_effort: null, config_id: "cfg-" + ++configSeq };
    await openAgent();
    await openMenu();
    await menu.locator(".agent-effort-hint").filter({ hasText: copy.modelMissing }).waitFor();
    assert.equal((await menu.locator(".agent-effort-hint").innerText()).trim(), copy.modelMissing);
    assert.equal(await menu.locator(".agent-effort-bar").count(), 0);
    assert.equal(await menu.locator(".agent-effort-stale").count(), 0);
    await closeMenu();
    // Loading state (held model discovery).
    state = { ...state, model: "gpt-5.1", reasoning_effort: null, config_id: "cfg-" + ++configSeq };
    let releaseModels;
    modelsGate = { promise: new Promise((resolve) => { releaseModels = resolve; }) };
    await openAgent();
    await openMenu();
    await menu.locator(".agent-effort-hint").filter({ hasText: copy.loading }).waitFor();
    assert.equal((await menu.locator(".agent-effort-hint").innerText()).trim(), copy.loading);
    assert.equal(await menu.locator(".agent-effort-bar").count(), 0);
    releaseModels();
    modelsGate = null;
    await menu.locator(".agent-model-row").first().waitFor();
    await menu.locator(".agent-effort-range:enabled").waitFor();
    await menu.locator(".agent-effort-hint").waitFor({ state: "hidden" });
    assert.equal(await menu.locator(".agent-effort-dot").count(), 4);
    await closeMenu();
    // Discovery failure state.
    modelsFail = true;
    await openAgent();
    await openMenu();
    await menu.locator(".agent-effort-hint").filter({ hasText: copy.discovery }).waitFor();
    assert.equal((await menu.locator(".agent-effort-hint").innerText()).trim(), copy.discovery);
    assert.equal(await menu.locator(".agent-effort-bar").count(), 0);
    assert.equal(await menu.locator(".agent-effort-stale").count(), 0);
    modelsFail = false;
    await closeMenu();
    // Per-provider discovery failure (HTTP 200 with group error) is not a missing model.
    groupError = "timeout";
    state = {
      ...state,
      model: "gpt-5.1",
      reasoning_effort: null,
      config_id: "cfg-" + ++configSeq,
    };
    await openAgent();
    await openMenu();
    await menu.locator(".agent-effort-hint").filter({ hasText: copy.timeout }).waitFor();
    assert.equal((await menu.locator(".agent-effort-hint").innerText()).trim(), copy.timeout);
    assert.equal((await menu.innerText()).includes(copy.noModels), false);
    assert.equal((await menu.innerText()).includes(copy.modelMissing), false);
    await closeMenu();
    groupError = "";
    // No model selected.
    state = { ...state, model: "", reasoning_effort: null, config_id: "cfg-" + ++configSeq };
    await openAgent();
    await openMenu();
    await menu.locator(".agent-effort-hint").filter({ hasText: copy.noModel }).waitFor();
    assert.equal((await menu.locator(".agent-effort-hint").innerText()).trim(), copy.noModel);
    assert.equal(await menu.locator(".agent-effort-bar").count(), 0);
    await closeMenu();
    // Selection 409 maps to a localized error and refreshes settings.
    state = { ...state, model: "gpt-5.1", reasoning_effort: null, config_id: "cfg-" + ++configSeq };
    await openAgent();
    await openMenu();
    await menu.locator(".agent-effort-range:enabled").waitFor();
    selectionConflictDetail = "Selected reasoning effort is unavailable";
    const getsBeforeSelectionConflict = settingsGets;
    const conflictRange = menu.locator(".agent-effort-range");
    await focusRange(conflictRange);
    const conflictResp = page.waitForResponse(
      (r) => r.url().endsWith("/api/agent/selection") && r.request().method() === "PUT",
    );
    await page.keyboard.press("ArrowRight");
    assert.equal((await conflictResp).status(), 409);
    await menu.locator(".agent-model-status").filter({ hasText: copy.selectedEffort }).waitFor();
    await page.waitForTimeout(120);
    assert.ok(settingsGets > getsBeforeSelectionConflict, "selection 409 refreshes settings");
    await menu.locator(".agent-effort-range:enabled").waitFor();
    await conflictRange.evaluate((el) => el.blur());
    await focusRange(conflictRange);
    await putSelection(() => page.keyboard.press("ArrowRight"));
    assert.equal(selections.at(-1).reasoning_effort, "low");
    await closeMenu();
    // Run 409 maps to a localized error and applies settings refresh after pending cleared.
    const freshState = {
      ...state,
      model: "gpt-6.2-sol",
      reasoning_effort: null,
      config_id: "cfg-" + ++configSeq,
    };
    state = { ...state, model: "gpt-5.5", reasoning_effort: null, config_id: "cfg-" + ++configSeq };
    await openAgent();
    runConflict = {
      detail: "Selected model is unavailable",
      fresh: freshState,
      settingsDelay: 140,
    };
    await l(".agent-composer-input:visible").fill("conflict please");
    await l(".agent-send-btn:visible").click();
    await page.locator(".chat-error").filter({ hasText: copy.selectedModel }).waitFor();
    await trigger().getByText("GPT-6.2-Sol", { exact: false }).waitFor();
    await page.waitForTimeout(160);
    assert.equal(state.model, "gpt-6.2-sol");
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true);
    await checkGeometry(await ensureLayout("full"));
    // Stale low on Pro -> reset Auto -> definitive run 409 clears pending and allows a corrected run.
    state = {
      ...state,
      model: "gpt-5.4-pro",
      reasoning_effort: "low",
      config_id: "cfg-" + ++configSeq,
    };
    await openAgent();
    await openMenu();
    await menu.locator(".agent-effort-stale").waitFor();
    assert.equal(await menu.locator(".agent-effort-bar").count(), 0);
    const proConfigId = state.config_id;
    const selectionCountBeforeReset = selections.length;
    await putSelection(() => menu.locator(".agent-effort-reset").click());
    assert.equal(selections.length, selectionCountBeforeReset + 1);
    assert.deepEqual(selections.at(-1), {
      expected_config_id: proConfigId,
      provider_id: "p1",
      expected_provider_rev: "r1",
      model: "gpt-5.4-pro",
      reasoning_effort: null,
    });
    assert.equal(state.reasoning_effort, null);
    await closeMenu();
    const freshConflictState = {
      ...state,
      model: "gpt-6.2-sol",
      reasoning_effort: null,
      config_id: "cfg-" + ++configSeq,
    };
    runConflict = {
      detail: "Selected reasoning effort is unavailable",
      fresh: freshConflictState,
      settingsDelay: 520,
    };
    await l(".agent-composer-input:visible").fill("effort conflict please");
    await l(".agent-send-btn:visible").click();
    await page.locator(".chat-error").filter({ hasText: copy.selectedEffort }).waitFor();
    await page.locator(".chat-pending-recovery").waitFor({ state: "hidden" });
    await trigger().getByText("GPT-6.2-Sol", { exact: false }).waitFor();
    assert.equal(await trigger().isDisabled(), false, "model picker enabled after definitive 409");
    assert.equal(await page.locator(".chat-error").filter({ hasText: copy.selectedEffort }).count(), 1);
    await openMenu();
    await menu.locator(".agent-model-row").filter({ hasText: "GPT-5.5" }).waitFor();
    await putSelection(() => menu.locator(".agent-model-row").filter({ hasText: "GPT-5.5" }).click());
    assert.equal(selections.at(-1).model, "gpt-5.5");
    await closeMenu();
    await l(".agent-composer-input:visible").fill("corrected run");
    const correctedRun = page.waitForResponse(
      (r) => r.url().endsWith("/api/agent/run") && r.request().method() === "POST" && r.status() === 200,
    );
    await l(".agent-send-btn:visible").click();
    assert.equal((await correctedRun).status(), 200);
    await page.getByText("reply", { exact: true }).first().waitFor();
    assert.deepEqual(errors, [], "page errors");
    const unexpectedConsole = consoleErrors.filter(
      (text) => !/Failed to load resource: the server responded with a status of (503|409)/.test(text),
    );
    assert.deepEqual(unexpectedConsole, [], "console errors");
    console.log("PASS effort", width, ko ? "ko" : "en", theme);
  } catch (e) {
    console.error(
      "FAIL effort",
      width,
      ko ? "ko" : "en",
      theme,
      e.stack.slice(0, 1600),
      errors,
      consoleErrors,
      (await page.locator("body").innerText()).slice(-900),
    );
    process.exitCode = 1;
  } finally {
    await page.close();
  }
}


async function heldModelsCheck(width, ko, theme) {
  const page = await browser.newPage({
    locale: ko ? "ko-KR" : "en-US",
    viewport: { width, height: width === 390 ? 844 : 900 },
  });
  await page.addInitScript((value) => localStorage.setItem("wiki-theme", value), theme);
  page.setDefaultTimeout(9000);
  const errors = [];
  const consoleErrors = [];
  const nav = navigationFixture();
  const chats = chatFixture();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  const provider = {
    provider_id: "p1",
    provider_rev: "r1",
    kind: "openai",
    name: "OpenAI",
    base_url: "https://api.openai.com/v1",
    has_api_key: true,
  };
  const items = [
    { id: "gpt-5.1", label: "GPT-5.1", efforts: ["low", "medium", "high"], default_effort: null },
    {
      id: "gpt-5.4-pro",
      label: "GPT-5.4-Pro",
      efforts: ["medium", "high", "xhigh"],
      default_effort: null,
    },
    { id: "gpt-5.5", label: "GPT-5.5", efforts: ["low", "medium", "high", "xhigh"], default_effort: null },
  ];
  let configSeq = 0;
  let state = {
    enabled: true,
    provider_id: "p1",
    config_id: "cfg-0",
    base_url: provider.base_url,
    model: "gpt-5.4-pro",
    reasoning_effort: "high",
    has_api_key: true,
    providers: [{ ...provider }],
  };
  const settingsCopy = () => ({ ...state, providers: state.providers.map((p) => ({ ...p })) });
  let settingsGets = 0;
  let selections = [];
  const data = {
    "/session": {
      csrf: "fixture",
      workspace_id: "w",
      role: "owner",
      user: { id: "admin", display_name: "User", is_admin: true },
    },
    "/workspaces": [{ id: "w", role: "owner", name: "Alpha" }],
    "/notes": [],
    "/graph": { nodes: [], edges: [] },
    "/status": { jobs: [], indexed: 0, total: 0 },
    "/organization/settings": { enabled: false },
    "/setup/status": { enabled: false },
    "/agent/desktop-status": { running: true, connected: true, pending: false },
  };
  const held = await heldAgentStream(page);
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const k = path.slice(4);
    if (k.startsWith("/agent/sessions")) return chats.serve(route);
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const f = join(process.argv[2], basename(path));
      return route.fulfill({ path: existsSync(f) ? f : join("app", path) });
    }
    if (k === "/workspace/me/navigation") return nav.serve(route);
    if (k === "/agent/settings" && req.method() === "GET") {
      settingsGets += 1;
      return route.fulfill({ json: settingsCopy() });
    }
    if (k === "/agent/models") {
      return route.fulfill({
        json: {
          config_id: state.config_id,
          groups: [
            {
              provider_id: "p1",
              provider_rev: "r1",
              name: "OpenAI",
              items,
              error: null,
            },
          ],
        },
      });
    }
    if (k === "/agent/selection" && req.method() === "PUT") {
      const body = req.postDataJSON();
      selections.push(body);
      const activeProvider = state.providers.find((p) => p.provider_id === body.provider_id);
      if (
        !state.enabled ||
        body.expected_config_id !== state.config_id ||
        !activeProvider ||
        body.expected_provider_rev !== activeProvider.provider_rev
      ) {
        return route.fulfill({ status: 409, json: { detail: "agent_settings_changed" } });
      }
      state = {
        ...state,
        provider_id: "p1",
        model: body.model,
        reasoning_effort: body.reasoning_effort,
        config_id: "cfg-" + ++configSeq,
      };
      return route.fulfill({ json: settingsCopy() });
    }
    return route.fulfill({ json: data[k] ?? [] });
  });
  const l = (selector) => page.locator(selector).first();
  const rec = (value) => JSON.stringify(value) + "\n";
  const copy = {
    selectedEffort: ko
      ? "선택한 추론 강도를 더 이상 사용할 수 없습니다. 다른 추론 강도를 선택하세요."
      : "The selected reasoning effort is no longer available. Choose another effort.",
    unavailable: ko
      ? "대화 저장소에 연결할 수 없습니다. 잠시 후 다시 시도하세요."
      : "Chat storage is temporarily unavailable. Please try again.",
    working: ko ? "처리 중…" : "Working…",
    choosing: ko ? "분석 및 도구 선택 중…" : "Analyzing and choosing tools…",
    continuing: ko ? "응답 생성 또는 도구 선택 중…" : "Generating a response or choosing tools…",
    pendingRecovery: ko
      ? "이전 요청이 아직 확정되지 않았습니다."
      : "A previous request may not be confirmed yet.",
  };
  const openAgent = async () => {
    await page.goto("https://example.invalid/");
    if (width === 390) await l("[data-sidebar-toggle=true]:visible").click();
    await page
      .locator(".nav-quick-item:visible")
      .getByText(ko ? "AI 에이전트" : "AI agent", { exact: true })
      .click();
    await l(".agent-composer-model:visible").getByText(/GPT-5\.4-Pro/).waitFor();
  };
  const ensureLayout = async (layout) => {
    const panel = page.locator(`.agent-panel.agent-${layout}:visible`).first();
    if ((await panel.count()) === 0) {
      await l(".agent-panel:visible .chat-resize").click();
      await panel.waitFor();
    }
    return panel;
  };
  try {
    await openAgent();
    await ensureLayout("full");
    // Streamed definitive 409 after a progress frame: clear marker, unlock picker, refresh settings.
    await l(".agent-composer-input:visible").fill("effort conflict stream");
    await l(".agent-send-btn:visible").click();
    await held.waitForCall(1);
    const body1 = JSON.parse(held.calls[0].body);
    assert.equal(body1.model, "gpt-5.4-pro");
    assert.equal(body1.reasoning_effort, "high");
    assert.equal(body1.expected_config_id, "cfg-0");
    const sessionId = body1.session_id;
    const pendingKey = `gs:chat:pending:v1:admin:w:${sessionId}`;
    await held.pushText(rec({ type: "status", stage: "choosing" }));
    await l('.agent-steps-box[data-live="true"]').waitFor();
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key) !== null, pendingKey), true);
    const getsBefore = settingsGets;
    configSeq = 1;
    state = { ...state, config_id: "cfg-1" };
    await held.pushText(
      rec({ type: "error", status: 409, detail: "Selected reasoning effort is unavailable" }),
    );
    await l(".chat-error").filter({ hasText: copy.selectedEffort }).waitFor();
    assert.equal(await page.locator(".agent-live-turn").count(), 0);
    assert.equal(await page.locator(".chat-pending-recovery").count(), 0, "no recovery banner");
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), pendingKey), null);
    assert.equal(await page.locator(".agent-composer-model:visible").isDisabled(), false, "picker unlocked");
    for (let attempt = 0; attempt < 30 && settingsGets <= getsBefore; attempt += 1) {
      await page.waitForTimeout(50);
    }
    assert.ok(settingsGets > getsBefore, "settings refreshed after streamed 409");
    assert.equal(held.calls.length, 1, "no automatic resubmission");
    // Docking to side keeps the error and unlocked picker usable.
    await ensureLayout("side");
    assert.equal(await page.locator(".chat-error").filter({ hasText: copy.selectedEffort }).count(), 1);
    await l(".agent-composer-model:visible").click();
    const menu = page.locator(".agent-model-menu:visible").first();
    await menu.locator(".agent-model-row").filter({ hasText: "GPT-5.5" }).waitFor();
    const selectionDone = page.waitForResponse(
      (r) => r.url().endsWith("/api/agent/selection") && r.request().method() === "PUT",
    );
    await menu.locator(".agent-model-row").filter({ hasText: "GPT-5.5" }).click();
    assert.equal((await selectionDone).status(), 200);
    assert.equal(selections.length, 1);
    assert.equal(selections[0].expected_config_id, "cfg-1");
    assert.equal(selections[0].model, "gpt-5.5");
    await menu.waitFor({ state: "hidden" });
    await l(".agent-composer-model:visible").getByText("GPT-5.5", { exact: false }).waitFor();
    await l(".agent-composer-input:visible").fill("corrected run");
    await l(".agent-send-btn:visible").click();
    await held.waitForCall(2);
    const body2 = JSON.parse(held.calls[1].body);
    assert.equal(body2.prompt, "corrected run");
    assert.equal(body2.model, "gpt-5.5");
    assert.equal(body2.expected_config_id, "cfg-2");
    assert.equal(body2.reasoning_effort, null);
    await held.pushText(rec({ type: "status", stage: "generating" }));
    const finalResult = appendHeldResult(chats, body2, {
      mode: "llm_rag",
      source_truncated: false,
      replace_allowed: false,
      action: "ask",
      answer: "reply",
      insertable_markdown: "reply",
      suggested_title: "",
      citations: [],
      suggested_links: [],
      tasks: [],
      steps: [],
    });
    await held.pushText(rec({ type: "done", result: finalResult }));
    await page.getByText("reply", { exact: true }).waitFor();
    assert.equal(held.calls.length, 2);
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), pendingKey), null);
    assert.equal(await page.locator(".agent-msg-assistant:not(.agent-live-turn)").count(), 1);

    // 429 retains the uncertain marker and recovery controls, and wipes the preview.
    await ensureLayout("side");
    await l(".agent-composer-input:visible").fill("rate limited turn");
    await l(".agent-send-btn:visible").click();
    await held.waitForCall(3);
    await held.pushText(rec({ type: "status", stage: "continuing" }));
    await l('.agent-steps-box[data-live="true"]').waitFor();
    await held.pushText(
      rec({
        type: "step_start",
        id: 1,
        step: { tool: "read_note", label: "Read note", kind: "read", status: "running", detail: "" },
      }),
    );
    await held.pushText(
      rec({
        type: "step_end",
        id: 1,
        step: {
          tool: "read_note",
          label: "Read note",
          kind: "read",
          status: "done",
          detail: "v1",
          duration_ms: 2,
          target: "Hidden preview target (v1)",
        },
      }),
    );
    await l(".agent-step-target").filter({ hasText: "Hidden preview target" }).waitFor();
    const body3 = JSON.parse(held.calls[2].body);
    const pending3 = `gs:chat:pending:v1:admin:w:${body3.session_id}`;
    await held.pushText(
      rec({ type: "error", status: 429, detail: "Agent busy. Try again later." }),
    );
    await l(".chat-pending-recovery:visible").waitFor();
    assert.equal(await page.locator(".agent-live-turn").count(), 0);
    assert.equal(
      await page.locator(".agent-stream").evaluate((el) => String(el.textContent || "").includes("Hidden preview target")),
      false,
      "hidden preview cleared after 429",
    );
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key) !== null, pending3), true);
    assert.equal(held.calls.length, 3, "no automatic retry after 429");
    assert.equal(await l(".agent-composer-model:visible").isDisabled(), true, "picker locked while pending");
    const discard429 = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/pending/discard"),
    );
    await l(".chat-pending-recovery:visible").locator("button").last().click();
    assert.equal((await discard429).status(), 200);
    await l(".chat-pending-recovery:visible").waitFor({ state: "hidden" });
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), pending3), null);

    // 503 also retains recovery and shows the localized storage error.
    await ensureLayout("full");
    await l(".agent-composer-input:visible").fill("service unavailable turn");
    await l(".agent-send-btn:visible").click();
    await held.waitForCall(4);
    await held.pushText(rec({ type: "status", stage: "searching" }));
    await l('.agent-steps-box[data-live="true"]').waitFor();
    const body4 = JSON.parse(held.calls[3].body);
    const pending4Key = `gs:chat:pending:v1:admin:w:${body4.session_id}`;
    await held.pushText(rec({ type: "error", status: 503, detail: "chat_unavailable" }));
    await l(".chat-error").filter({ hasText: copy.unavailable }).waitFor();
    await l(".chat-pending-recovery:visible").waitFor();
    assert.equal(await page.locator(".agent-live-turn").count(), 0);
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key) !== null, pending4Key), true);
    assert.equal(held.calls.length, 4, "no automatic retry after 503");
    assert.equal(await page.locator(".agent-msg-assistant:not(.agent-live-turn)").count(), 1);
    assert.equal(await page.locator(".agent-step-row").filter({ hasText: "Hidden preview target" }).count(), 0);
    const discard503 = page.waitForResponse(
      (r) => r.request().method() === "POST" && new URL(r.url()).pathname.endsWith("/pending/discard"),
    );
    await l(".chat-pending-recovery:visible").locator("button").last().click();
    assert.equal((await discard503).status(), 200);
    await l(".chat-pending-recovery:visible").waitFor({ state: "hidden" });
    assert.equal(await page.evaluate((key) => sessionStorage.getItem(key), pending4Key), null);
    assert.deepEqual(errors, [], "page errors");
    const unexpectedConsole = consoleErrors.filter(
      (text) => !/Failed to load resource: the server responded with a status of (409|429|503)/.test(text),
    );
    assert.deepEqual(unexpectedConsole, [], "console errors");
    console.log("PASS held models", width, ko ? "ko" : "en", theme);
  } catch (e) {
    console.error(
      "FAIL held models",
      width,
      ko ? "ko" : "en",
      theme,
      e.stack.slice(0, 1800),
      errors,
      consoleErrors,
      (await page.locator("body").innerText()).slice(-1000),
    );
    process.exitCode = 1;
  } finally {
    await page.close();
  }
}
