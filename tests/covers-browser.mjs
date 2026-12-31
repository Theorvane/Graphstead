import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { createCollectionFixture } from "./collections-browser-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const distDir = process.argv[2] || "frontend/dist";
const outputDir = "test-results/covers-ui";
mkdirSync(outputDir, { recursive: true });

const stats = {
  pages: 0,
  scenarios: 0,
  passed: 0,
  failed: 0,
  uncaughtErrors: 0,
  unexpectedConsoleErrors: 0,
  expectedConsoleErrors: 0,
  overflowChecks: 0,
  externalRequests: 0,
  cspViolations: 0,
};
const results = [];
const EXPECTED_CONSOLE_ERROR =
  /Failed to load resource: the server responded with a status of (403|404|409|503)/;

async function waitForCondition(predicate, message = "condition", timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(await predicate(), message);
}

async function scenario(name, fn) {
  stats.scenarios += 1;
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try {
    await fn();
    stats.passed += 1;
    results.push({ name, ok: true });
    console.log("PASS", name);
  } catch (error) {
    stats.failed += 1;
    results.push({ name, ok: false, error: error.message });
    console.error("FAIL", name, "\n ", error.stack?.split("\n").slice(0, 8).join("\n  "));
  }
}

async function withPage(browser, options, fn) {
  const {
    width = 1440,
    height = width === 390 ? 844 : 900,
    hasTouch = width === 390,
    lang = "en",
    theme = "light",
    role = "owner",
    fixtureOptions = {},
  } = options;
  const fixture = createCollectionFixture({ role, lang, ...fixtureOptions, distDir });
  const context = await browser.newContext({
    locale: lang === "ko" ? "ko-KR" : "en-US",
    viewport: { width, height },
    colorScheme: theme,
    hasTouch,
  });
  const pageErrors = [];
  const consoleErrors = [];
  const externalRequests = [];
  const cspViolations = [];
  context.on("page", (openedPage) => {
    stats.pages += 1;
    openedPage.setDefaultTimeout(7000);
  });
  context.on("weberror", (webError) => {
    const error = webError.error();
    stats.uncaughtErrors += 1;
    pageErrors.push(error?.message ?? String(error));
  });
  context.on("console", (message) => {
    const text = message.text();
    if (/Content Security Policy|Refused to load|violates the following Content Security Policy/i.test(text)) {
      stats.cspViolations += 1;
      cspViolations.push(text);
    }
    if (message.type() !== "error") return;
    if (EXPECTED_CONSOLE_ERROR.test(text)) {
      stats.expectedConsoleErrors += 1;
      return;
    }
    stats.unexpectedConsoleErrors += 1;
    consoleErrors.push(text);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await context.addInitScript(
    ({ lang, theme }) => {
      if (location.origin !== "https://example.invalid") return;
      localStorage.setItem("graphstead-lang", lang);
      localStorage.setItem("wiki-theme", theme);
    },
    { lang, theme },
  );
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== "example.invalid") {
      stats.externalRequests += 1;
      externalRequests.push(url.href);
      return route.abort();
    }
    return fixture.serve(route);
  });
  try {
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await page.locator("#note-title").waitFor();
    await fn({ page, fixture, width, lang, theme, externalRequests, cspViolations });
    assert.deepEqual(pageErrors, [], "page errors");
    assert.deepEqual(consoleErrors, [], "unexpected console errors");
    assert.deepEqual(externalRequests, [], "external requests");
    assert.deepEqual(cspViolations, [], "CSP violations");
  } finally {
    if (process.env.DEBUG_COVERS && (pageErrors.length || consoleErrors.length || cspViolations.length)) {
      console.log("DEBUG pageErrors", pageErrors);
      console.log("DEBUG consoleErrors", consoleErrors);
      console.log("DEBUG cspViolations", cspViolations);
      console.log("DEBUG external", externalRequests);
    }
    await context.close();
  }
}

async function assertNoHorizontalOverflow(page, label) {
  stats.overflowChecks += 1;
  const over = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    win: window.innerWidth,
    body: document.body.scrollWidth,
  }));
  assert.ok(over.doc <= over.win + 1, `${label}: document overflow ${over.doc} > ${over.win}`);
  assert.ok(over.body <= over.win + 1, `${label}: body overflow ${over.body} > ${over.win}`);
}

