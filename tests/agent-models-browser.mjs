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
  await page.addInitScript(
    (dark) => localStorage.setItem("wiki-theme", dark ? "dark" : "light"),
    !ko,
  );
  page.setDefaultTimeout(9000);
  const errors = [],
    nav = navigationFixture(),
    role = desktop ? "owner" : "viewer",
    writes = [],
    selections = [],
    probes = [],
    runs = [];
  let desktopRequests = 0,
    probe = false,
    failList = true;
  const empty = {
    config_id: null,
    enabled: false,
    base_url: "",
    model: "",
    has_api_key: false,
    reasoning_effort: null,
  };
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
    "/agent/settings": empty,
    "/agent/desktop-status": { running: true, connected: true, pending: false },
  };
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("dialog", (d) => d.accept());
  const chats=chatFixture();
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
      body = post ? req.postDataJSON() : {};
    if (k === "/agent/selection") {
      const prev = data["/agent/settings"],
        input = req.postDataJSON();
      selections.push(input);
      if (req.method() !== "PUT" || input.expected_config_id !== prev.config_id)
        return route.fulfill({ status: 409, json: { detail: "stale" } });
      data["/agent/settings"] = {
        ...prev,
        model: input.model,
        reasoning_effort: input.reasoning_effort,
        config_id: "revision-" + selections.length,
      };
      return route.fulfill({ json: data["/agent/settings"] });
    }
    if (k === "/agent/models") {
      await new Promise((r) => setTimeout(r, 150));
      if (failList) {
        return route.fulfill({ status: 503, json: { detail: "offline" } });
      }
      const list = post || data["/agent/settings"].enabled ? items : [];
      return route.fulfill({ json: { models: list.map((i) => i.id), items: list } });
    }
    if (k === "/agent/test") probes.push(body);
    if (k === "/agent/test" && probe && closeDuringProbe)
      await new Promise((r) => setTimeout(r, 1000));
    if (k === "/agent/test")
      return route.fulfill({
        json: probe
          ? { ok: true, model_count: items.length, elapsed_ms: 10 }
          : { ok: false, error: "model" },
      });
    if (k === "/agent/run") {
      runs.push(body);
      return route.fulfill({
        json: {
          ...chats.append(body,"reply"), answer: "reply",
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
    if (k === "/agent/settings" && post) {
      writes.push(body);
      data[k] = body.base_url
        ? {
            ...empty,
            model: "",
            config_id: "initial",
            base_url: body.base_url,
            enabled: true,
            has_api_key: !desktop,
            reasoning_effort: null,
          }
        : empty;
    }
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
    manage = menu.getByText(ko ? "모델 연결 / 설정" : "Connect / manage models", { exact: true });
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
      field = (id) => form.locator('[data-setting-id="agent.' + id + '"]');
    await field("provider").waitFor();
    assert.equal(await form.locator('[data-setting-id="agent.external"],[role=switch]').count(), 0);
    if (!desktop) await form.locator("input[type=password]").fill("synthetic");
    for (const name of ["loadModels", "model", "effort"])
      assert.equal(await field(name).count(), 0);
    await fit();
    const submit = form.locator("button[type=submit]");
    const test = form.getByText(ko ? "연결 테스트" : "Test connection", { exact: true });
    await test.click();
    await form.locator(".agent-warning").waitFor();
    assert.equal(writes.length, 0);
    probe = true;
    const started = page.waitForRequest((r) => r.url().endsWith("/agent/test"));
    await test.click();
    await started;
    if (closeDuringProbe) {
      await page.keyboard.press("Escape");
      await form.waitFor({ state: "hidden" });
      await page.waitForTimeout(1300);
      assert.equal(writes.length, 0);
      console.log("PASS", width, role, "close during test");
      return;
    }
    const auto = page.waitForRequest((r) => r.url().endsWith("/agent/models"));
    await submit.click();
    await auto;
    const remove = form.getByText(ko ? "등록 해제" : "Remove agent", { exact: true });
    await remove.waitFor();
    assert.equal(writes.length, 1);
    assert.equal(probes.length, 2);
    for (const b of [...probes, ...writes])
      assert.deepEqual(Object.keys(b).sort(), desktop ? ["base_url"] : ["api_key", "base_url"]);
    assert.equal(runs.length, 0);
    assert.equal(selections.length, 0);
    await page.keyboard.press("Escape");
    await button.getByText(none, { exact: true }).waitFor();
    await send();
    await page
      .getByText(ko ? /채팅창 하단 모델 선택/ : /Choose a model from the chat/)
      .first()
      .waitFor();
    assert.equal(runs.length, 0);
    await l(".agent-scope-select:visible").selectOption("workspace");
    await send();
    await page.waitForTimeout(200);
    assert.equal(runs[0].engine, "local");
    assert.equal(runs[0].model, undefined);
    await l(".agent-scope-select:visible").selectOption("chat");
    await button.click();
    const retry = menu.getByText(ko ? "목록 다시 불러오기" : "Retry loading models");
    await retry.waitFor();
    failList = false;
    await retry.click();
    const search = menu.locator(".agent-model-search-input");
    await menu.getByText("GPT-6.3-Astra", { exact: true }).waitFor();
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
    assert.equal(selections.length, 0);
    await menu.getByText("GPT-6.3-Astra", { exact: true }).click();
    await button.getByText("GPT-6.3-Astra", { exact: true }).waitFor();
    assert.deepEqual(selections[0], {
      expected_config_id: "initial",
      model: "gpt-6.3-astra",
      reasoning_effort: null,
    });
    await button.click();
    await menu.locator(".agent-model-row.is-selected .agent-model-check").waitFor();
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
      assert.equal(selections.length, 1);
      const commit = () =>
        page.waitForResponse(
          (r) => r.url().endsWith("/agent/selection") && r.request().method() === "PUT",
        );
      const keyCommit = commit();
      await page.keyboard.up("ArrowRight");
      await keyCommit;
      assert.deepEqual(selections[1], {
        expected_config_id: "revision-1",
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
      assert.equal(selections.length, 2);
      const pointerCommit = commit();
      await page.mouse.up();
      await pointerCommit;
      assert.deepEqual(selections[2], {
        expected_config_id: "revision-2",
        model: "gpt-6.3-astra",
        reasoning_effort: "high",
      });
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
    await button.getByText(/GPT-6.3-Astra/).waitFor();
    await l(".agent-scope-select:visible").selectOption("chat");
    await send();
    await page.waitForTimeout(200);
    assert.equal(runs.at(-1).engine, "llm");
    assert.equal(runs.at(-1).expected_config_id, data["/agent/settings"].config_id);
    assert.equal(runs.at(-1).model, "gpt-6.3-astra");
    assert.equal(runs.at(-1).reasoning_effort, desktop ? "high" : null);
    await button.click();
    await menu.getByText("GPT-6.2-Sol", { exact: true }).click();
    await button.getByText("GPT-6.2-Sol", { exact: true }).waitFor();
    assert.equal(selections.at(-1).reasoning_effort, null);
    await fit();
    await button.click();
    await menu.getByText(ko ? "선택 해제" : "Clear selection").click();
    await button.getByText(none, { exact: true }).waitFor();
    assert.equal(selections.at(-1).model, "");
    assert.equal(writes.length, 1);
    if (!(await manage.isVisible())) await button.click();
    await manage.click();
    await remove.click();
    await remove.waitFor({ state: "hidden" });
    await page.keyboard.press("Escape");
    assert.deepEqual(writes[1], { base_url: "", api_key: "" });
    if (!desktop) assert.equal(desktopRequests, 0);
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
try {
  for (const width of [1280, 390]) {
    for (const ko of [false, true])
      await Promise.all([true, false].map((d) => check(width, ko, d)));
    await check(width, false, false, true);
  }
} finally {
  await browser.close();
}