async function assertTouchTargets(page, selector, label) {
  const items = await page.evaluate((selector) => {
    const nodes = [...document.querySelectorAll(selector)];
    return nodes
      .filter((el) => {
        const style = getComputedStyle(el);
        return el.offsetWidth > 0 && el.offsetHeight > 0 && style.visibility !== "hidden";
      })
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          cls: String(el.className || ""),
          name: el.getAttribute("aria-label") || el.textContent?.trim().slice(0, 30) || "",
          width: rect.width,
          height: rect.height,
        };
      });
  }, selector);
  assert.ok(items.length > 0, `${label}: expected visible targets for ${selector}`);
  for (const item of items) {
    assert.ok(
      item.width >= 44 && item.height >= 44,
      `${label}: ${item.tag}.${item.cls} ${item.name} ${Math.round(item.width)}x${Math.round(item.height)} < 44px`,
    );
  }
}

async function openCollection(page, name) {
  const toggle = page.locator("[data-sidebar-toggle=true]:visible").first();
  if (await toggle.isVisible().catch(() => false)) await toggle.click();
  const row = page.locator(".nav-collection-row:visible").filter({ hasText: name }).first();
  await row.waitFor();
  await row.click();
  await page.locator(".col-shell").waitFor();
  await page.waitForFunction(
    () => (document.querySelector(".col-count")?.textContent?.trim().length ?? 0) > 0,
  );
}

async function openCoverPickerFromPage(page) {
  await page.locator(".page-heading").hover();
  const add = page.locator(".page-hover-controls .notion-ghost-btn").filter({
    hasText: /Add cover|커버 추가/,
  });
  if (await add.count()) {
    await add.first().click();
  } else {
    await page.locator(".notion-cover").hover();
    await page
      .locator(".notion-cover-actions .notion-cover-btn")
      .filter({ hasText: /Change cover|커버 변경/ })
      .click();
  }
  await page.locator(".cover-picker-dlg").waitFor();
  await waitForCondition(
    async () =>
      (await page.locator(".cover-picker-dlg .cover-candidate").count()) > 0 ||
      (await page.locator(".cover-picker-dlg .cover-picker-error").count()) > 0,
    "cover picker gallery loaded",
  );
}

async function waitImageLoaded(locator, label) {
  await waitForCondition(
    () =>
      locator.evaluate(
        (img) => img instanceof HTMLImageElement && img.complete && img.naturalWidth > 0,
      ),
    label,
  );
}

async function waitCandidateImagesLoaded(page, label) {
  const visibleImages = () =>
    page.locator(".cover-picker-dlg .cover-candidate-thumb img").evaluateAll((imgs) => {
      const visible = imgs.filter((img) => {
        const rect = img.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.bottom > 0 &&
          rect.top < window.innerHeight &&
          rect.right > 0 &&
          rect.left < window.innerWidth
        );
      });
      return visible.map((img) => img.complete && img.naturalWidth > 0);
    });
  await waitForCondition(async () => {
    const states = await visibleImages();
    return states.length > 0 && states.every(Boolean);
  }, label);
  await page.locator(".cover-picker-dlg .cover-candidate-thumb img").evaluateAll(async (imgs) => {
    const visible = imgs.filter((img) => {
      const rect = img.getBoundingClientRect();
      return (
        rect.width > 0 &&
        rect.height > 0 &&
        rect.bottom > 0 &&
        rect.top < window.innerHeight &&
        rect.right > 0 &&
        rect.left < window.innerWidth
      );
    });
    await Promise.all(
      visible.map((img) =>
        typeof img.decode === "function" ? img.decode().catch(() => {}) : Promise.resolve(),
      ),
    );
  });
}

async function clickPresetTab(page, lang) {
  const name = lang === "ko" ? "그라데이션 · 단색" : "Gradients & solids";
  await page.locator(".cover-picker-dlg").getByRole("tab", { name, exact: true }).click();
}

async function clickPreset(page, presetId) {
  await page.locator(`.cover-preset[data-preset-id="${presetId}"]`).click();
}

async function compositionType(page, selector, value) {
  await page.locator(selector).focus();
  await page.evaluate(
    ({ selector, value }) => {
      const el = document.querySelector(selector);
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      setter.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    },
    { selector, value },
  );
}

async function compositionEnd(page, selector, value) {
  await page.evaluate(
    ({ selector, value }) => {
      const el = document.querySelector(selector);
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: value }));
    },
    { selector, value },
  );
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  await scenario(
    "document page gallery category KO IME search photo cover credits preset and remove",
    async () => {
      await withPage(browser, { width: 1440, lang: "ko", theme: "light" }, async ({ page, fixture }) => {
        await openCoverPickerFromPage(page);
        assert.equal(
          await page.locator(".cover-picker-dlg select").count(),
          0,
          "picker provider control is not a native select",
        );
        const providerTrigger = page.locator("button.cover-provider-select");
        assert.ok(await providerTrigger.isVisible(), "provider dropdown visible when multiple available");
        assert.equal(await providerTrigger.getAttribute("aria-label"), "검색 제공자");
        const providerTriggerClass = (await providerTrigger.getAttribute("class")) ?? "";
        assert.ok(providerTriggerClass.includes("col-option-trigger-plain"), "provider trigger is plain");
        assert.ok(!providerTriggerClass.includes("property-option"), "provider trigger has no pill class");
        assert.ok(!providerTriggerClass.includes("color-"), "provider trigger has no option color class");
        await providerTrigger.click();
        const providerMenu = page.locator(".col-option-menu");
        await providerMenu.waitFor();
        assert.equal(await providerMenu.getByRole("menuitemradio").count(), 2, "only available providers offered");
        assert.equal(await providerMenu.locator(".property-option").count(), 0, "plain provider labels have no pill classes");
        assert.equal(await providerMenu.locator(".option-menu-plain-label").count(), 2, "plain provider labels rendered");
        assert.equal(await providerMenu.locator(".col-option-menu-clear").count(), 0, "provider menu has no clear item");
        await page.keyboard.press("Escape");
        await providerMenu.waitFor({ state: "hidden" });
        await providerTrigger.click();
        await providerMenu.waitFor();
        await providerMenu.getByRole("menuitemradio", { name: "위키미디어 코먼스", exact: true }).click();
        await providerMenu.waitFor({ state: "hidden" });
        await waitForCondition(
          async () => ((await providerTrigger.textContent()) ?? "").includes("위키미디어 코먼스"),
          "provider switched to commons",
        );
        await providerTrigger.click();
        await providerMenu.waitFor();
        await providerMenu.getByRole("menuitemradio", { name: "그래프스테드 갤러리", exact: true }).click();
        await providerMenu.waitFor({ state: "hidden" });
        await waitForCondition(
          async () => ((await providerTrigger.textContent()) ?? "").includes("그래프스테드 갤러리"),
          "provider switched back to curated",
        );

        await page.locator(".cover-chip").filter({ hasText: "건축" }).click();
        await waitForCondition(
          () => fixture.coverGalleryRequests.some((entry) => entry.category === "architecture"),
          "category chip requested architecture gallery",
        );
        await waitForCondition(
          async () => {
            const ids = await page
              .locator(".cover-candidate")
              .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-candidate-id")));
            return ids.length > 0 && ids.every((id) => id.includes("architecture"));
          },
          "architecture items rendered",
        );
        await page.locator(".cover-chip").filter({ hasText: "전체" }).click();
        await waitForCondition(
          () =>
            fixture.coverGalleryRequests.some((entry) => entry.category === "all") &&
            fixture.coverGalleryRequests.filter((entry) => entry.category === "all").length >= 1,
          "all category gallery requested",
        );
        await waitForCondition(async () => (await page.locator(".cover-candidate").count()) > 0, "gallery candidates present");

        const searchesBefore = fixture.coverSearchRequests.length;
        await compositionType(page, ".cover-search-input", "자연");
        assert.equal(fixture.coverSearchRequests.length, searchesBefore, "no search request during composition");
        await page.keyboard.press("Enter");
        await page.waitForTimeout(120);
        assert.equal(fixture.coverSearchRequests.length, searchesBefore, "Enter while composing sends nothing");
        await compositionEnd(page, ".cover-search-input", "자연");
        await page.waitForTimeout(320);
        assert.equal(fixture.coverSearchRequests.length, searchesBefore, "composition completion sends no remote search");
        await page.locator(".cover-search-input").press("Enter");
        await waitForCondition(
          () => fixture.coverSearchRequests.length === searchesBefore + 1,
          "explicit submit sent one search",
        );
        assert.equal(fixture.coverSearchRequests.at(-1).q, "자연");
        assert.equal(fixture.coverSearchRequests.at(-1).provider, "curated");
        await waitForCondition(
          async () => (await page.locator(".cover-candidate").count()) === 2,
          "Korean search returned nature items",
        );

        const selectsBefore = fixture.coverSelectRequests.length;
        await page.locator(".cover-candidate .cover-candidate-select").first().click();
        await waitForCondition(
          () =>
            fixture.coverSelectRequests.length === selectsBefore + 1 &&
            fixture.noteMetaWrites.length === 1,
          "photo selected and metadata saved",
        );
        const meta = fixture.noteMetaWrites[0].body;
        assert.equal(meta.expected_cover, "");
        assert.match(meta.cover, /^cover:[0-9a-f]{32}$/);
        await page.locator(".cover-picker-dlg").waitFor({ state: "hidden" });

        const banner = page.locator(".notion-cover");
        await banner.waitFor();
        const img = banner.locator("img.cover-visual-img");
        await img.waitFor();
        const src = await img.getAttribute("src");
        assert.match(src, /^\/api\/covers\/media\/w\/note\/a\/[0-9a-f]{32}\/banner$/);
        await waitImageLoaded(img, "photo cover banner loaded");
        await waitForCondition(
          async () => (await banner.locator(".cover-credit").count()) === 1,
          "credit affordance rendered",
        );
        await banner.hover();
        await banner.locator(".cover-credit").click();
        const creditDialog = page.locator(".cover-credit-dlg");
        await creditDialog.waitFor();
        await waitForCondition(
          async () => (await creditDialog.textContent()).includes("Graphstead Original"),
          "credit dialog shows plain attribution",
        );
        assert.equal(await creditDialog.locator("a").count(), 0, "curated credit has no external link");
        await page.keyboard.press("Escape");
        await creditDialog.waitFor({ state: "hidden" });

        await banner.hover();
        await page.screenshot({ path: `${outputDir}/document-banner-photo.png` });

        await page
          .locator(".notion-cover-actions .notion-cover-btn")
          .filter({ hasText: "커버 변경" })
          .click();
        await page.locator(".cover-picker-dlg").waitFor();
        await clickPresetTab(page, "ko");
        assert.equal(await page.locator(".cover-preset").count(), 11, "all 11 presets rendered");
        await page.screenshot({ path: `${outputDir}/cover-picker-light.png` });
        await clickPreset(page, "gradient-dawn");
        await waitForCondition(() => fixture.noteMetaWrites.length === 2, "preset saved");
        await page.locator(".cover-picker-dlg").waitFor({ state: "hidden" });
        assert.equal(fixture.noteMetaWrites[1].body.cover, "gradient-dawn");
        assert.match(fixture.noteMetaWrites[1].body.expected_cover, /^cover:[0-9a-f]{32}$/);
        assert.equal(await page.locator(".notion-cover img.cover-visual-img").count(), 0);
        await waitForCondition(
          async () =>
            (await page.locator(".notion-cover .cover-visual").getAttribute("data-cover-kind")) ===
            "preset",
          "preset visual rendered",
        );

        await page.locator(".notion-cover").hover();
        await page
          .locator(".notion-cover-actions .notion-cover-btn")
          .filter({ hasText: "제거" })
          .click();
        await waitForCondition(() => fixture.noteMetaWrites.length === 3, "cover removed");
        assert.equal(fixture.noteMetaWrites[2].body.cover, "");
        assert.equal(fixture.noteMetaWrites[2].body.expected_cover, "gradient-dawn");
        await page.locator(".notion-cover").waitFor({ state: "hidden" });
        assert.equal(fixture.coverResolveRequests.length >= 1, true, "photo cover resolved in batch");
      });
    },
  );

  await scenario(
    "409 cover_changed conflict stays open and image error falls back safely",
    async () => {
      await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture }) => {
        await openCoverPickerFromPage(page);
        await clickPresetTab(page, "en");
        await clickPreset(page, "gradient-aurora");
        await waitForCondition(() => fixture.noteMetaWrites.length === 1, "initial preset saved");
        await page.locator(".cover-picker-dlg").waitFor({ state: "hidden" });
        await page.locator(".notion-cover").waitFor();

        await page.locator(".notion-cover").hover();
        await page
          .locator(".notion-cover-actions .notion-cover-btn")
          .filter({ hasText: "Change cover" })
          .click();
        await page.locator(".cover-picker-dlg").waitFor();
        await clickPresetTab(page, "en");
        fixture.notes.get("a").cover = "gradient-forest";
        await clickPreset(page, "gradient-ocean");
        const errorBox = page.locator(".cover-picker-error");
        await errorBox.waitFor();
        await waitForCondition(
          async () => (await errorBox.textContent()).includes("changed elsewhere"),
          "localized cover_changed error shown",
        );
        assert.equal(fixture.noteMetaWrites.length, 2, "stale expected_cover request attempted");
        assert.equal(fixture.noteMetaWrites[1].body.expected_cover, "gradient-aurora");
        assert.ok(await page.locator(".cover-picker-dlg").isVisible(), "picker stays open after conflict");
        await page.keyboard.press("Escape");
        await page.locator(".cover-picker-dlg").waitFor({ state: "hidden" });
        await waitForCondition(
          () => fixture.notes.get("a").cover === "gradient-forest",
          "peer cover remains canonical",
        );

        await openCoverPickerFromPage(page);
        await clickPresetTab(page, "en");
        assert.equal(
          await page.locator('.cover-preset[data-preset-id="gradient-forest"]').getAttribute("aria-pressed"),
          "true",
          "refreshed current cover is checked",
        );
        await page.locator(".cover-picker-dlg").getByRole("tab", { name: "Gallery", exact: true }).click();
        await waitForCondition(async () => (await page.locator(".cover-candidate").count()) > 0, "gallery reopened");

        fixture.controls.failNextCoverMedia = true;
        await page.locator(".cover-candidate .cover-candidate-select").first().click();
        await waitForCondition(() => fixture.noteMetaWrites.length === 3, "photo cover saved before media failure");
        await page.locator(".cover-picker-dlg").waitFor({ state: "hidden" });
        await page.locator(".notion-cover .cover-visual-fallback").waitFor();
        assert.equal(await page.locator(".notion-cover img.cover-visual-img").count(), 0);
        assert.equal(
          await page.locator(".notion-cover .cover-visual").getAttribute("data-cover-kind"),
          "photo",
        );
      });
    },
  );

  await scenario(
    "gallery failure keeps gradient and solid presets usable",
    async () => {
      await withPage(browser, { width: 1440, lang: "ko", theme: "light" }, async ({ page, fixture }) => {
        fixture.controls.failNextGallery = { status: 503, detail: "cover_unavailable" };
        await page.locator(".page-heading").hover();
        await page
          .locator(".page-hover-controls .notion-ghost-btn")
          .filter({ hasText: "커버 추가" })
          .click();
        await page.locator(".cover-picker-dlg").waitFor();
        await page.locator(".cover-picker-error").waitFor();
        await clickPresetTab(page, "ko");
        assert.equal(await page.locator(".cover-preset").count(), 11);
        await clickPreset(page, "solid-moss");
        await waitForCondition(() => fixture.noteMetaWrites.length === 1, "preset usable while gallery failed");
        assert.equal(fixture.noteMetaWrites[0].body.cover, "solid-moss");
        await page.locator(".cover-picker-dlg").waitFor({ state: "hidden" });
      });
    },
  );

  await scenario(
    "cover picker light dark screenshots and 390px bottom sheet with 44px targets",
    async () => {
      for (const theme of ["light", "dark"]) {
        await withPage(browser, { width: 1440, lang: "en", theme }, async ({ page }) => {
          await openCoverPickerFromPage(page);
          await waitCandidateImagesLoaded(page, `${theme} cover picker thumbnails loaded`);
          assert.equal(await page.locator(".cover-picker-grid").evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length), 3, "3 columns at 1440");
          await assertNoHorizontalOverflow(page, `${theme} desktop cover picker`);
          await page.screenshot({ path: `${outputDir}/cover-picker-${theme}.png` });
          await page.keyboard.press("Escape");
          await page.locator(".cover-picker-dlg").waitFor({ state: "hidden" });
        });
      }
      await withPage(browser, { width: 390, lang: "ko", theme: "light" }, async ({ page }) => {
        await openCoverPickerFromPage(page);
        await waitCandidateImagesLoaded(page, "mobile cover picker thumbnails loaded");
        const bounds = await page.locator(".cover-picker-dlg").evaluate((el) => {
          const rect = el.getBoundingClientRect();
          const grid = el.querySelector(".cover-picker-grid");
          return {
            left: rect.left,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
            columns: grid ? getComputedStyle(grid).gridTemplateColumns.split(" ").length : 0,
          };
        });
        assert.ok(bounds.width <= 390 + 1 && bounds.left >= -1, `sheet width ${JSON.stringify(bounds)}`);
        assert.ok(bounds.bottom >= bounds.innerHeight - 2, `bottom sheet aligned bottom ${JSON.stringify(bounds)}`);
        assert.equal(bounds.columns, 2, "2-column mobile grid");
        await assertTouchTargets(
          page,
          ".cover-picker-dlg button:not([disabled]), .cover-picker-dlg button.cover-provider-select, .cover-picker-dlg input, .cover-picker-dlg select",
          "mobile cover picker",
        );
        await assertNoHorizontalOverflow(page, "390px cover picker sheet");
        await page.screenshot({ path: `${outputDir}/cover-picker-mobile.png` });
        await page.keyboard.press("Escape");
        await page.locator(".cover-picker-dlg").waitFor({ state: "hidden" });
      });
    },
  );

  await scenario(
    "gallery card and Peek share picker with photo covers, credits and captured expected_cover",
    async () => {
      await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.locator(".col-view-tab").filter({ hasText: "Gallery" }).click();
        await page.locator(".col-gallery").waitFor();
        const card = page.locator('.col-gallery-card[data-item-id="r1"]');
        await card.waitFor();
        const coverlessCard = page.locator('.col-gallery-card[data-item-id="r2"]');
        await coverlessCard.waitFor();
        assert.equal(
          await coverlessCard.locator(".col-gallery-title-actions").count(),
          1,
          "coverless card has title actions group",
        );
        assert.equal(
          await coverlessCard.locator(".col-gallery-title-actions .col-gallery-cover-edit").count(),
          1,
          "cover edit button sits inside title actions",
        );
        assert.equal(
          await coverlessCard.locator(".col-gallery-title-actions .col-gallery-menu").count(),
          1,
          "item menu sits inside title actions",
        );
        await page.mouse.move(0, 0);
        await waitForCondition(
          async () =>
            (await coverlessCard
              .locator(".col-gallery-cover-edit")
              .evaluate((el) => getComputedStyle(el).opacity)) === "0",
          "cover edit hidden at rest on fine pointer",
        );
        await coverlessCard.hover();
        await waitForCondition(
          async () =>
            (await coverlessCard
              .locator(".col-gallery-cover-edit")
              .evaluate((el) => getComputedStyle(el).opacity)) === "1",
          "cover edit revealed on card hover",
        );
        await page.mouse.move(0, 0);
        await card.hover();
        await waitForCondition(
          async () =>
            (await card
              .locator(".col-gallery-cover-edit")
              .evaluate((el) => getComputedStyle(el).opacity)) === "1",
          "card cover edit visible on hover",
        );
        await card.locator(".col-gallery-cover-edit").click();
        const picker = page.locator(".cover-picker-dlg");
        await picker.waitFor();
        await waitForCondition(async () => (await picker.locator(".cover-candidate").count()) > 0, "gallery picker loaded");
        await picker.locator(".cover-candidate .cover-candidate-select").first().click();
        await waitForCondition(
          () => fixture.itemWrites.some((write) => write.method === "PUT" && write.path === "/api/collections/c1/items/r1"),
          "gallery card cover item write",
        );
        const itemWrite = fixture.itemWrites.filter((write) => write.method === "PUT" && write.path === "/api/collections/c1/items/r1").at(-1);
        assert.equal(itemWrite.body.expected_cover, "gradient-ocean");
        assert.match(itemWrite.body.cover, /^cover:[0-9a-f]{32}$/);
        await picker.waitFor({ state: "hidden" });
        const coverImg = card.locator(".col-gallery-cover img.cover-visual-img");
        await coverImg.waitFor();
        const cardSrc = await coverImg.getAttribute("src");
        assert.match(cardSrc, /^\/api\/covers\/media\/w\/item\/r1\/[0-9a-f]{32}\/card$/);
        await waitImageLoaded(coverImg, "gallery card photo loaded");
        await waitForCondition(async () => (await card.locator(".col-gallery-credit").count()) === 1, "gallery credit rendered");
        assert.equal(await card.locator(".col-gallery-cover .cover-credit").count(), 0, "credit never nested in Peek button");
        assert.equal(await card.locator(".col-gallery-cover .col-gallery-cover-edit").count(), 0, "edit never nested in Peek button");
        await card.hover();
        await page.screenshot({ path: `${outputDir}/gallery-cards-photo.png` });
        assert.ok((await fixture.coverResolveRequests.length) >= 1, "gallery batch resolve requested");

        await card.locator(".col-gallery-title").click();
        const peek = page.locator(".col-peek");
        await peek.waitFor();
        const peekImg = peek.locator(".col-peek-cover img.cover-visual-img");
        await peekImg.waitFor();
        assert.match(await peekImg.getAttribute("src"), /^\/api\/covers\/media\/w\/item\/r1\/[0-9a-f]{32}\/banner$/);
        await waitImageLoaded(peekImg, "peek photo loaded");
        await waitForCondition(async () => (await peek.locator(".col-peek-credit").count()) === 1, "peek credit rendered");
        assert.ok(await peek.locator(".col-peek-cover-edit").isVisible(), "Peek change cover visible");
        assert.ok(await peek.locator(".col-peek-cover-remove").isVisible(), "Peek remove cover visible");
        await peek.locator(".col-peek-cover-edit").click();
        await picker.waitFor();
        await clickPresetTab(page, "en");
        await clickPreset(page, "gradient-aurora");
        await waitForCondition(
          () => fixture.itemWrites.filter((write) => write.method === "PUT" && write.path === "/api/collections/c1/items/r1").length >= 2,
          "Peek preset saved",
        );
        const peekWrite = fixture.itemWrites.filter((write) => write.method === "PUT" && write.path === "/api/collections/c1/items/r1").at(-1);
        assert.equal(peekWrite.body.cover, "gradient-aurora");
        assert.match(peekWrite.body.expected_cover, /^cover:[0-9a-f]{32}$/);
        await picker.waitFor({ state: "hidden" });
        await waitForCondition(async () => (await peek.locator(".col-peek-cover img").count()) === 0, "Peek preset has no photo");
        await peek.locator(".col-peek-cover-remove").click();
        await waitForCondition(
          () => fixture.itemWrites.filter((write) => write.method === "PUT" && write.path === "/api/collections/c1/items/r1").length >= 3,
          "Peek removal saved",
        );
        const removeWrite = fixture.itemWrites.filter((write) => write.method === "PUT" && write.path === "/api/collections/c1/items/r1").at(-1);
        assert.equal(removeWrite.body.cover, "");
        assert.equal(removeWrite.body.expected_cover, "gradient-aurora");
        await assertNoHorizontalOverflow(page, "collection gallery/peek");
      });
    },
  );

  await scenario(
    "Collection Header 문서 연결 button visible desktop and 390px mobile with no overflow",
    async () => {
      await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page }) => {
        await openCollection(page, "Roadmap");
        const linkButton = page.locator(".col-header-actions .col-link-btn");
        await linkButton.waitFor();
        assert.ok(await linkButton.isVisible(), "Link documents button visible in header");
        assert.equal(await linkButton.getAttribute("aria-label"), "Link documents");
        assert.ok(await linkButton.locator(".col-btn-label").isVisible(), "desktop shows icon + label");
        await assertNoHorizontalOverflow(page, "desktop collection header");
        await page.screenshot({ path: `${outputDir}/collection-header-link-desktop.png` });
        await linkButton.click();
        await page.locator(".col-link-docs-dlg").waitFor();
        await page.locator(".col-link-docs-dlg .col-dlg-head .btn.icon").click();
        await page.locator(".col-link-docs-dlg").waitFor({ state: "hidden" });
      });
      await withPage(browser, { width: 390, lang: "ko", theme: "light" }, async ({ page }) => {
        await openCollection(page, "Roadmap");
        const linkButton = page.locator(".col-header-actions .col-link-btn");
        await linkButton.waitFor();
        const box = await linkButton.boundingBox();
        assert.ok(box && box.width >= 44 && box.height >= 44, `mobile link button ${JSON.stringify(box)}`);
        assert.equal(await linkButton.getAttribute("aria-label"), "문서 연결");
        assert.equal(await linkButton.locator(".col-btn-label").isVisible(), false, "mobile icon-only");
        const lines = await page.evaluate(() => {
          const header = document.querySelector(".col-header")?.getBoundingClientRect();
          const tabbar = document.querySelector(".col-tabbar")?.getBoundingClientRect();
          return { headerBottom: header?.bottom ?? 0, tabbarTop: tabbar?.top ?? 0 };
        });
        assert.ok(lines.headerBottom <= lines.tabbarTop + 1, "two-line mobile chrome");
        await assertTouchTargets(page, ".col-header-actions .col-link-btn", "390px Link documents");
        await assertNoHorizontalOverflow(page, "390px collection header");
        await page.screenshot({ path: `${outputDir}/collection-header-link-mobile.png` });
        await linkButton.click();
        await page.locator(".col-link-docs-dlg").waitFor();
        await page.locator(".col-link-docs-dlg .col-dlg-head .btn.icon").click();
        await page.locator(".col-link-docs-dlg").waitFor({ state: "hidden" });
      });
    },
  );

  await scenario(
    "unsaved draft note selects photo with draft target and saves expected_cover + draft_nonce",
    async () => {
      await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture }) => {
        await page.getByRole("button", { name: "New page", exact: true }).first().click();
        await page.locator("#note-title").waitFor();
        await page.locator("#note-title").fill("Draft cover page");
        await openCoverPickerFromPage(page);
        await page.locator(".cover-candidate .cover-candidate-select").first().click();
        await waitForCondition(
          () => fixture.coverSelectRequests.some((entry) => entry.target?.kind === "draft"),
          "draft target selected",
        );
        const draftRequest = fixture.coverSelectRequests.find((entry) => entry.target?.kind === "draft");
        const nonce = draftRequest.target.nonce;
        assert.match(nonce, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        await page.locator(".cover-picker-dlg").waitFor({ state: "hidden" });
        const draftImg = page.locator(".notion-cover img.cover-visual-img");
        await draftImg.waitFor();
        assert.match(
          await draftImg.getAttribute("src"),
          new RegExp(`^/api/covers/media/w/draft/${nonce}/[0-9a-f]{32}/banner$`),
        );
        await waitImageLoaded(draftImg, "staged draft banner loaded");
        assert.equal(fixture.noteMetaWrites.length, 0, "unsaved draft does not send metadata yet");
        await page.locator(".save").click();
        await waitForCondition(() => fixture.noteMetaWrites.length === 1, "first save meta promoted draft cover");
        const meta = fixture.noteMetaWrites[0].body;
        assert.equal(meta.expected_cover, "");
        assert.equal(meta.draft_nonce, nonce);
        assert.match(meta.cover, /^cover:[0-9a-f]{32}$/);
        const savedId = fixture.noteMetaWrites[0].id;
        await waitForCondition(
          () => fixture.notes.get(savedId)?.cover === meta.cover,
          "saved note kept promoted photo cover",
        );
      });
    },
  );

  await scenario(
    "public share cover uses public token path with credit and zero private cover calls",
    async () => {
      await withPage(browser, { width: 1440, lang: "en", theme: "light" }, async ({ page, fixture }) => {
        await openCoverPickerFromPage(page);
        await page.locator(".cover-candidate .cover-candidate-select").first().click();
        await waitForCondition(() => fixture.noteMetaWrites.length === 1, "photo cover bound to note");
        await page.locator(".cover-picker-dlg").waitFor({ state: "hidden" });
        const cover = fixture.notes.get("a").cover;
        assert.match(cover, /^cover:[0-9a-f]{32}$/);
        const galleries = fixture.coverGalleryRequests.length;
        const searches = fixture.coverSearchRequests.length;
        const selects = fixture.coverSelectRequests.length;
        const resolves = fixture.coverResolveRequests.length;
        const metaWrites = fixture.noteMetaWrites.length;

        const token = "public-share-token-123456";
        await page.goto(`https://example.invalid/s/${token}`);
        const publicImg = page.locator(".pub-main .notion-cover img.cover-visual-img");
        await publicImg.waitFor();
        assert.equal(
          await publicImg.getAttribute("src"),
          `/api/public/share/${token}/notes/a/cover/${cover.slice("cover:".length)}`,
        );
        await waitImageLoaded(publicImg, "public share banner loaded");
        await waitForCondition(() => fixture.publicCoverRequests.length > 0, "public cover endpoint requested");
        assert.equal(fixture.coverGalleryRequests.length, galleries, "no private gallery calls in public view");
        assert.equal(fixture.coverSearchRequests.length, searches, "no private search calls in public view");
        assert.equal(fixture.coverSelectRequests.length, selects, "no private select calls in public view");
        assert.equal(fixture.coverResolveRequests.length, resolves, "no private resolve calls in public view");
        assert.equal(fixture.noteMetaWrites.length, metaWrites, "public view never writes metadata");
        await page.locator(".pub-main .notion-cover").hover();
        await page.locator(".pub-main .notion-cover .cover-credit").click();
        const creditDialog = page.locator(".cover-credit-dlg");
        await creditDialog.waitFor();
        await waitForCondition(
          async () => (await creditDialog.textContent()).includes("Graphstead Original"),
          "public cover credit shown",
        );
      });
    },
  );
} finally {
  await browser.close();
}

console.log(
  JSON.stringify(
    {
      total: results.length,
      passed: results.filter((item) => item.ok).length,
      failed: results.filter((item) => !item.ok).length,
      ...stats,
      screenshots: [
        `${outputDir}/document-banner-photo.png`,
        `${outputDir}/cover-picker-light.png`,
        `${outputDir}/cover-picker-dark.png`,
        `${outputDir}/cover-picker-mobile.png`,
        `${outputDir}/gallery-cards-photo.png`,
        `${outputDir}/collection-header-link-desktop.png`,
        `${outputDir}/collection-header-link-mobile.png`,
      ],
    },
    null,
    2,
  ),
);
if (stats.failed > 0) process.exitCode = 1;
