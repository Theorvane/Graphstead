import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { createCollectionFixture } from "./collections-browser-fixture.mjs";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const distDir = process.argv[2] || "frontend/dist";
const VIEW_NAMES = {
  ko: { table: "표", board: "보드", gallery: "갤러리", list: "목록", calendar: "캘린더" },
  en: { table: "Table", board: "Board", gallery: "Gallery", list: "List", calendar: "Calendar" },
};
const SAVED_VIEW_FIXTURE = {
  c1DefaultViewId: "view-saved",
  c1Views: [
    {
      id: "view-saved",
      name: "Saved view",
      kind: "table",
      visible_properties: ["status", "due", "points", "done", "tags", "link", "note"],
      widths: {},
      filters: [{ field: { kind: "property", id: "note" }, op: "contains", value: "a" }],
      filter_match: "and",
      sorts: [{ field: { kind: "builtin", name: "title" }, direction: "desc" }],
      group_by: null,
      date_property_id: null,
    },
  ],
};

const results = [];
const stats = {
  pages: 0,
  uncaughtErrors: 0,
  unexpectedConsoleErrors: 0,
  expectedConsoleErrors: 0,
  overflowChecks: 0,
};
const EXPECTED_CONSOLE_ERROR =
  /Failed to load resource: the server responded with a status of (403|409|422|503)/;
async function waitForCondition(predicate, message = "condition", timeout = 7000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(await predicate(), message);
}
async function scenario(name, fn) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("PASS", name);
  } catch (error) {
    results.push({ name, ok: false, error: error.message });
    console.error("FAIL", name, "\n ", error.stack?.split("\n").slice(0, 6).join("\n  "));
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
    coarse = false,
    disableBroadcastChannel = false,
  } = options;
  const fixture = createCollectionFixture({ role, lang, ...fixtureOptions, distDir });
  const context = await browser.newContext({
    locale: lang === "ko" ? "ko-KR" : "en-US",
    viewport: { width, height },
    colorScheme: theme,
    hasTouch: width === 390 || coarse,
  });
  const pageErrors = [];
  const consoleErrors = [];
  const network = [];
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
    if (message.type() !== "error") return;
    if (EXPECTED_CONSOLE_ERROR.test(message.text())) {
      stats.expectedConsoleErrors += 1;
      return;
    }
    stats.unexpectedConsoleErrors += 1;
    consoleErrors.push(message.text());
  });
  context.on("response", (response) => {
    const request = response.request();
    if (request.method() === "GET") return;
    let body = null;
    try {
      body = request.postDataJSON();
    } catch {
      body = null;
    }
    network.push({
      method: request.method(),
      path: new URL(response.url()).pathname,
      status: response.status(),
      body,
    });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  await context.addInitScript(
    ({ lang, theme, disableBroadcastChannel }) => {
      if (location.origin !== "https://example.invalid") return;
      localStorage.setItem("graphstead-lang", lang);
      localStorage.setItem("wiki-theme", theme);
      if (disableBroadcastChannel) {
        try {
          Object.defineProperty(window, "BroadcastChannel", {
            value: undefined,
            configurable: true,
            writable: true,
          });
        } catch {}
      }
    },
    { lang, theme, disableBroadcastChannel },
  );
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname !== "example.invalid") return route.abort();
    return fixture.serve(route);
  });
  try {
    await page.goto("https://example.invalid/?workspace=w&note=a");
    await page.locator("#note-title").waitFor();
    await fn({ page, fixture, pageErrors, consoleErrors, width, lang, theme, context, network });
    assert.deepEqual(pageErrors, [], "page errors");
    assert.deepEqual(consoleErrors, [], "console errors");
  } finally {
    if (process.env.DEBUG_COLLECTIONS && (pageErrors.length || consoleErrors.length)) {
      console.log("DEBUG pageErrors", pageErrors);
      console.log("DEBUG consoleErrors", consoleErrors);
    }
    await context.close();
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
    () => document.querySelector(".col-count")?.textContent?.trim().length > 0,
  );
}

async function openPeekFor(page, title) {
  const link = page.locator(".col-title-link").filter({ hasText: title }).first();
  await link.click();
  await page.locator(".col-peek").waitFor();
}

async function chooseOption(page, trigger, name, role = "menuitemradio") {
  await trigger.click();
  const menu = page.locator(".col-option-menu");
  await menu.waitFor();
  await menu.getByRole(role, { name, exact: true }).click();
  await menu.waitFor({ state: "hidden" });
}

function lastItemWrite(fixture, colId, itemId) {
  return fixture.itemWrites
    .filter((w) => w.method === "PUT" && w.path === `/api/collections/${colId}/items/${itemId}`)
    .at(-1);
}

async function assertNoHorizontalOverflow(page, label) {
  stats.overflowChecks += 1;
  const over = await page.evaluate(() => ({
    doc: document.documentElement.scrollWidth,
    win: window.innerWidth,
    main: document.querySelector("#main")?.scrollWidth ?? 0,
    mainWidth: document.querySelector("#main")?.clientWidth ?? 0,
  }));
  assert.ok(over.doc <= over.win + 1, `${label}: document overflow ${over.doc} > ${over.win}`);
  assert.ok(
    over.main <= over.mainWidth + 1,
    `${label}: main overflow ${over.main} > ${over.mainWidth}`,
  );
}

async function assertTouchTargets(page, selectors, label) {
  const items = await page.evaluate((selectors) => {
    const nodes = [
      ...new Set(selectors.flatMap((selector) => [...document.querySelectorAll(selector)])),
    ];
    return nodes
      .filter((el) => el.offsetWidth > 0 && el.offsetHeight > 0 && el.getClientRects().length)
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return {
          tag: el.tagName,
          cls: String(el.className || ""),
          name: el.getAttribute("aria-label") || el.getAttribute("placeholder") || "",
          width: rect.width,
          height: rect.height,
        };
      });
  }, selectors);
  assert.ok(items.length > 0, `${label}: expected visible targets for ${selectors.join(", ")}`);
  for (const item of items) {
    assert.ok(
      item.width >= 44 && item.height >= 44,
      `${label}: ${item.tag}.${item.cls} ${item.name} ${Math.round(item.width)}x${Math.round(item.height)} < 44px`,
    );
  }
  return items;
}

function itemPuts(network, itemId = "r1") {
  return network.filter(
    (entry) => entry.method === "PUT" && entry.path === `/api/collections/c1/items/${itemId}`,
  );
}

function tupleOf(body) {
  return [
    body.expected_item_rev ?? null,
    body.expected_note_rev ?? null,
    body.expected_properties_rev ?? null,
    body.expected_content_rev ?? null,
  ];
}

function tupleText(body) {
  return tupleOf(body)
    .map((value) => (value === null ? "–" : String(value)))
    .join("/");
}

async function waitForItemPuts(network, count, label, itemId = "r1") {
  await waitForCondition(
    () => itemPuts(network, itemId).length >= count,
    `${label}: expected ${count} item PUT response(s), saw ${itemPuts(network, itemId).length}`,
  );
  return itemPuts(network, itemId).slice(0, count);
}

async function assertSettledItemPuts(network, count, label, itemId = "r1") {
  await waitForItemPuts(network, count, label, itemId);
  await new Promise((resolve) => setTimeout(resolve, 220));
  const puts = itemPuts(network, itemId);
  assert.equal(puts.length, count, `${label}: total item PUT count after settling`);
  return puts;
}

async function runCrossTabSync(browser, disableBroadcastChannel) {
  await withPage(browser, { disableBroadcastChannel }, async ({ page, fixture, context }) => {
    const expectedChannel = disableBroadcastChannel ? "undefined" : "function";
    assert.equal(await page.evaluate(() => typeof window.BroadcastChannel), expectedChannel);
    await openRoadmap(page);
    const other = await context.newPage();
    await other.goto("https://example.invalid/?workspace=w&note=a");
    await other.locator("#note-title").waitFor();
    await openRoadmap(other);
    assert.equal(await other.evaluate(() => typeof window.BroadcastChannel), expectedChannel);

    const variantLabel = disableBroadcastChannel ? "fallback" : "broadcast";
    const standaloneText = `${variantLabel} from tab one`;
    const queriesBefore = fixture.queries.filter((q) => q.id === "c1").length;
    const cell = page
      .locator(".col-table tbody tr")
      .filter({ hasText: "Review" })
      .locator('.col-cell[data-prop="note"] input');
    await cell.fill(standaloneText);
    await cell.press("Enter");
    await waitForCondition(
      () => fixture.queries.filter((q) => q.id === "c1").length > queriesBefore,
      "first tab query refreshed after standalone edit",
    );
    await waitForCondition(
      () => fixture.item("c1", "r2").values.note === standaloneText,
      "standalone edit persisted",
    );
    const otherCell = other
      .locator(".col-table tbody tr")
      .filter({ hasText: "Review" })
      .locator('.col-cell[data-prop="note"] input');
    await waitForCondition(
      async () => (await otherCell.inputValue()) === standaloneText,
      "second tab table received standalone refresh",
    );
    await other.close();

    const doc = await context.newPage();
    await doc.goto("https://example.invalid/?workspace=w&note=n-linked");
    await doc.locator("#note-title").waitFor();
    await doc.locator(".nprops-strip").waitFor();
    assert.equal(await doc.evaluate(() => typeof window.BroadcastChannel), expectedChannel);
    const moreProperties = doc.locator(".nprops-more-btn");
    if (await moreProperties.count()) await moreProperties.click();
    const stripInput = doc.locator('.nprops-row[data-prop-id="note"] input');
    await waitForCondition(
      async () => (await stripInput.inputValue().catch(() => "")) === "Alpha",
      "document strip loaded initial linked property",
    );
    const linkedCell = page
      .locator(".col-table tbody tr")
      .filter({ hasText: "Kickoff" })
      .locator('.col-cell[data-prop="note"] input');
    await waitForCondition(
      async () => (await linkedCell.inputValue().catch(() => "")) === "Alpha",
      "linked table row loaded initial property",
    );

    const linkedPutsBefore = fixture.itemWrites.filter(
      (w) => w.method === "PUT" && w.path === "/api/collections/c1/items/r1",
    ).length;
    await linkedCell.fill("linked from table");
    await linkedCell.press("Enter");
    await waitForCondition(
      () =>
        fixture.itemWrites.filter(
          (w) => w.method === "PUT" && w.path === "/api/collections/c1/items/r1",
        ).length > linkedPutsBefore,
      "linked table edit sent",
    );
    await waitForCondition(
      () => fixture.noteProps.get("n-linked").properties.note === "linked from table",
      "linked table edit persisted",
    );
    await waitForCondition(
      async () => (await stripInput.inputValue().catch(() => "")) === "linked from table",
      "document strip refreshed from linked table edit",
    );

    const stripWritesBefore = fixture.notePropertyWrites.filter(
      (w) => w.noteId === "n-linked",
    ).length;
    await stripInput.fill("strip to table");
    await stripInput.press("Enter");
    await waitForCondition(
      () =>
        fixture.notePropertyWrites.filter((w) => w.noteId === "n-linked").length >
        stripWritesBefore,
      "document strip edit sent",
    );
    await waitForCondition(
      () => fixture.noteProps.get("n-linked").properties.note === "strip to table",
      "document strip edit persisted",
    );
    await waitForCondition(
      async () => (await linkedCell.inputValue().catch(() => "")) === "strip to table",
      "linked table refreshed from document strip edit",
    );
    assert.equal(fixture.noteProps.get("n-linked").properties.note, "strip to table");
    await doc.close();
  });
}

async function openRoadmap(page) {
  await openCollection(page, "Roadmap");
  await page.locator(".col-table").waitFor();
}

async function openKickoffPeek(page) {
  await openPeekFor(page, "Kickoff");
}

function peekField(page, propId) {
  return page.locator(`.col-peek-field[data-prop-id="${propId}"]`);
}

async function peerRefresh(page, fixture, label = "peer refresh") {
  const before = fixture.queries.filter((q) => q.id === "c1").length;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await waitForCondition(
    () => fixture.queries.filter((q) => q.id === "c1").length > before,
    `${label}: query sent`,
  );
  await page.waitForTimeout(90);
}

async function checkPeekDone(page, fixture, network, expectedResponses) {
  const done = peekField(page, "done").locator('input[type="checkbox"]');
  await done.check();
  await waitForItemPuts(network, expectedResponses, "Done save");
  await waitForCondition(
    async () => (await peekField(page, "done").locator(".col-cell-state.saved").count()) > 0,
    "Done saved state",
  );
}

async function waitQuerySettled(page) {
  await page.waitForTimeout(90);
}

async function expectText(locator, expected, label) {
  await waitForCondition(
    async () => (await locator.textContent().catch(() => ""))?.includes(expected),
    `${label}: expected text to include ${JSON.stringify(expected)}`,
  );
}

async function retryOrEnter(page, retryScope, inputLocator, action) {
  if (action === "retry") {
    await retryScope.locator(".col-cell-retry").first().click();
  } else {
    await inputLocator.focus();
    await inputLocator.press("Enter");
  }
}

async function failTitleEnter(page, fixture, title, expectedPutIndex) {
  fixture.controls.failNextTitle = { status: 503, detail: "Storage unavailable" };
  const titleInput = page.locator(".col-peek-title-input");
  await titleInput.fill(title);
  await titleInput.press("Enter");
  await page.locator(".col-peek .col-cell-error").waitFor();
  return titleInput;
}

async function failNotePropertyEnter(page, fixture, value) {
  fixture.controls.failNextItemPut = { status: 503, detail: "Storage unavailable" };
  const scope = peekField(page, "note");
  const input = scope.locator("input");
  await input.fill(value);
  await input.press("Enter");
  await scope.locator(".col-cell-error").waitFor();
  return input;
}

async function runR5Variant(browser, variant, finalAction) {
  await withPage(browser, {}, async ({ page, fixture, network }) => {
    await openRoadmap(page);
    await openKickoffPeek(page);
    const noteScope = peekField(page, "note");
    const noteInput = noteScope.locator("input");
    const titleInput = page.locator(".col-peek-title-input");

    if (variant === "fresh-property") {
      await checkPeekDone(page, fixture, network, 1);
      let puts = itemPuts(network);
      assert.equal(tupleText(puts[0].body), "1/2/0/–", "Done initial tuple");
      assert.equal(puts[0].status, 200);
      assert.deepEqual(puts[0].body.values, { done: true });
      fixture.setNoteProperty("n-linked", "note", "Peer!");
      await peerRefresh(page, fixture, "fresh property peer");
      await waitForCondition(
        async () => (await noteInput.inputValue()) === "Peer!",
        "Peer! visible before first edit",
      );
      await noteInput.fill("Mine");
      await noteInput.press("Enter");
      puts = await waitForItemPuts(network, 2, "fresh property");
      assert.equal(tupleText(puts[1].body), "2/2/2/–");
      assert.equal(puts[1].status, 200);
      assert.deepEqual(puts[1].body.values, { note: "Mine" });
      await waitForCondition(
        () => fixture.noteProps.get("n-linked").properties.note === "Mine",
        "mine property saved",
      );
      return;
    }

    if (variant === "fresh-title") {
      await checkPeekDone(page, fixture, network, 1);
      fixture.setNoteTitle("n-linked", "Peer!");
      await peerRefresh(page, fixture, "fresh title peer");
      await waitForCondition(
        async () => (await titleInput.inputValue()) === "Peer!",
        "Peer title visible before first edit",
      );
      await titleInput.fill("Mine");
      await titleInput.press("Enter");
      const puts = await waitForItemPuts(network, 2, "fresh title");
      assert.equal(tupleText(puts[1].body), "2/3/1/3");
      assert.equal(puts[1].status, 200);
      await waitForCondition(
        () => fixture.notes.get("n-linked").title === "Mine",
        "mine title saved",
      );
      return;
    }

    if (variant === "failed-property-peer-done") {
      await failNotePropertyEnter(page, fixture, "Mine");
      let puts = await waitForItemPuts(network, 1, "failed property");
      assert.equal(tupleText(puts[0].body), "1/2/0/–");
      assert.equal(puts[0].status, 503);
      fixture.setNoteProperty("n-linked", "note", "Peer!");
      await peerRefresh(page, fixture, "failed property peer");
      const doneInput = peekField(page, "done").locator('input[type="checkbox"]');
      await doneInput.check();
      await waitForItemPuts(network, 2, "Done after property failure");
      await waitForCondition(
        async () => (await peekField(page, "done").locator(".col-cell-state.saved").count()) > 0,
        "Done saved",
      );
      puts = itemPuts(network);
      assert.deepEqual(puts[1].body.values, { done: true }, "no unsolicited blur PUT before Done");
      assert.equal(puts[1].status, 200);
      await retryOrEnter(page, noteScope, noteInput, finalAction);
      await waitForItemPuts(network, 3, `failed property retry ${finalAction}`);
      puts = itemPuts(network);
      assert.equal(tupleText(puts[2].body), "1/2/0/–");
      assert.equal(puts[2].status, 409);
      await noteScope.locator(".col-cell-conflict").waitFor();
      assert.ok(
        (await noteScope.locator(".col-cell-conflict").textContent()).includes("Peer!"),
        "Peer! retained in conflict UI",
      );
      assert.equal(fixture.noteProps.get("n-linked").properties.note, "Peer!");
      return;
    }

    if (variant === "failed-title-peer-done") {
      await failTitleEnter(page, fixture, "Mine");
      let puts = await waitForItemPuts(network, 1, "failed title");
      assert.equal(tupleText(puts[0].body), "1/2/0/1");
      assert.equal(puts[0].status, 503);
      fixture.setNoteTitle("n-linked", "Peer!");
      await peerRefresh(page, fixture, "failed title peer");
      const doneInput = peekField(page, "done").locator('input[type="checkbox"]');
      await doneInput.check();
      await waitForItemPuts(network, 2, "Done after title failure");
      await waitForCondition(
        async () => (await peekField(page, "done").locator(".col-cell-state.saved").count()) > 0,
        "Done saved",
      );
      puts = itemPuts(network);
      assert.deepEqual(puts[1].body.values, { done: true }, "no unsolicited blur PUT before Done");
      assert.equal(puts[1].status, 200);
      await retryOrEnter(page, page.locator(".col-peek"), titleInput, finalAction);
      await waitForItemPuts(network, 3, `failed title retry ${finalAction}`);
      puts = itemPuts(network);
      assert.equal(tupleText(puts[2].body), "1/2/0/1");
      assert.equal(puts[2].status, 409);
      await page.locator(".col-peek .col-cell-conflict").waitFor();
      assert.ok(
        (await page.locator(".col-peek .col-cell-conflict").textContent()).includes("Peer!"),
        "Peer title retained",
      );
      assert.equal(fixture.notes.get("n-linked").title, "Peer!");
      return;
    }

    if (variant === "failed-property-same-origin") {
      await failNotePropertyEnter(page, fixture, "Mine");
      let puts = await waitForItemPuts(network, 1, "failed property same origin");
      assert.equal(tupleText(puts[0].body), "1/2/0/–");
      assert.equal(puts[0].status, 503);
      assert.deepEqual(puts[0].body.values, { note: "Mine" });

      const doneInput = peekField(page, "done").locator('input[type="checkbox"]');
      await doneInput.check();
      puts = await waitForItemPuts(network, 2, "Done after P0 property failure");
      assert.equal(tupleText(puts[1].body), "1/2/0/–");
      assert.equal(puts[1].status, 200);
      assert.deepEqual(puts[1].body.values, { done: true });
      await waitForCondition(
        async () => (await peekField(page, "done").locator(".col-cell-state.saved").count()) > 0,
        "Done saved after property failure",
      );

      await retryOrEnter(page, noteScope, noteInput, finalAction);
      puts = await assertSettledItemPuts(network, 3, `same origin property retry ${finalAction}`);
      assert.equal(tupleText(puts[2].body), "2/2/1/–");
      assert.equal(puts[2].status, 200);
      assert.deepEqual(puts[2].body.values, { note: "Mine" });
      await waitForCondition(
        async () => (await noteInput.inputValue()) === "Mine",
        "same-origin property draft committed in UI",
      );
      await waitForCondition(
        async () => (await noteScope.locator(".col-cell-error").count()) === 0,
        "same-origin property error cleared",
      );
      await waitForCondition(
        async () => (await noteScope.locator(".col-cell-state.saved").count()) > 0,
        "same-origin property saved indicator",
      );
      assert.equal(fixture.noteProps.get("n-linked").properties.note, "Mine");
      assert.equal(fixture.noteProps.get("n-linked").properties.done, true);
      assert.equal(fixture.noteProps.get("n-linked").rev, 2);
      assert.equal(fixture.notes.get("n-linked").title, "Kickoff page");
      assert.equal(fixture.notes.get("n-linked").rev, 2);
      assert.equal(fixture.item("c1", "r1").rev, 3);
      assert.equal(fixture.collections.get("c1").content_rev, 3);
      return;
    }

    if (variant === "failed-title-same-origin") {
      await failTitleEnter(page, fixture, "Mine");
      let puts = await waitForItemPuts(network, 1, "failed title same origin");
      assert.equal(tupleText(puts[0].body), "1/2/0/1");
      assert.equal(puts[0].status, 503);
      assert.equal(puts[0].body.title, "Mine");

      const doneInput = peekField(page, "done").locator('input[type="checkbox"]');
      await doneInput.check();
      puts = await waitForItemPuts(network, 2, "Done after P0 title failure");
      assert.equal(tupleText(puts[1].body), "1/2/0/–");
      assert.equal(puts[1].status, 200);
      assert.deepEqual(puts[1].body.values, { done: true });
      await waitForCondition(
        async () => (await peekField(page, "done").locator(".col-cell-state.saved").count()) > 0,
        "Done saved after title failure",
      );

      await retryOrEnter(page, page.locator(".col-peek"), titleInput, finalAction);
      puts = await assertSettledItemPuts(network, 3, `same origin title retry ${finalAction}`);
      assert.equal(tupleText(puts[2].body), "2/2/1/2");
      assert.equal(puts[2].status, 200);
      assert.equal(puts[2].body.title, "Mine");
      await waitForCondition(
        async () => (await titleInput.inputValue()) === "Mine",
        "same-origin title draft committed in UI",
      );
      await waitForCondition(
        async () => (await page.locator(".col-peek .col-cell-error").count()) === 0,
        "same-origin title error cleared",
      );
      await waitForCondition(
        async () =>
          (await page
            .locator(".col-peek-title-row .col-title-editor .col-cell-state.saved")
            .count()) > 0,
        "same-origin title saved indicator",
      );
      assert.equal(fixture.notes.get("n-linked").title, "Mine");
      assert.equal(fixture.notes.get("n-linked").rev, 3);
      assert.equal(fixture.noteProps.get("n-linked").properties.done, true);
      assert.equal(fixture.noteProps.get("n-linked").properties.note, "Alpha");
      assert.equal(fixture.noteProps.get("n-linked").rev, 1);
      assert.equal(fixture.item("c1", "r1").rev, 3);
      assert.equal(fixture.collections.get("c1").content_rev, 3);
      return;
    }

    if (variant === "fresh-title-r2") {
      await checkPeekDone(page, fixture, network, 1);
      fixture.editStandaloneItem("c1", "r2", { note: "peer r2" });
      await peerRefresh(page, fixture, "fresh title r2");
      await titleInput.fill("Mine");
      await titleInput.press("Enter");
      const puts = await waitForItemPuts(network, 2, "fresh title r2");
      assert.equal(tupleText(puts[1].body), "2/2/1/3");
      assert.equal(puts[1].status, 200);
      await waitForCondition(
        () => fixture.notes.get("n-linked").title === "Mine",
        "mine title saved",
      );
      return;
    }

    if (variant === "failed-title-r2-done") {
      await failTitleEnter(page, fixture, "Mine");
      let puts = await waitForItemPuts(network, 1, "failed title r2");
      assert.equal(tupleText(puts[0].body), "1/2/0/1");
      assert.equal(puts[0].status, 503);
      fixture.editStandaloneItem("c1", "r2", { note: "peer r2" });
      await peerRefresh(page, fixture, "failed title r2");
      const doneInput = peekField(page, "done").locator('input[type="checkbox"]');
      await doneInput.check();
      await waitForItemPuts(network, 2, "Done after r2 failure");
      await waitForCondition(
        async () => (await peekField(page, "done").locator(".col-cell-state.saved").count()) > 0,
        "Done saved",
      );
      puts = itemPuts(network);
      assert.deepEqual(puts[1].body.values, { done: true }, "no unsolicited blur PUT before Done");
      assert.equal(puts[1].status, 200);
      await retryOrEnter(page, page.locator(".col-peek"), titleInput, finalAction);
      await waitForItemPuts(network, 3, `failed title r2 retry ${finalAction}`);
      puts = itemPuts(network);
      assert.equal(tupleText(puts[2].body), "2/2/1/1");
      assert.equal(puts[2].status, 409);
      await page.locator(".col-peek .col-cell-conflict").waitFor();
      assert.equal(
        fixture.notes.get("n-linked").title,
        "Kickoff page",
        "stale title was not saved",
      );
      return;
    }

    throw new Error(`unknown R5 variant ${variant}`);
  });
}

const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  await scenario(
    "owner creates a blank collection with samples off and sees two-line chrome",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        const toggle = page.locator("[data-sidebar-toggle=true]:visible").first();
        if (await toggle.isVisible().catch(() => false)) await toggle.click();
        const add = page.locator(".nav-collections-add:visible").first();
        await add.click();
        await page.locator(".col-create-panel").waitFor();
        assert.equal(
          await page.locator('.col-create-panel input[type="radio"][value="blank"]').isChecked(),
          true,
          "blank default template",
        );
        assert.equal(
          await page.locator(".col-create-panel").locator('input[type="checkbox"]').isChecked(),
          false,
          "seed samples default off",
        );
        await page.getByLabel("Collection name").fill("New roadmap");
        await page.locator(".col-create-panel").getByRole("button", { name: "Create" }).click();
        await page.locator(".col-shell").waitFor();
        await page.waitForFunction(
          () => document.querySelector(".col-name-input")?.value === "New roadmap",
        );
        const create = fixture.mutations.find(
          (m) => m.method === "POST" && m.path === "/api/collections",
        );
        assert.ok(create, "POST /api/collections sent");
        assert.equal(create.body.template, "blank");
        assert.equal(create.body.seed_samples, false);
        assert.equal(create.body.create_documents, true);
        assert.equal(await page.locator(".col-header").count(), 1);
        assert.equal(await page.locator(".col-tabbar").count(), 1);
        for (const kind of ["table", "board", "gallery", "list"]) {
          await page.getByRole("tab", { name: VIEW_NAMES.en[kind] }).waitFor();
        }
        await expectText(page.locator(".col-count"), "0 documents", "blank count");
        // Primary creates a linked document by default.
        await page.locator(".col-primary-btn").click();
        const newItemWrites = () =>
          fixture.itemWrites.filter(
            (w) =>
              w.method === "POST" &&
              w.path.startsWith("/api/collections/") &&
              w.path.endsWith("/items"),
          );
        await waitForCondition(() => newItemWrites().length === 1, "new document POST");
        const created = newItemWrites()[0];
        assert.equal(created.body.create_document, true);
        await page.locator(".col-title-link").filter({ hasText: "Untitled" }).waitFor();
        // Standalone creation lives in overflow.
        await page.getByRole("button", { name: "More actions" }).click();
        await page.getByRole("menuitem", { name: "Add standalone item" }).click();
        await waitForCondition(() => newItemWrites().length === 2, "standalone item POST");
        const second = newItemWrites()[1];
        assert.equal(second.body.create_document, false);
      });
    },
  );

  await scenario("table view, filter draft, active-only chips and clear", async () => {
    await withPage(browser, {}, async ({ page, fixture }) => {
      await openCollection(page, "Roadmap");
      await expectText(page.locator(".col-count"), "1 document · 4 standalone", "mixed count");
      await page.locator(".col-table").waitFor();
      assert.equal(await page.locator(".col-table tbody tr").count(), 5);
      assert.equal(await page.locator(".col-chip-clear").count(), 0, "no chips at rest");
      // Horizontal hairlines only, no vertical cell borders.
      const borders = await page
        .locator(".col-table td")
        .first()
        .evaluate((el) => {
          const s = getComputedStyle(el);
          return {
            left: s.borderLeftWidth,
            right: s.borderRightWidth,
            bottom: s.borderBottomWidth,
          };
        });
      assert.equal(borders.left, "0px");
      assert.equal(borders.right, "0px");
      assert.equal(borders.bottom, "1px");
      const tableHead = await page
        .locator(".col-table th")
        .first()
        .evaluate((el) => ({
          height: Math.round(el.getBoundingClientRect().height),
        }));
      assert.ok(
        tableHead.height >= 32 && tableHead.height <= 40,
        `header height ${tableHead.height}`,
      );
      const rowHeight = await page
        .locator(".col-table tbody tr")
        .first()
        .evaluate((el) => Math.round(el.getBoundingClientRect().height));
      assert.ok(rowHeight >= 40, `row height ${rowHeight}`);

      // Filter editor is local draft until Save view; chip appears only when a clause exists.
      await page.getByRole("button", { name: "Filter", exact: true }).click();
      await page.locator(".col-builder-panel").waitFor();
      await page.getByRole("button", { name: "Add filter" }).click();
      const valueInput = page.locator('.col-filter-row input[aria-label="Filter value"]');
      await valueInput.fill("Kick");
      await waitForCondition(
        () =>
          fixture.queries.some(
            (q) =>
              q.id === "c1" &&
              Array.isArray(q.body.filters?.clauses) &&
              q.body.filters.clauses[0]?.op === "contains" &&
              q.body.filters.clauses[0]?.value === "Kick",
          ),
        "filtered query sent",
      );
      await page.locator(".col-active-filters .col-filter-chip").waitFor();
      await waitForCondition(
        async () => (await page.locator(".col-table tbody tr").count()) === 1,
        "filtered table has one row",
      );
      await waitForCondition(
        async () => (await page.locator(".col-count-full").textContent()) === "1 of 5 items",
        "desktop filtered matched count",
      );
      assert.equal(
        await page.locator(".col-count").getAttribute("aria-label"),
        "1 document · 4 standalone",
        "accessible full breakdown retained while filtered",
      );
      assert.ok(await page.locator(".col-view-dirty-note").isVisible(), "dirty view notice");
      // Chips clear when filters cleared.
      await page.locator(".col-chip-clear").click();
      await waitForCondition(
        async () => (await page.locator(".col-filter-chip").count()) === 0,
        "chips removed",
      );
      await page.keyboard.press("Escape");
    });
  });

  await scenario(
    "saved view clearing final filter sends explicit empty filters before save",
    async () => {
      await withPage(browser, { fixtureOptions: SAVED_VIEW_FIXTURE }, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.locator(".col-table").waitFor();
        await waitForCondition(
          async () => (await page.locator(".col-table tbody tr").count()) === 4,
          "saved filter applied",
        );
        const before = fixture.queries.length;
        await page.locator(".col-chip-clear").click();
        await waitForCondition(
          () =>
            fixture.queries.slice(before).some(
              (q) =>
                q.id === "c1" &&
                Object.prototype.hasOwnProperty.call(q.body, "filters") &&
                Array.isArray(q.body.filters) &&
                q.body.filters.length === 0 &&
                Array.isArray(q.body.sorts) &&
                q.body.sorts.length === 1,
            ),
          "explicit empty filters query",
        );
        await waitForCondition(
          async () => (await page.locator(".col-table tbody tr").count()) === 5,
          "cleared filter shows all rows",
        );
        await page.locator(".col-view-tab-menu").click();
        await page.locator(".col-view-menu").getByRole("menuitem", { name: "Save view" }).click();
        await waitForCondition(
          () =>
            fixture.mutations.some(
              (m) => m.method === "PUT" && m.path === "/api/collections/c1",
            ),
          "save view PUT",
        );
        const saved = fixture.mutations
          .filter((m) => m.method === "PUT" && m.path === "/api/collections/c1")
          .at(-1);
        const view = saved.body.views.find((v) => v.id === "view-saved");
        assert.deepEqual(view.filters, []);
        assert.equal(view.sorts.length, 1);
      });
    },
  );

  await scenario(
    "saved view clearing final sort sends explicit empty sorts before save",
    async () => {
      await withPage(browser, { fixtureOptions: SAVED_VIEW_FIXTURE }, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.locator(".col-table").waitFor();
        await waitForCondition(
          async () => (await page.locator(".col-table tbody tr").count()) === 4,
          "saved filter applied",
        );
        const before = fixture.queries.length;
        await page.getByRole("button", { name: "Sort", exact: true }).click();
        await page.locator(".col-sorts-builder").waitFor();
        await page.getByRole("button", { name: "Remove sort", exact: true }).click();
        await waitForCondition(
          () =>
            fixture.queries.slice(before).some(
              (q) =>
                q.id === "c1" &&
                Object.prototype.hasOwnProperty.call(q.body, "sorts") &&
                Array.isArray(q.body.sorts) &&
                q.body.sorts.length === 0 &&
                Array.isArray(q.body.filters?.clauses) &&
                q.body.filters.clauses.length === 1,
            ),
          "explicit empty sorts query",
        );
        await waitForCondition(
          async () => (await page.locator(".col-table tbody tr").count()) === 4,
          "filter still applied after sort clear",
        );
        await waitForCondition(
          async () =>
            ((await page.locator(".col-table tbody tr").first().textContent()) ?? "").includes(
              "Kickoff",
            ),
          "default order restored",
        );
        await page.keyboard.press("Escape");
        await page.locator(".col-sorts-builder").waitFor({ state: "hidden" });
        await page.locator(".col-view-tab-menu").click();
        await page.locator(".col-view-menu").getByRole("menuitem", { name: "Save view" }).click();
        await waitForCondition(
          () =>
            fixture.mutations.some(
              (m) => m.method === "PUT" && m.path === "/api/collections/c1",
            ),
          "save view PUT",
        );
        const saved = fixture.mutations
          .filter((m) => m.method === "PUT" && m.path === "/api/collections/c1")
          .at(-1);
        const view = saved.body.views.find((v) => v.id === "view-saved");
        assert.equal(view.filters.length, 1);
        assert.deepEqual(view.sorts, []);
      });
    },
  );

  await scenario(
    "viewer read-only preview clears final filter and sort with explicit empty arrays",
    async () => {
      await withPage(
        browser,
        { role: "viewer", fixtureOptions: SAVED_VIEW_FIXTURE },
        async ({ page, fixture }) => {
          await openCollection(page, "Roadmap");
          await page.locator(".col-table").waitFor();
          await page.locator(".col-readonly-badge").waitFor();
          await waitForCondition(
            async () => (await page.locator(".col-table tbody tr").count()) === 4,
            "saved filter applied to viewer",
          );
          const before = fixture.queries.length;
          await page.locator(".col-chip-clear").click();
          await waitForCondition(
            () =>
              fixture.queries.slice(before).some(
                (q) =>
                  q.id === "c1" &&
                  Object.prototype.hasOwnProperty.call(q.body, "filters") &&
                  Array.isArray(q.body.filters) &&
                  q.body.filters.length === 0 &&
                  Array.isArray(q.body.sorts) &&
                  q.body.sorts.length === 1,
              ),
            "viewer explicit empty filters query",
          );
          await waitForCondition(
            async () => (await page.locator(".col-table tbody tr").count()) === 5,
            "viewer sees all rows after filter clear",
          );
          const afterFilter = fixture.queries.length;
          await page.getByRole("button", { name: "Sort", exact: true }).click();
          await page.locator(".col-sorts-builder").waitFor();
          await page.getByRole("button", { name: "Remove sort", exact: true }).click();
          await waitForCondition(
            () =>
              fixture.queries.slice(afterFilter).some(
                (q) =>
                  q.id === "c1" &&
                  Object.prototype.hasOwnProperty.call(q.body, "sorts") &&
                  Array.isArray(q.body.sorts) &&
                  q.body.sorts.length === 0 &&
                  Array.isArray(q.body.filters) &&
                  q.body.filters.length === 0,
              ),
            "viewer explicit empty sorts query",
          );
          assert.equal(
            fixture.mutations.filter(
              (m) => m.method === "PUT" && m.path === "/api/collections/c1",
            ).length,
            0,
            "viewer preview never saves views",
          );
        },
      );
    },
  );

  await scenario(
    "peek edits property and title with exact CAS tokens and Ack updates",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.locator(".col-table").waitFor();
        await openPeekFor(page, "Kickoff");
        const statusField = page.locator('.col-peek-field[data-prop-id="status"]');
        assert.equal(await statusField.locator("select").count(), 0, "no native select in peek");
        await chooseOption(page, statusField.locator(".col-select-pill"), "Done");
        await waitForCondition(
          () => fixture.itemWrites.some((w) => w.method === "PUT" && w.itemId === "r1"),
          "item update sent",
        );
        const write = lastItemWrite(fixture, "c1", "r1");
        assert.equal(write.body.expected_collection_rev, 1);
        assert.equal(write.body.expected_item_rev, 1);
        assert.equal(write.body.expected_note_rev, 2);
        assert.equal(write.body.expected_properties_rev, 0);
        assert.deepEqual(write.body.values, { status: "Done" });
        await waitForCondition(
          async () => (await statusField.locator(".option-menu-value").textContent()) === "Done",
          "status saved",
        );
        // Title edit in peek (linked requires N + B).
        const titleInput = page.locator(".col-peek-title-input");
        await titleInput.fill("Kickoff renamed");
        await titleInput.press("Enter");
        await waitForCondition(
          () =>
            fixture.itemWrites.some(
              (w) => w.method === "PUT" && w.itemId === "r1" && w.body.title === "Kickoff renamed",
            ),
          "title update sent",
        );
        const titleWrite = fixture.itemWrites.find(
          (w) => w.method === "PUT" && w.itemId === "r1" && w.body.title === "Kickoff renamed",
        );
        assert.equal(titleWrite.body.expected_note_rev, 2);
        assert.ok(typeof titleWrite.body.expected_content_rev === "number");
        assert.equal(fixture.notes.get("n-linked").title, "Kickoff renamed");
        await page.keyboard.press("Escape");
        await page.locator(".col-peek").waitFor({ state: "hidden" });
        await page.locator(".col-title-link").filter({ hasText: "Kickoff renamed" }).waitFor();
      });
    },
  );

  await scenario(
    "failed property 503 + peer refresh + retry conflicts and shows server value",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.locator(".col-table").waitFor();
        await openPeekFor(page, "Kickoff");
        fixture.controls.failNextItemPut = { status: 503, detail: "Storage unavailable" };
        const noteField = page.locator('.col-peek-field[data-prop-id="note"]');
        const input = noteField.locator("input");
        await input.fill("Mine draft");
        await input.press("Enter");
        await waitForCondition(
          () => fixture.itemWrites.some((w) => w.method === "PUT" && w.itemId === "r1"),
          "failed write sent",
        );
        await noteField.locator(".col-cell-error").waitFor();
        const first = lastItemWrite(fixture, "c1", "r1");
        assert.equal(first.body.expected_properties_rev, 0);
        assert.equal(first.body.expected_note_rev, 2);
        // Peer edits the same note property and bumps collection content_rev.
        fixture.setNoteProperty("n-linked", "note", "Peer!");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitForCondition(
          async () => (await input.inputValue()) === "Mine draft",
          "dirty draft survives refresh",
        );
        // Retry keeps the original captured base and receives 409.
        await noteField.locator(".col-cell-retry").click();
        await noteField.locator(".col-cell-conflict").waitFor();
        const retry = lastItemWrite(fixture, "c1", "r1");
        assert.equal(retry.body.expected_properties_rev, 0);
        const conflictText = await noteField.locator(".col-cell-conflict").textContent();
        assert.ok(conflictText.includes("Peer!"), `conflict shows server value: ${conflictText}`);
        // Use server value keeps the peer edit.
        await noteField.getByRole("button", { name: "Use server value" }).click();
        await waitForCondition(
          async () => (await input.inputValue()) === "Peer!",
          "server value kept",
        );
        assert.equal(fixture.noteProps.get("n-linked").properties.note, "Peer!");
      });
    },
  );

  await scenario(
    "failed title 503 + peer + retry conflicts; same-origin retry succeeds",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.locator(".col-table").waitFor();
        await openPeekFor(page, "Kickoff");
        fixture.controls.failNextTitle = { status: 503, detail: "Storage unavailable" };
        const titleInput = page.locator(".col-peek-title-input");
        await titleInput.fill("My title");
        await titleInput.press("Enter");
        await waitForCondition(
          () => fixture.itemWrites.some((w) => w.method === "PUT" && w.body.title === "My title"),
          "title write sent",
        );
        await page.locator(".col-peek .col-cell-error").waitFor();
        const first = fixture.itemWrites.find((w) => w.body.title === "My title");
        assert.equal(first.body.expected_note_rev, 2);
        assert.equal(first.body.expected_content_rev, 1);
        // No peer change: retry succeeds with the same pinned tokens.
        await page.locator(".col-peek .col-cell-retry").click();
        await waitForCondition(
          () => fixture.notes.get("n-linked").title === "My title",
          "same-origin retry committed",
        );
        await waitForCondition(
          async () => (await page.locator(".col-peek .col-cell-state.saved").count()) > 0,
          "title saved indicator",
        );
        // Now fail a fresh title edit, have a peer rename, and retry -> 409.
        fixture.controls.failNextTitle = { status: 503, detail: "Storage unavailable" };
        await titleInput.fill("Second mine");
        await titleInput.press("Enter");
        await waitForCondition(
          () => fixture.itemWrites.some((w) => w.body.title === "Second mine"),
          "second title write sent",
        );
        fixture.setNoteTitle("n-linked", "Peer title");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitForCondition(
          async () => (await titleInput.inputValue()) === "Second mine",
          "draft kept",
        );
        await page.locator(".col-peek .col-cell-retry").click();
        await page.locator(".col-peek .col-cell-conflict").waitFor();
        const conflictText = await page.locator(".col-peek .col-cell-conflict").textContent();
        assert.ok(
          conflictText.includes("Peer title"),
          `title conflict shows server: ${conflictText}`,
        );
        await page.locator(".col-peek").getByRole("button", { name: "Use server value" }).click();
        await waitForCondition(
          async () => (await titleInput.inputValue()) === "Peer title",
          "title server kept",
        );
      });
    },
  );

  await scenario(
    "content-only peer change: fresh title succeeds, failed draft conflicts",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.locator(".col-table").waitFor();
        // Peer edits r2 (standalone) which changes collection content_rev but not r1 linked tokens.
        fixture.editStandaloneItem("c1", "r2", { note: "peer r2" });
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitForCondition(
          () => fixture.queries.filter((q) => q.id === "c1").length >= 2,
          "refresh query sent",
        );
        await openPeekFor(page, "Kickoff");
        const titleInput = page.locator(".col-peek-title-input");
        await titleInput.fill("Fresh after content");
        await titleInput.press("Enter");
        await waitForCondition(
          () => fixture.notes.get("n-linked").title === "Fresh after content",
          "fresh title committed with refreshed content token",
        );
        const write = fixture.itemWrites.find((w) => w.body.title === "Fresh after content");
        assert.equal(write.body.expected_content_rev, 2);
        assert.equal(write.body.expected_note_rev, 2);
        // Now fail a title edit, then peer bumps content only; retry keeps original content guard -> 409.
        fixture.controls.failNextTitle = { status: 503, detail: "Storage unavailable" };
        await titleInput.fill("Stale title");
        await titleInput.press("Enter");
        await waitForCondition(
          () => fixture.itemWrites.some((w) => w.body.title === "Stale title"),
          "stale title sent",
        );
        fixture.editStandaloneItem("c1", "r2", { note: "peer r2 again" });
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitForCondition(
          async () => (await titleInput.inputValue()) === "Stale title",
          "draft kept",
        );
        await page.locator(".col-peek .col-cell-retry").click();
        await page.locator(".col-peek .col-cell-conflict").waitFor();
        const conflict = await page.locator(".col-peek .col-cell-conflict").textContent();
        assert.ok(conflict.includes("Fresh after content"), `server title retained: ${conflict}`);
      });
    },
  );

  await scenario(
    "link documents picker keeps renamed off-search selections via ids check",
    async () => {
      await withPage(
        browser,
        { fixtureOptions: { manyNotes: true } },
        async ({ page, fixture }) => {
          await openCollection(page, "Roadmap");
          await page.getByRole("button", { name: "More actions" }).click();
          await page.getByRole("menuitem", { name: "Link documents" }).click();
          await page.locator(".col-link-docs-dlg").waitFor();
          await page.locator(".col-link-docs-list .col-link-docs-item").first().waitFor();
          // Search and select Candidate 001 (off-search after rename later).
          const search = page.locator(".col-link-docs-search");
          await search.fill("Candidate 001");
          await page.getByRole("checkbox", { name: "Candidate 001" }).check();
          // Select another document from a different query.
          await search.fill("Candidate 002");
          await page.getByRole("checkbox", { name: "Candidate 002" }).check();
          // Rename Candidate 001 so it no longer matches any visible search.
          fixture.notes.get("cand-001").title = "Zzz renamed 001";
          const idsChecksBefore = fixture.candidateRequests.filter((query) =>
            query.includes("ids="),
          ).length;
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await waitForCondition(
            () =>
              fixture.candidateRequests.filter((query) => query.includes("ids=")).length >
                idsChecksBefore &&
              fixture.candidateRequests.some(
                (query) => query.includes("ids=") && query.includes("cand-001"),
              ),
            "off-search selection ids revalidation request completed",
          );
          await expectText(
            page.locator(".col-link-docs-selection"),
            "2 of 100 selected",
            "selection kept",
          );
          await waitForCondition(
            async () =>
              (await page
                .locator(".col-link-docs-item")
                .filter({ hasText: "Zzz renamed 001" })
                .count()) === 0,
            "renamed off-search row is not in the visible list",
          );
          assert.ok(
            fixture.candidateRequests.some(
              (query) => query.includes("ids=") && query.includes("cand-001"),
            ),
            "off-search selection revalidated through ids request",
          );
          const submit = page
            .locator(".col-link-docs-form")
            .getByRole("button", { name: /Link 2 document/ });
          await submit.click();
          await waitForCondition(
            () => fixture.itemWrites.some((w) => w.path === "/api/collections/c1/attach-notes"),
            "attach notes sent",
          );
          const attach = fixture.itemWrites.find(
            (w) => w.path === "/api/collections/c1/attach-notes",
          );
          assert.deepEqual(new Set(attach.body.note_ids), new Set(["cand-001", "cand-002"]));
          assert.equal(attach.body.expected_collection_rev, 1);
          await page.locator(".col-link-docs-dlg").waitFor({ state: "hidden" });
          await expectText(
            page.locator(".col-count"),
            "3 documents · 4 standalone",
            "attached counts",
          );
        },
      );
    },
  );

  await scenario(
    "property manager adds field and renames/clears option values with notices",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.getByRole("button", { name: "Properties", exact: true }).click();
        await page.getByRole("button", { name: "Manage properties" }).click();
        await page.locator(".col-prop-manager").waitFor();
        // Add a new text field.
        await page.locator(".col-add-prop-form").getByLabel("Property name").fill("Owner");
        await page
          .locator(".col-add-prop-form")
          .getByRole("button", { name: "Add property" })
          .click();
        await waitForCondition(
          () =>
            fixture.mutations.some((m) => m.method === "PUT" && m.path === "/api/collections/c1"),
          "schema save sent",
        );
        const schemaSave = fixture.mutations.filter((m) => m.method === "PUT").at(-1);
        assert.ok(schemaSave.body.properties.some((p) => p.id === "owner" && p.name === "Owner"));
        assert.ok(Array.isArray(schemaSave.body.expected_properties));
        assert.equal(schemaSave.body.expected_collection_rev, 1);
        await page.locator('.col-prop-row[data-prop-id="owner"]').waitFor();
        // Rename option Todo -> Started with remap.
        const statusRow = page.locator('.col-prop-row[data-prop-id="status"]');
        const firstOption = statusRow.locator(".col-option-row").first();
        const optionInput = firstOption.locator('input[aria-label="Option value"]');
        await optionInput.fill("Started");
        await firstOption.getByRole("button", { name: "Apply" }).click();
        await waitForCondition(
          () =>
            fixture.mutations.some(
              (m) => m.method === "PUT" && m.body.option_remaps?.status?.Todo === "Started",
            ),
          "option rename remap sent",
        );
        await expectText(
          page.locator(".col-prop-manager"),
          "Renamed option values in this collection. The original workspace option remains.",
          "rename notice",
        );
        assert.equal(
          fixture.globalProps.get("status").options.some((o) => o.value === "Todo"),
          true,
        );
        assert.equal(
          fixture.notes.get("n-linked") && fixture.noteProps.get("n-linked").properties.status,
          "Started",
        );
        // Remove Started option with clear remap (new option is appended canonically after globals).
        const updatedOptionRow = statusRow.locator(".col-option-row").last();
        await updatedOptionRow.getByRole("button", { name: "Remove option" }).click();
        await updatedOptionRow.locator(".col-option-remove .btn.danger").click();
        await waitForCondition(
          () =>
            fixture.mutations.some(
              (m) =>
                m.method === "PUT" &&
                "Started" in (m.body.option_remaps?.status ?? {}) &&
                m.body.option_remaps.status.Started === null,
            ),
          "option clear remap sent",
        );
        await expectText(
          page.locator(".col-prop-manager"),
          "Cleared option values in this collection. The original workspace option remains.",
          "clear notice",
        );
        assert.equal(fixture.noteProps.get("n-linked").properties.status, undefined);
      });
    },
  );

  await scenario(
    "calendar view setup asks for date field, renders undated agenda and today",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.getByRole("button", { name: "View actions" }).click();
        await page.getByRole("menuitem", { name: "Calendar", exact: true }).click();
        await page.locator(".col-view-dlg").waitFor();
        await page.locator(".col-view-dlg select").selectOption("due");
        await page.locator(".col-view-dlg").getByRole("button", { name: "Save" }).click();
        await waitForCondition(
          () =>
            fixture.mutations.some(
              (m) =>
                m.method === "PUT" &&
                m.body.views?.some((v) => v.kind === "calendar" && v.date_property_id === "due"),
            ),
          "calendar view saved",
        );
        await page.locator(".col-calendar").waitFor();
        await page.locator(".col-cal-grid").waitFor();
        assert.equal(await page.locator(".col-cal-weekday").count(), 7);
        await page.locator(".col-cal-undated").waitFor();
        await page.getByRole("button", { name: "Previous month" }).click();
        await waitForCondition(
          () =>
            fixture.queries.some(
              (q) =>
                q.body.date_from &&
                typeof q.body.expected_collection_rev === "number" &&
                typeof q.body.expected_content_rev === "number",
            ),
          "calendar range query uses S/B",
        );
      });
    },
  );

  await scenario("board, gallery and list views render items and open peek", async () => {
    await withPage(browser, {}, async ({ page }) => {
      await openCollection(page, "Roadmap");
      await page.getByRole("tab", { name: "Board", exact: true }).click();
      await page.locator(".col-board").waitFor();
      const lanes = page.locator(".col-board-col");
      assert.ok((await lanes.count()) >= 3, "board lanes exist");
      await page.locator(".col-card-title").filter({ hasText: "Kickoff" }).click();
      await page.locator(".col-peek").waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("tab", { name: "Gallery", exact: true }).click();
      await page.locator(".col-gallery").waitFor();
      await page.locator(".col-gallery-title").filter({ hasText: "Kickoff" }).click();
      await page.locator(".col-peek").waitFor();
      await page.keyboard.press("Escape");
      await page.getByRole("tab", { name: "List", exact: true }).click();
      await page.locator(".col-list").waitFor();
      assert.equal(await page.locator(".col-list-row").count(), 5);
      await page.locator(".col-list-open").first().click();
      await page.locator(".col-peek").waitFor();
      await page.getByRole("button", { name: "Close" }).click();
      await page.locator(".col-peek").waitFor({ state: "hidden" });
    });
  });

  await scenario("separate detach and permanent standalone delete confirmations", async () => {
    await withPage(browser, {}, async ({ page, fixture }) => {
      await openCollection(page, "Roadmap");
      await page.locator(".col-table").waitFor();
      // linked item -> remove from collection (document remains)
      const linkedRow = page.locator(".col-table tbody tr").filter({ hasText: "Kickoff" });
      await linkedRow.locator(".col-row-menu-btn").click();
      await page.getByRole("menuitem", { name: "Remove from collection" }).click();
      await page.locator(".col-confirm-dlg").waitFor();
      assert.match(
        await page.locator(".col-confirm-dlg").textContent(),
        /The document and its workspace properties will remain/,
      );
      await page
        .locator(".col-confirm-dlg")
        .getByRole("button", { name: "Remove from collection" })
        .click();
      await waitForCondition(
        () => fixture.itemWrites.some((w) => w.method === "DELETE" && w.itemId === "r1"),
        "detach delete sent",
      );
      await waitForCondition(
        async () =>
          (await page.locator(".col-title-link").filter({ hasText: "Kickoff" }).count()) === 0,
        "linked item detached",
      );
      assert.ok(fixture.notes.has("n-linked"), "document kept after detach");
      // standalone item -> permanent delete
      const standaloneRow = page.locator(".col-table tbody tr").filter({ hasText: "Review" });
      await standaloneRow.locator(".col-row-menu-btn").click();
      await page.getByRole("menuitem", { name: "Permanently delete standalone item" }).click();
      await page.locator(".col-confirm-dlg").waitFor();
      const text = await page.locator(".col-confirm-dlg").textContent();
      assert.match(text, /Permanently delete this standalone item\? This cannot be undone/);
      await page
        .locator(".col-confirm-dlg")
        .getByRole("button", { name: "Permanently delete standalone item" })
        .click();
      await waitForCondition(
        () => fixture.itemWrites.some((w) => w.method === "DELETE" && w.itemId === "r2"),
        "standalone delete sent",
      );
      await waitForCondition(
        async () =>
          (await page.locator(".col-title-link").filter({ hasText: "Review" }).count()) === 0,
        "standalone item deleted",
      );
    });
  });

  await scenario(
    "cross-tab sync refreshes collection and document strip via BroadcastChannel",
    async () => {
      await runCrossTabSync(browser, false);
    },
  );

  await scenario(
    "mobile 390px KO/EN light/dark matrix has 44px targets and no overflow",
    async () => {
      for (const lang of ["en", "ko"]) {
        for (const theme of ["light", "dark"]) {
          await withPage(browser, { width: 390, height: 844, lang, theme }, async ({ page }) => {
            await openCollection(page, lang === "ko" ? "Roadmap" : "Roadmap");
            await page.locator(".col-table").waitFor();
            await assertNoHorizontalOverflow(page, `${lang} ${theme} table`);
            await assertTouchTargets(
              page,
              [
                ".col-primary-btn",
                ".col-header-more",
                ".col-view-tab",
                ".col-view-tab-menu",
                ".col-tool-btn",
                ".col-row-menu-btn",
              ],
              `${lang} ${theme} workspace targets`,
            );
            // open peek full-screen and check close + Korean cancel target
            await page.locator(".col-title-link").first().click();
            await page.locator(".col-peek").waitFor();
            await assertTouchTargets(
              page,
              [".col-peek-close", ".col-peek-open-doc"],
              `${lang} ${theme} peek targets`,
            );
            await assertNoHorizontalOverflow(page, `${lang} ${theme} peek`);
            await page.locator(".col-peek .col-peek-close").click();
            await page.locator(".col-peek").waitFor({ state: "hidden" });
            // Link dialog Korean/English cancel button is 44px.
            await page
              .getByRole("button", { name: lang === "ko" ? "더 많은 작업" : "More actions" })
              .click();
            await page
              .getByRole("menuitem", { name: lang === "ko" ? "문서 연결" : "Link documents" })
              .click();
            await page.locator(".col-link-docs-dlg").waitFor();
            await assertTouchTargets(
              page,
              [".col-dlg-actions .btn", ".col-link-docs-search"],
              `${lang} ${theme} link dialog targets`,
            );
            await page.getByRole("button", { name: lang === "ko" ? "취소" : "Cancel" }).click();
            await page.locator(".col-link-docs-dlg").waitFor({ state: "hidden" });
            await assertNoHorizontalOverflow(page, `${lang} ${theme} final`);
            await page.goto("https://example.invalid/?workspace=w&note=n-linked");
            await page.locator("#note-title").waitFor();
            await page.locator(".nprops-strip").waitFor();
            const strip = await page.locator(".nprops-strip").evaluate((el) => {
              const s = getComputedStyle(el);
              const row = el.querySelector(".nprops-row");
              const chip = el.querySelector(".nprops-chip");
              const rs = row ? getComputedStyle(row) : null;
              const cs = chip ? getComputedStyle(chip) : null;
              return {
                bg: s.backgroundColor,
                borderTop: s.borderTopWidth,
                borderLeft: s.borderLeftWidth,
                borderRight: s.borderRightWidth,
                shadow: s.boxShadow,
                rowColumns: rs?.gridTemplateColumns ?? "",
                chipHeight: chip ? chip.getBoundingClientRect().height : 0,
                chipBorder: cs?.borderTopWidth ?? "",
                chipBg: cs?.backgroundColor ?? "",
              };
            });
            assert.ok(
              strip.bg === "rgba(0, 0, 0, 0)" || strip.bg === "transparent",
              `${lang} ${theme} strip background transparent (${strip.bg})`,
            );
            assert.equal(strip.borderTop, "0px");
            assert.equal(strip.borderLeft, "0px");
            assert.equal(strip.borderRight, "0px");
            assert.equal(strip.shadow, "none");
            assert.ok(
              strip.rowColumns.startsWith("88px"),
              `${lang} ${theme} mobile property grid ${strip.rowColumns}`,
            );
            assert.ok(
              strip.chipHeight >= 44,
              `${lang} ${theme} mobile membership chip ${strip.chipHeight}`,
            );
            assert.equal(strip.chipBorder, "0px");
            assert.ok(
              strip.chipBg !== "rgba(0, 0, 0, 0)" && strip.chipBg !== "transparent",
              `${lang} ${theme} membership chip subtle surface`,
            );
            await assertNoHorizontalOverflow(page, `${lang} ${theme} strip`);
            // Second Korean/English cancel action: add-property dialog from the strip.
            await page.locator(".nprops-add-btn").click();
            await page.locator(".nprops-add-dlg").waitFor();
            await page
              .locator(".nprops-add-dlg .nprops-tab")
              .filter({ hasText: lang === "ko" ? "새 속성" : "New" })
              .click();
            await assertTouchTargets(
              page,
              [".nprops-add-dlg .col-dlg-actions .btn", ".nprops-add-dlg .col-dlg-head .btn.icon"],
              `${lang} ${theme} add-property dialog targets`,
            );
            const addCancel = page
              .locator(".nprops-add-dlg")
              .getByRole("button", { name: lang === "ko" ? "취소" : "Cancel", exact: true });
            const addCancelBox = await addCancel.boundingBox();
            assert.ok(
              addCancelBox && addCancelBox.width >= 44 && addCancelBox.height >= 44,
              `${lang} ${theme} add-property cancel ${Math.round(addCancelBox?.width ?? 0)}x${Math.round(addCancelBox?.height ?? 0)} < 44px`,
            );
            await assertNoHorizontalOverflow(page, `${lang} ${theme} add-property dialog`);
            await addCancel.click();
            await page.locator(".nprops-add-dlg").waitFor({ state: "hidden" });
          });
        }
      }
    },
  );

  await scenario(
    "Round 5 fresh property and title acknowledgments then peer refresh shows peer",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.locator(".col-table").waitFor();
        const noteCell = page
          .locator(".col-table tbody tr")
          .filter({ hasText: "Kickoff" })
          .locator('.col-cell[data-prop="note"] input');
        await noteCell.fill("Fresh property");
        await noteCell.press("Enter");
        await waitForCondition(
          () => fixture.noteProps.get("n-linked").properties.note === "Fresh property",
          "fresh property committed",
        );
        fixture.setNoteProperty("n-linked", "note", "Peer property");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitForCondition(
          async () => (await noteCell.inputValue()) === "Peer property",
          "peer property refresh shown",
        );
        await openPeekFor(page, "Kickoff");
        const titleInput = page.locator(".col-peek-title-input");
        await titleInput.fill("Fresh title");
        await titleInput.press("Enter");
        await waitForCondition(
          () => fixture.notes.get("n-linked").title === "Fresh title",
          "fresh title committed",
        );
        fixture.setNoteTitle("n-linked", "Peer title");
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await waitForCondition(
          async () => (await titleInput.inputValue()) === "Peer title",
          "peer title refresh shown",
        );
      });
    },
  );

  await scenario(
    "failed property same-origin retry commits own draft with pinned revision",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openCollection(page, "Roadmap");
        await page.locator(".col-table").waitFor();
        await openPeekFor(page, "Kickoff");
        fixture.controls.failNextItemPut = { status: 503, detail: "Storage unavailable" };
        const field = page.locator('.col-peek-field[data-prop-id="note"]');
        const input = field.locator("input");
        await input.fill("Own draft");
        await input.press("Enter");
        await field.locator(".col-cell-error").waitFor();
        await field.locator(".col-cell-retry").click();
        await waitForCondition(
          () => fixture.noteProps.get("n-linked").properties.note === "Own draft",
          "own draft retried",
        );
        const writes = fixture.itemWrites.filter(
          (w) =>
            w.method === "PUT" &&
            w.path === "/api/collections/c1/items/r1" &&
            w.body.values?.note === "Own draft",
        );
        assert.equal(writes.length, 2);
        assert.equal(writes[0].body.expected_properties_rev, 0);
        assert.equal(writes[1].body.expected_properties_rev, 0);
        assert.equal(writes[1].body.expected_note_rev, 2);
        await waitForCondition(
          async () => (await field.locator(".col-cell-error").count()) === 0,
          "error cleared",
        );
      });
    },
  );

  await scenario("Korean IME composition blocks Enter commit until composition ends", async () => {
    for (const surface of ["peek-title", "table-property", "strip-property"]) {
      await withPage(browser, {}, async ({ page, fixture }) => {
        if (surface === "peek-title") {
          await openCollection(page, "Roadmap");
          await page.locator(".col-table").waitFor();
          await openPeekFor(page, "Kickoff");
          const titleInput = page.locator(".col-peek-title-input");
          await titleInput.focus();
          await titleInput.dispatchEvent("compositionstart");
          await titleInput.fill("한글 제목");
          await titleInput.press("Enter");
          await page.waitForTimeout(400);
          assert.equal(
            fixture.itemWrites.some((w) => w.method === "PUT"),
            false,
            "no commit during composition",
          );
          await titleInput.dispatchEvent("compositionend");
          await titleInput.press("Enter");
          await waitForCondition(
            () => fixture.notes.get("n-linked").title === "한글 제목",
            "IME title committed after composition",
          );
          return;
        }
        if (surface === "table-property") {
          await openRoadmap(page);
          const input = page
            .locator(".col-table tbody tr")
            .filter({ hasText: "Kickoff" })
            .locator('.col-cell[data-prop="note"] input');
          await waitForCondition(
            async () => (await input.inputValue().catch(() => "")) === "Alpha",
            "table property loaded initial value",
          );
          await input.focus();
          await input.dispatchEvent("compositionstart");
          await input.fill("한글 메모");
          await input.press("Enter");
          await page.waitForTimeout(400);
          assert.equal(
            fixture.itemWrites.some((w) => w.method === "PUT"),
            false,
            "no table property commit during composition",
          );
          await input.dispatchEvent("compositionend");
          await input.press("Enter");
          await waitForCondition(
            () => fixture.noteProps.get("n-linked").properties.note === "한글 메모",
            "IME table property committed after composition",
          );
          assert.equal(
            fixture.itemWrites.filter((w) => w.method === "PUT").length,
            1,
            "single table property PUT after composition",
          );
          return;
        }
        await page.goto("https://example.invalid/?workspace=w&note=n-linked");
        await page.locator("#note-title").waitFor();
        await page.locator(".nprops-strip").waitFor();
        const more = page.locator(".nprops-more-btn");
        if (await more.count()) await more.click();
        const input = page.locator('.nprops-row[data-prop-id="note"] input');
        await waitForCondition(
          async () => (await input.inputValue().catch(() => "")) === "Alpha",
          "strip property loaded initial value",
        );
        await input.focus();
        await input.dispatchEvent("compositionstart");
        await input.fill("한글 속성");
        await input.press("Enter");
        await page.waitForTimeout(400);
        assert.equal(
          fixture.notePropertyWrites.length,
          0,
          "no strip property commit during composition",
        );
        await input.dispatchEvent("compositionend");
        await input.press("Enter");
        await waitForCondition(
          () => fixture.noteProps.get("n-linked").properties.note === "한글 속성",
          "IME strip property committed after composition",
        );
        assert.equal(
          fixture.notePropertyWrites.length,
          1,
          "single strip property PUT after composition",
        );
      });
    }
  });

  await scenario("viewer browses read-only with indicator and no create controls", async () => {
    await withPage(browser, { role: "viewer" }, async ({ page }) => {
      await openCollection(page, "Roadmap");
      await page.locator(".col-table").waitFor();
      await page.locator(".col-readonly-badge").waitFor();
      assert.equal(await page.locator(".col-primary-btn").count(), 0);
      assert.equal(await page.locator(".col-header-more").count(), 0);
      assert.equal(await page.locator(".col-cell-editor").count(), 0);
      assert.equal(await page.locator(".col-table tbody tr").count(), 5);
      await openPeekFor(page, "Kickoff");
      assert.equal(await page.locator(".col-peek-add-prop").count(), 0);
      assert.equal(await page.locator(".col-peek .property-option-select").count(), 0);
      assert.equal(await page.locator(".col-peek .col-option-trigger").count(), 0);
      assert.equal(await page.locator(".col-peek .col-peek-title-input").isDisabled(), true);
      await page.locator(".col-peek-open-doc").waitFor();
    });
  });

  await scenario(
    "multi select shows compact pills and opens a keyboard-checkbox popover",
    async () => {
      await withPage(browser, {}, async ({ page, fixture, network }) => {
        await openRoadmap(page);
        assert.equal(
          await page.locator(".col-table .col-multi-options").count(),
          0,
          "no raw checkbox rows at rest",
        );
        const row = page.locator(".col-table tbody tr").filter({ hasText: "Kickoff" });
        const trigger = row.locator('.col-cell[data-prop="tags"] .col-multi-trigger');
        await trigger.waitFor();
        assert.ok(
          (await trigger.textContent()).includes("RAG"),
          "selected tag rendered as colored pill",
        );
        assert.equal(await trigger.locator(".property-option").count(), 1, "compact pill count");
        await trigger.click();
        await page.locator(".col-multi-pop").waitFor();
        assert.equal(await page.locator(".col-multi-pop").getAttribute("role"), "dialog");
        assert.equal(await page.locator(".col-multi-pop").getAttribute("aria-label"), "Tags");
        await page
          .locator(".col-multi-pop .col-check-inline")
          .filter({ hasText: "Wiki" })
          .locator("input")
          .check();
        await waitForItemPuts(network, 1, "multi select save");
        const put = itemPuts(network)[0];
        assert.deepEqual(put.body.values, { tags: ["RAG", "Wiki"] });
        assert.equal(put.status, 200);
        await waitForCondition(
          () =>
            JSON.stringify(fixture.noteProps.get("n-linked").properties.tags) ===
            JSON.stringify(["RAG", "Wiki"]),
          "tags persisted",
        );
        await page.keyboard.press("Escape");
        await page.locator(".col-multi-pop").waitFor({ state: "hidden" });
        // Keyboard focus opens the same checkbox editor for another row.
        const reviewTrigger = page
          .locator(".col-table tbody tr")
          .filter({ hasText: "Review" })
          .locator('.col-cell[data-prop="tags"] .col-multi-trigger');
        await reviewTrigger.focus();
        await page.locator(".col-multi-pop").waitFor();
        const wiki = page
          .locator(".col-multi-pop .col-check-inline")
          .filter({ hasText: "Wiki" })
          .locator("input");
        assert.equal(await wiki.isChecked(), true);
        await page.keyboard.press("Escape");
        await page.locator(".col-multi-pop").waitFor({ state: "hidden" });
        await page.waitForTimeout(100);
        assert.equal(await page.locator(".col-table .col-multi-options").count(), 0);
      });
    },
  );

  await scenario(
    "custom option menu renders colored checkmarked pills, selects, clears and keeps legacy values",
    async () => {
      await withPage(browser, {}, async ({ page, fixture, network }) => {
        await openRoadmap(page);
        const reviewCell = page
          .locator(".col-table tbody tr")
          .filter({ hasText: "Review" })
          .locator('.col-cell[data-prop="status"]');
        const trigger = reviewCell.locator(".col-select-pill");
        await trigger.waitFor();
        assert.equal(await reviewCell.locator("select").count(), 0, "no native select in cell");
        assert.equal(await trigger.getAttribute("aria-label"), "Status");
        const triggerClass = (await trigger.getAttribute("class")) ?? "";
        assert.ok(triggerClass.includes("property-option"), "trigger is a property pill");
        assert.ok(triggerClass.includes("color-blue"), "trigger uses current option color");
        const triggerText = (await trigger.textContent()) ?? "";
        assert.ok(triggerText.includes("Doing"), "trigger shows current value");
        assert.ok(triggerText.includes("▾"), "trigger shows caret");
        await trigger.click();
        const menu = page.locator(".col-option-menu");
        await menu.waitFor();
        assert.equal(await menu.getAttribute("role"), "menu");
        for (const [value, color] of [
          ["Todo", "gray"],
          ["Doing", "blue"],
          ["Done", "green"],
        ]) {
          const item = menu.getByRole("menuitemradio", { name: value, exact: true });
          await item.waitFor();
          const pillClass = (await item.locator(".property-option").getAttribute("class")) ?? "";
          assert.ok(pillClass.includes(`color-${color}`), `${value} pill color ${color}`);
          assert.equal(
            await item.getAttribute("aria-checked"),
            value === "Doing" ? "true" : "false",
            `${value} checked state`,
          );
          assert.equal(
            await item.locator(".option-menu-check").textContent(),
            value === "Doing" ? "✓" : "",
            `${value} checkmark`,
          );
        }
        const clearItem = menu.getByRole("menuitem", { name: "Clear value", exact: true });
        await clearItem.waitFor();
        assert.ok(((await clearItem.textContent()) ?? "").includes("—"), "clear item shows dash");
        await menu.getByRole("menuitemradio", { name: "Done", exact: true }).click();
        await menu.waitFor({ state: "hidden" });
        await waitForItemPuts(network, 1, "status option menu select", "r2");
        assert.deepEqual(itemPuts(network, "r2")[0].body.values, { status: "Done" });
        await waitForCondition(
          async () =>
            ((await trigger.getAttribute("class")) ?? "").includes("color-green") &&
            ((await trigger.textContent()) ?? "").includes("Done"),
          "trigger reflects selected Done green",
        );
        await trigger.click();
        await menu.waitFor();
        await menu.getByRole("menuitem", { name: "Clear value", exact: true }).click();
        await menu.waitFor({ state: "hidden" });
        await waitForItemPuts(network, 2, "status option menu clear", "r2");
        assert.deepEqual(itemPuts(network, "r2")[1].body.values, { status: null });
        await waitForCondition(
          async () =>
            ((await trigger.getAttribute("class")) ?? "").includes("color-gray") &&
            ((await trigger.textContent()) ?? "").includes("—"),
          "trigger reflects cleared value",
        );
        const legacyTrigger = page
          .locator(".col-table tbody tr")
          .filter({ hasText: "Legacy status row" })
          .locator('.col-cell[data-prop="status"] .col-select-pill');
        await legacyTrigger.click();
        await menu.waitFor();
        const legacyItem = menu.getByRole("menuitemradio", {
          name: "Legacy option",
          exact: true,
        });
        await legacyItem.waitFor();
        assert.ok(
          ((await legacyItem.locator(".property-option").getAttribute("class")) ?? "").includes(
            "color-gray",
          ),
          "legacy value rendered as gray pill",
        );
        assert.equal(await legacyItem.getAttribute("aria-checked"), "true");
        assert.ok(
          ((await legacyItem.locator(".option-menu-check").textContent()) ?? "").includes("✓"),
          "legacy active value checkmark",
        );
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden" });
        assert.ok(fixture.item("c1", "r4").values.status === "Legacy option");
        await assertNoHorizontalOverflow(page, "option menu desktop");
      });
    },
  );

  await scenario(
    "document strip, filter value and option color menus share the Radix option menu",
    async () => {
      await withPage(browser, {}, async ({ page, fixture, network }) => {
        await page.goto("https://example.invalid/?workspace=w&note=n-linked");
        await page.locator("#note-title").waitFor();
        await page.locator(".nprops-strip").waitFor();
        const stripRow = page.locator('.nprops-row[data-prop-id="status"]');
        const stripTrigger = stripRow.locator(".nprops-select");
        await stripTrigger.waitFor();
        assert.equal(await stripRow.locator("select").count(), 0, "no native select in strip");
        assert.ok(
          ((await stripTrigger.getAttribute("class")) ?? "").includes("property-option"),
          "strip trigger is a property pill",
        );
        await chooseOption(page, stripTrigger, "Doing");
        await waitForCondition(
          () => fixture.noteProps.get("n-linked").properties.status === "Doing",
          "strip option saved",
        );
        await waitForCondition(
          async () => ((await stripTrigger.textContent()) ?? "").includes("Doing"),
          "strip trigger reflects Doing",
        );
        await chooseOption(page, stripTrigger, "Clear", "menuitem");
        await waitForCondition(
          () => !("status" in fixture.noteProps.get("n-linked").properties),
          "strip option cleared",
        );

        await openRoadmap(page);
        await page.getByRole("button", { name: "Filter", exact: true }).click();
        await page.locator(".col-builder-panel").waitFor();
        await page.getByRole("button", { name: "Add filter" }).click();
        const filterRow = page.locator(".col-filter-row").first();
        await filterRow
          .locator('select[aria-label="Filter field"]')
          .selectOption("property:status");
        const filterTrigger = filterRow.locator(".col-filter-select");
        await filterTrigger.waitFor();
        assert.equal(await filterTrigger.locator("select").count(), 0);
        await filterTrigger.click();
        const filterMenu = page.locator(".col-option-menu");
        await filterMenu.waitFor();
        const doingOption = filterMenu.getByRole("menuitemradio", { name: "Doing", exact: true });
        await doingOption.waitFor();
        assert.ok(
          ((await doingOption.locator(".property-option").getAttribute("class")) ?? "").includes(
            "color-blue",
          ),
          "filter option renders blue pill",
        );
        await doingOption.click();
        await filterMenu.waitFor({ state: "hidden" });
        await waitForCondition(
          () =>
            fixture.queries.some(
              (q) =>
                q.id === "c1" &&
                q.body.filters?.clauses?.[0]?.field?.id === "status" &&
                q.body.filters.clauses[0]?.value === "Doing",
            ),
          "filter select option query",
        );
        await waitForCondition(
          async () => ((await filterTrigger.textContent()) ?? "").includes("Doing"),
          "filter trigger reflects Doing",
        );
        await filterTrigger.click();
        await filterMenu.waitFor();
        await filterMenu.getByRole("menuitem", { name: "Clear value", exact: true }).click();
        await filterMenu.waitFor({ state: "hidden" });
        await waitForCondition(
          async () => ((await filterTrigger.textContent()) ?? "").includes("Choose option"),
          "filter trigger reflects cleared value",
        );
        await page.keyboard.press("Escape");
        await page.locator(".col-builder-panel").waitFor({ state: "hidden" });

        await page.getByRole("button", { name: "Properties", exact: true }).click();
        await page.locator(".col-manage-props-btn").click();
        await page.locator(".col-prop-manager").waitFor();
        const optionRow = page
          .locator('.col-prop-row[data-prop-id="status"] .col-option-row')
          .first();
        const colorTrigger = optionRow.locator(".col-option-color-select");
        await colorTrigger.waitFor();
        assert.equal(await optionRow.locator("select").count(), 0, "no native color select");
        await colorTrigger.click();
        const colorMenu = page.locator(".col-option-menu");
        await colorMenu.waitFor();
        const colorItems = colorMenu.getByRole("menuitemradio");
        assert.equal(await colorItems.count(), 8, "eight option colors");
        for (let index = 0; index < 8; index += 1) {
          const item = colorItems.nth(index);
          assert.equal(
            await item.locator(".property-option .option-menu-dot").count(),
            1,
            `color item ${index} renders a swatch dot`,
          );
        }
        const gray = colorMenu.getByRole("menuitemradio", { name: "Gray", exact: true });
        assert.equal(await gray.getAttribute("aria-checked"), "true");
        assert.ok(((await gray.locator(".option-menu-check").textContent()) ?? "").includes("✓"));
        await colorMenu.getByRole("menuitemradio", { name: "Purple", exact: true }).click();
        await colorMenu.waitFor({ state: "hidden" });
        await waitForCondition(
          async () =>
            ((await colorTrigger.getAttribute("class")) ?? "").includes("color-purple") &&
            ((await colorTrigger.textContent()) ?? "").includes("Purple"),
          "color trigger reflects Purple",
        );
        await optionRow.getByRole("button", { name: "Apply", exact: true }).click();
        await waitForCondition(
          () => fixture.globalProps.get("status").options[0].color === "purple",
          "option color saved",
        );
        await waitForCondition(
          () =>
            network.some(
              (n) => n.method === "PUT" && n.path === "/api/properties/status" && n.status === 200,
            ),
          "option color PUT accepted",
        );
        await assertNoHorizontalOverflow(page, "combined option menus desktop");
      });
    },
  );

  await scenario(
    "option menu supports keyboard Enter, Arrow keys, Escape and focus return",
    async () => {
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmap(page);
        const trigger = page
          .locator(".col-table tbody tr")
          .filter({ hasText: "Review" })
          .locator('.col-cell[data-prop="status"] .col-select-pill');
        await trigger.focus();
        await page.keyboard.press("Enter");
        const menu = page.locator(".col-option-menu");
        await menu.waitFor();
        await waitForCondition(
          async () => (await menu.locator("[data-highlighted]").count()) === 1,
          "option menu highlights an item",
        );
        for (let step = 0; step < 6; step += 1) {
          const highlighted = (await menu.locator("[data-highlighted]").first().textContent()) ?? "";
          if (highlighted.includes("Done")) break;
          await page.keyboard.press("ArrowDown");
          await page.waitForTimeout(40);
        }
        const highlighted = (await menu.locator("[data-highlighted]").first().textContent()) ?? "";
        assert.ok(highlighted.includes("Done"), `Arrow keys reach Done (got ${highlighted})`);
        await page.keyboard.press("Enter");
        await menu.waitFor({ state: "hidden" });
        await waitForCondition(
          () => fixture.item("c1", "r2").values.status === "Done",
          "keyboard option selection saved",
        );
        await waitForCondition(
          () =>
            page.evaluate(() =>
              Boolean(document.activeElement?.classList.contains("col-select-pill")),
            ),
          "focus returns to trigger after selection",
        );
        await trigger.focus();
        await page.keyboard.press("Space");
        await menu.waitFor();
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden" });
        await waitForCondition(
          () =>
            page.evaluate(() =>
              Boolean(document.activeElement?.classList.contains("col-select-pill")),
            ),
          "focus returns to trigger after Escape",
        );
      });
    },
  );

  await scenario(
    "option menu screenshots cover light and dark desktop and mobile with Status menu open",
    async () => {
      const output = process.env.GRAPHSTEAD_OPTIONS_DS_DIR || "test-results/collections-options-ds";
      mkdirSync(output, { recursive: true });
      for (const theme of ["light", "dark"]) {
        for (const width of [1440, 390]) {
          await withPage(browser, { width, theme }, async ({ page }) => {
            await openRoadmap(page);
            const trigger = page
              .locator(".col-table tbody tr")
              .filter({ hasText: "Review" })
              .locator('.col-cell[data-prop="status"] .col-select-pill');
            await trigger.click();
            const menu = page.locator(".col-option-menu");
            await menu.waitFor();
            await waitForCondition(
              async () => (await menu.locator(".property-option").count()) >= 3,
              "option menu pills rendered",
            );
            const bounds = await page.evaluate(() => {
              const menuEl = document.querySelector(".col-option-menu");
              const rect = menuEl?.getBoundingClientRect();
              return {
                left: rect?.left ?? -1,
                top: rect?.top ?? -1,
                right: rect?.right ?? -1,
                bottom: rect?.bottom ?? -1,
                innerWidth: window.innerWidth,
                innerHeight: window.innerHeight,
              };
            });
            assert.ok(bounds.left >= 0 && bounds.top >= 0, "menu within viewport start");
            assert.ok(
              bounds.right <= bounds.innerWidth + 1 && bounds.bottom <= bounds.innerHeight + 1,
              `menu collision bounds ${JSON.stringify(bounds)}`,
            );
            await assertNoHorizontalOverflow(page, `${width} ${theme} option menu`);
            if (width === 390) {
              await assertTouchTargets(
                page,
                [".col-option-menu .col-option-menu-item", ".col-select-pill"],
                `${width} ${theme} option menu targets`,
              );
            }
            const tier = width === 390 ? "mobile" : "desktop";
            await page.screenshot({
              path: `${output}/${tier}-${theme}-status-menu.png`,
            });
            await page.keyboard.press("Escape");
            await menu.waitFor({ state: "hidden" });
          });
        }
      }
    },
  );

  await scenario(
    "desktop 1440px KO/EN light/dark matrix keeps two lines, boxless strip and quiet cards",
    async () => {
      for (const lang of ["en", "ko"]) {
        for (const theme of ["light", "dark"]) {
          await withPage(browser, { width: 1440, height: 900, lang, theme }, async ({ page }) => {
            await openCollection(page, "Roadmap");
            await page.locator(".col-table").waitFor();
            await assertNoHorizontalOverflow(page, `${lang} ${theme} desktop table`);
            const chrome = await page.evaluate(() => {
              const header = document.querySelector(".col-header")?.getBoundingClientRect();
              const tabbar = document.querySelector(".col-tabbar")?.getBoundingClientRect();
              return { header: header?.height ?? 0, tabbar: tabbar?.height ?? 0 };
            });
            assert.ok(
              chrome.header >= 52 && chrome.header <= 72,
              `${lang} ${theme} header height ${chrome.header}`,
            );
            assert.ok(
              chrome.tabbar >= 40 && chrome.tabbar <= 52,
              `${lang} ${theme} tabbar height ${chrome.tabbar}`,
            );
            await page.getByRole("tab", { name: VIEW_NAMES[lang].table }).waitFor();
            // Board lanes/cards are borderless and quiet.
            await page.locator(".col-view-tab").nth(1).click();
            await page.locator(".col-board").waitFor();
            const cardBorder = await page
              .locator(".col-card")
              .first()
              .evaluate((el) => {
                const s = getComputedStyle(el);
                return {
                  top: s.borderTopWidth,
                  left: s.borderLeftWidth,
                  right: s.borderRightWidth,
                  bottom: s.borderBottomWidth,
                };
              });
            assert.deepEqual(cardBorder, { top: "0px", left: "0px", right: "0px", bottom: "0px" });
            const laneBorder = await page
              .locator(".col-board-col")
              .first()
              .evaluate((el) => {
                const s = getComputedStyle(el);
                return `${s.borderTopWidth} ${s.borderLeftWidth} ${s.borderRightWidth}`;
              });
            assert.equal(laneBorder, "0px 0px 0px");
            // Gallery cover is clean 16:9.
            await page.locator(".col-view-tab").nth(2).click();
            await page.locator(".col-gallery").waitFor();
            const cover = page.locator(".col-gallery-cover").first();
            await cover.waitFor();
            const box = await cover.boundingBox();
            const ratio = box.width / box.height;
            assert.ok(Math.abs(ratio - 16 / 9) < 0.08, `${lang} ${theme} cover ratio ${ratio}`);
            await assertNoHorizontalOverflow(page, `${lang} ${theme} desktop gallery`);
            // Document strip is boxless with 120px label columns and subtle non-outlined membership pills.
            await page.goto("https://example.invalid/?workspace=w&note=n-linked");
            await page.locator("#note-title").waitFor();
            await page.locator(".nprops-strip").waitFor();
            const strip = await page.locator(".nprops-strip").evaluate((el) => {
              const s = getComputedStyle(el);
              const row = el.querySelector(".nprops-row");
              const chip = el.querySelector(".nprops-chip");
              const rs = row ? getComputedStyle(row) : null;
              const cs = chip ? getComputedStyle(chip) : null;
              return {
                bg: s.backgroundColor,
                borderTop: s.borderTopWidth,
                borderLeft: s.borderLeftWidth,
                borderRight: s.borderRightWidth,
                shadow: s.boxShadow,
                rowColumns: rs?.gridTemplateColumns ?? "",
                columnGap: rs?.columnGap ?? "",
                chipBorder: cs?.borderTopWidth ?? "",
                chipRadius: cs?.borderTopLeftRadius ?? "",
                chipBg: cs?.backgroundColor ?? "",
              };
            });
            assert.ok(
              strip.bg === "rgba(0, 0, 0, 0)" || strip.bg === "transparent",
              `${lang} ${theme} strip transparent (${strip.bg})`,
            );
            assert.equal(strip.borderTop, "0px");
            assert.equal(strip.borderLeft, "0px");
            assert.equal(strip.borderRight, "0px");
            assert.equal(strip.shadow, "none");
            assert.ok(
              strip.rowColumns.startsWith("120px"),
              `${lang} ${theme} desktop grid ${strip.rowColumns}`,
            );
            assert.equal(strip.columnGap, "12px");
            assert.equal(strip.chipBorder, "0px");
            assert.ok(
              parseFloat(strip.chipRadius) >= 12,
              `${lang} ${theme} chip rounded ${strip.chipRadius}`,
            );
            assert.ok(
              strip.chipBg !== "rgba(0, 0, 0, 0)" && strip.chipBg !== "transparent",
              `${lang} ${theme} chip subtle raised background`,
            );
            await assertNoHorizontalOverflow(page, `${lang} ${theme} desktop strip`);
          });
        }
      }
    },
  );

  const r5Cases = [
    ["fresh-property", "Fresh property after Done and peer", "enter"],
    ["fresh-title", "Fresh title after Done and peer", "enter"],
    ["failed-property-peer-done", "Failed property, peer, Done", "both"],
    ["failed-title-peer-done", "Failed title, peer, Done", "both"],
    ["failed-property-same-origin", "Failed property, same origin", "both"],
    ["failed-title-same-origin", "Failed title, same origin", "both"],
    ["fresh-title-r2", "Fresh title after Done and r2-only change", "enter"],
    ["failed-title-r2-done", "Failed title, r2-only change, Done", "both"],
  ];
  for (const [variant, label, actions] of r5Cases) {
    const list = actions === "both" ? ["retry", "enter"] : [actions];
    for (const action of list) {
      await scenario(
        `R5 mandatory ${label}${actions === "both" ? ` (${action})` : ""}`,
        async () => {
          await runR5Variant(browser, variant, action);
        },
      );
    }
  }

  await scenario(
    "held query title edits stay on the applied snapshot (peer title and r2-only)",
    async () => {
      for (const variant of ["peer-title", "r2-only"]) {
        await withPage(browser, {}, async ({ page, fixture, network }) => {
          await openRoadmap(page);
          await openKickoffPeek(page);
          const getsBefore = fixture.collectionGets();
          fixture.controls.holdNextQuery = true;
          if (variant === "peer-title") fixture.setNoteTitle("n-linked", "Peer title");
          else fixture.editStandaloneItem("c1", "r2", { note: "peer r2" });
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await waitForCondition(
            () => fixture.collectionGets() > getsBefore && fixture.heldQueryCount() >= 1,
            `${variant}: detail GET completes while /query stays stalled`,
          );
          const titleInput = page.locator(".col-peek-title-input");
          await titleInput.fill("Held title edit");
          await titleInput.press("Enter");
          const puts = await waitForItemPuts(network, 1, `held query ${variant}`);
          assert.equal(tupleText(puts[0].body), "1/2/0/1", `${variant}: bound to applied snapshot`);
          assert.equal(puts[0].status, 409, `${variant}: stale content guard conflicts`);
          assert.equal(puts[0].body.title, "Held title edit");
          await page.locator(".col-peek .col-cell-conflict").waitFor();
          fixture.releaseHeldQueries();
          await page.waitForTimeout(80);
        });
      }
    },
  );

  await scenario(
    "held Done PUT acknowledgment jumping B1 to B3 preserves failed title guard",
    async () => {
      for (const finalAction of ["retry", "enter"]) {
        await withPage(browser, {}, async ({ page, fixture, network }) => {
          await openRoadmap(page);
          await openKickoffPeek(page);
          const titleInput = page.locator(".col-peek-title-input");
          await failTitleEnter(page, fixture, "Mine");
          let puts = await waitForItemPuts(network, 1, "failed title before held Done");
          assert.equal(tupleText(puts[0].body), "1/2/0/1");
          assert.equal(puts[0].status, 503);
          fixture.controls.holdNextItemPut = true;
          const doneInput = peekField(page, "done").locator('input[type="checkbox"]');
          await doneInput.check();
          await waitForCondition(() => fixture.heldItemPutCount() >= 1, "Done PUT is held");
          fixture.editStandaloneItem("c1", "r2", { note: "peer r2 during Done" });
          fixture.releaseHeldItemPuts();
          await waitForItemPuts(network, 2, "held Done response");
          puts = itemPuts(network);
          assert.equal(tupleText(puts[1].body), "1/2/0/–");
          assert.deepEqual(
            puts[1].body.values,
            { done: true },
            "no blur title PUT before held Done",
          );
          assert.equal(puts[1].status, 200);
          await waitForCondition(
            async () =>
              (await peekField(page, "done").locator(".col-cell-state.saved").count()) > 0,
            "Done saved",
          );
          await retryOrEnter(page, page.locator(".col-peek"), titleInput, finalAction);
          puts = await assertSettledItemPuts(network, 3, `title ${finalAction} after held Done`);
          assert.equal(tupleText(puts[0].body), "1/2/0/1");
          assert.equal(puts[0].status, 503);
          assert.equal(tupleText(puts[1].body), "1/2/0/–");
          assert.equal(puts[1].status, 200);
          assert.equal(
            tupleText(puts[2].body),
            "2/2/1/1",
            "ack jump B1->B3 must not adopt peer content rev",
          );
          assert.equal(puts[2].status, 409);
          assert.equal(puts[2].body.title, "Mine");
          await page.locator(".col-peek .col-cell-conflict").waitFor();
          assert.equal(await titleInput.inputValue(), "Mine", "local draft retained on conflict");
          assert.equal(fixture.notes.get("n-linked").title, "Kickoff page");
          assert.equal(fixture.notes.get("n-linked").rev, 2);
          assert.equal(fixture.noteProps.get("n-linked").properties.done, true);
          assert.equal(fixture.noteProps.get("n-linked").properties.note, "Alpha");
        });
      }
    },
  );

  await scenario(
    "failed Enter save does not blur-resubmit before Done, deliberate Retry and Enter still work",
    async () => {
      for (const fieldKind of ["title", "property"]) {
        for (const finalAction of ["retry", "enter"]) {
          await withPage(browser, {}, async ({ page, fixture, network }) => {
            await openRoadmap(page);
            await openKickoffPeek(page);
            const noteScope = peekField(page, "note");
            const noteInput = noteScope.locator("input");
            const titleInput = page.locator(".col-peek-title-input");
            if (fieldKind === "title") await failTitleEnter(page, fixture, "Mine");
            else await failNotePropertyEnter(page, fixture, "Mine");
            await waitForItemPuts(network, 1, `${fieldKind} failed Enter`);
            assert.equal(itemPuts(network)[0].status, 503);
            assert.equal(
              await page.locator(".col-peek .col-cell-retry").count(),
              1,
              "Retry visible after failed Enter",
            );
            const doneInput = peekField(page, "done").locator('input[type="checkbox"]');
            await doneInput.check();
            await waitForItemPuts(network, 2, `${fieldKind} Done after failed Enter`);
            let puts = itemPuts(network);
            assert.equal(tupleText(puts[1].body), "1/2/0/–");
            assert.deepEqual(
              puts[1].body.values,
              { done: true },
              `${fieldKind}: blur must not resubmit failed draft`,
            );
            assert.equal(puts[1].body.title, undefined);
            assert.equal(puts[1].status, 200);
            await page.waitForTimeout(220);
            assert.equal(
              itemPuts(network).length,
              2,
              `${fieldKind}: unchanged rejected draft stays quiet on blur`,
            );
            if (fieldKind === "title") {
              await retryOrEnter(page, page.locator(".col-peek"), titleInput, finalAction);
              puts = await assertSettledItemPuts(network, 3, `deliberate ${finalAction} title`);
              assert.equal(tupleText(puts[2].body), "2/2/1/2");
              assert.equal(puts[2].body.title, "Mine");
              assert.equal(puts[2].status, 200);
              await waitForCondition(
                async () => (await page.locator(".col-peek .col-cell-error").count()) === 0,
                "title error cleared after deliberate commit",
              );
              assert.equal(fixture.notes.get("n-linked").title, "Mine");
              assert.equal(fixture.notes.get("n-linked").rev, 3);
              assert.equal(fixture.noteProps.get("n-linked").properties.done, true);
              assert.equal(fixture.noteProps.get("n-linked").properties.note, "Alpha");
              assert.equal(fixture.noteProps.get("n-linked").rev, 1);
            } else {
              await retryOrEnter(page, noteScope, noteInput, finalAction);
              puts = await assertSettledItemPuts(network, 3, `deliberate ${finalAction} property`);
              assert.equal(tupleText(puts[2].body), "2/2/1/–");
              assert.deepEqual(puts[2].body.values, { note: "Mine" });
              assert.equal(puts[2].status, 200);
              await waitForCondition(
                async () => (await noteScope.locator(".col-cell-error").count()) === 0,
                "property error cleared after deliberate commit",
              );
              assert.equal(fixture.noteProps.get("n-linked").properties.note, "Mine");
              assert.equal(fixture.noteProps.get("n-linked").properties.done, true);
              assert.equal(fixture.noteProps.get("n-linked").rev, 2);
              assert.equal(fixture.notes.get("n-linked").title, "Kickoff page");
              assert.equal(fixture.notes.get("n-linked").rev, 2);
            }
            assert.equal(fixture.item("c1", "r1").rev, 3);
            assert.equal(fixture.collections.get("c1").content_rev, 3);
          });
        }
      }
    },
  );

  await scenario(
    "link documents revoked and already-linked off-search selections are removed",
    async () => {
      await withPage(
        browser,
        { fixtureOptions: { manyNotes: true } },
        async ({ page, fixture }) => {
          await openRoadmap(page);
          await page.getByRole("button", { name: "More actions" }).click();
          await page.getByRole("menuitem", { name: "Link documents" }).click();
          await page.locator(".col-link-docs-dlg").waitFor();
          await page.locator(".col-link-docs-list .col-link-docs-item").first().waitFor();
          const search = page.locator(".col-link-docs-search");
          await search.fill("Candidate 00");
          await waitForCondition(
            async () => (await page.getByRole("checkbox", { name: "Candidate 001" }).count()) === 1,
            "candidate search results",
          );
          await page.getByRole("checkbox", { name: "Candidate 001" }).check();
          await page.getByRole("checkbox", { name: "Candidate 002" }).check();
          await page.getByRole("checkbox", { name: "Candidate 003" }).check();
          await expectText(
            page.locator(".col-link-docs-selection"),
            "3 of 100 selected",
            "three selected",
          );
          await search.fill("Candidate 002");
          await waitForCondition(
            async () =>
              (await page.locator(".col-link-docs-item").count()) === 1 &&
              (await page.locator(".col-link-docs-item").first().textContent()).includes(
                "Candidate 002",
              ),
            "narrowed list after search",
          );
          fixture.notes.get("cand-001").restricted = true;
          fixture.linkNote("c1", "cand-003");
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          await waitForCondition(
            async () =>
              (await page.locator(".col-link-docs-selection").textContent()).includes(
                "1 of 100 selected",
              ),
            "invalid off-search selections dropped",
          );
          assert.ok(
            fixture.candidateRequests.some(
              (query) =>
                query.includes("ids=") && query.includes("cand-001") && query.includes("cand-003"),
            ),
            "ids revalidation covered both off-search selections",
          );
          assert.equal(
            await page.getByRole("checkbox", { name: "Candidate 002" }).isChecked(),
            true,
            "cand-002 remained selected",
          );
        },
      );
    },
  );

  await scenario(
    "link documents load-more 409 keeps rows and selection, 403 clears both",
    async () => {
      await withPage(
        browser,
        { fixtureOptions: { manyNotes: true } },
        async ({ page, fixture }) => {
          await openRoadmap(page);
          await page.getByRole("button", { name: "More actions" }).click();
          await page.getByRole("menuitem", { name: "Link documents" }).click();
          await page.locator(".col-link-docs-dlg").waitFor();
          await page.locator(".col-link-docs-item").first().waitFor();
          assert.equal(await page.locator(".col-link-docs-item").count(), 50);
          await page.getByRole("checkbox", { name: "Candidate 001" }).check();
          await expectText(
            page.locator(".col-link-docs-selection"),
            "1 of 100 selected",
            "one selected",
          );
          fixture.controls.failNextCandidatePage = { status: 409, detail: "Conflict" };
          await page.locator(".col-link-docs-more").click();
          await waitForCondition(
            async () => (await page.locator(".col-link-docs-dlg .col-inline-error").count()) > 0,
            "load-more 409 error shown",
          );
          assert.equal(await page.locator(".col-link-docs-item").count(), 50, "409 kept 50 rows");
          await expectText(
            page.locator(".col-link-docs-selection"),
            "1 of 100 selected",
            "409 kept selection",
          );
          fixture.controls.failNextCandidatePage = { status: 403, detail: "Forbidden" };
          await page.locator(".col-link-docs-more").click();
          await waitForCondition(
            async () => (await page.locator(".col-link-docs-item").count()) === 0,
            "403 cleared candidate rows",
          );
          await expectText(
            page.locator(".col-link-docs-selection"),
            "0 of 100 selected",
            "403 cleared selection",
          );
        },
      );
    },
  );

  await scenario(
    "link documents cap blocks the 101st selection and leaves 100 checked",
    async () => {
      await withPage(browser, { fixtureOptions: { manyNotes: true } }, async ({ page }) => {
        await openRoadmap(page);
        await page.getByRole("button", { name: "More actions" }).click();
        await page.getByRole("menuitem", { name: "Link documents" }).click();
        await page.locator(".col-link-docs-dlg").waitFor();
        await page.locator(".col-link-docs-item").first().waitFor();
        await page.locator(".col-link-docs-more").click();
        await waitForCondition(
          async () => (await page.locator(".col-link-docs-item").count()) === 100,
          "second page loaded",
        );
        await page.evaluate(() => {
          const boxes = [
            ...document.querySelectorAll(
              '.col-link-docs-item:not(.is-linked) input[type="checkbox"]',
            ),
          ];
          for (const box of boxes.slice(0, 100)) box.click();
        });
        await waitForCondition(
          async () =>
            (await page.locator(".col-link-docs-selection").textContent()).includes(
              "100 of 100 selected",
            ),
          "100 selected",
        );
        await page.locator(".col-link-docs-more").click();
        await waitForCondition(
          async () => (await page.locator(".col-link-docs-item").count()) > 100,
          "third page loaded for the 101st row",
        );
        const clicked = await page.evaluate(() => {
          const boxes = [
            ...document.querySelectorAll(
              '.col-link-docs-item:not(.is-linked) input[type="checkbox"]',
            ),
          ];
          const next = boxes.find((box) => !box.checked && !box.disabled);
          if (!next) return false;
          next.click();
          return true;
        });
        assert.equal(clicked, true, "found an unchecked 101st candidate");
        await expectText(
          page.locator(".col-link-docs-form .col-inline-error"),
          "at most 100",
          "cap notice",
        );
        await expectText(
          page.locator(".col-link-docs-selection"),
          "100 of 100 selected",
          "still 100 selected",
        );
        const checked = await page.evaluate(
          () =>
            document.querySelectorAll(
              '.col-link-docs-item:not(.is-linked) input[type="checkbox"]:checked',
            ).length,
        );
        assert.equal(checked, 100, "100 selectable boxes stayed checked");
      });
    },
  );

  await scenario(
    "constructor fields use own-key default width and save checkbox values",
    async () => {
      await withPage(
        browser,
        { fixtureOptions: { constructorField: true } },
        async ({ page, fixture, network }) => {
          await openRoadmap(page);
          const info = await page.evaluate(() => {
            const headers = [...document.querySelectorAll(".col-table thead th")];
            const index = headers.findIndex((th) => th.textContent.includes("Constructor"));
            const cols = [...document.querySelectorAll(".col-table colgroup col")];
            const colStyle = cols[index]?.getAttribute("style") ?? "";
            const cell = document
              .querySelectorAll(".col-table tbody tr")[0]
              ?.querySelectorAll("td")[index];
            const cellRect = cell?.getBoundingClientRect();
            const table = document.querySelector(".col-table");
            return {
              index,
              colWidth: parseFloat(colStyle.replace(/.*width:\s*([0-9.]+)px.*/, "$1") || "0"),
              colStyle,
              cellWidth: cellRect?.width ?? 0,
              tableWidth: table ? parseFloat(getComputedStyle(table).width) : 0,
            };
          });
          assert.ok(info.index > 0, "Constructor column exists");
          assert.ok(
            info.colWidth >= 150,
            `constructor col width ${info.colWidth}px (${info.colStyle})`,
          );
          assert.ok(info.cellWidth >= 150, `constructor cell width ${info.cellWidth}px`);
          assert.ok(info.tableWidth > 640, "table width includes constructor column");
          const firstRow = page.locator(".col-table tbody tr").filter({ hasText: "Kickoff" });
          const box = firstRow.locator('.col-cell[data-prop="constructor"] input[type="checkbox"]');
          assert.equal(
            await box.getAttribute("data-unset"),
            "true",
            "unset checkbox starts indeterminate",
          );
          assert.equal(await box.evaluate((el) => el.indeterminate), true);
          await box.check();
          await waitForItemPuts(network, 1, "constructor checkbox save");
          const put = itemPuts(network)[0];
          assert.deepEqual(put.body.values, { constructor: true });
          assert.equal(put.status, 200);
          await waitForCondition(
            () => fixture.noteProps.get("n-linked").properties.constructor === true,
            "constructor persisted",
          );
          await waitForCondition(
            async () =>
              (await firstRow
                .locator('.col-cell[data-prop="constructor"] input[type="checkbox"]')
                .isChecked()) === true,
            "checkbox reflects persisted true",
          );
        },
      );
      await withPage(browser, {}, async ({ page, fixture }) => {
        await openRoadmap(page);
        await page.getByRole("button", { name: "Properties", exact: true }).click();
        await page.locator(".col-manage-props-btn").click();
        await page.locator(".col-prop-manager").waitFor();
        const form = page.locator(".col-add-prop-form");
        await form.locator('input[aria-label="Property name"]').fill("Constructor");
        await form.locator('select[aria-label="Property type"]').selectOption("select");
        await form
          .locator('input[aria-label="Options (comma-separated: Todo, Doing, Done)"]')
          .fill("Alpha, Beta");
        await form.getByRole("button", { name: "Add property", exact: true }).click();
        await waitForCondition(
          () =>
            fixture.collections
              .get("c1")
              .properties.some((p) => p.id === "constructor" && p.type === "select"),
          "constructor select property saved",
        );
        await page.locator(".col-prop-manager .col-dlg-head .btn.icon").click();
        await page.locator(".col-prop-manager").waitFor({ state: "hidden" });
        await waitForCondition(
          async () =>
            (await page
              .locator(".col-table thead th")
              .filter({ hasText: "Constructor" })
              .count()) === 1,
          "Constructor select column rendered",
        );
        const info = await page.evaluate(() => {
          const headers = [...document.querySelectorAll(".col-table thead th")];
          const index = headers.findIndex((th) => th.textContent.includes("Constructor"));
          const cols = [...document.querySelectorAll(".col-table colgroup col")];
          const col = cols[index];
          const colStyle = col?.getAttribute("style") ?? "";
          const computedCol = col ? getComputedStyle(col).width : "";
          const cell = document.querySelectorAll(".col-table tbody tr")[0]?.querySelectorAll("td")[
            index
          ];
          const cellRect = cell?.getBoundingClientRect();
          return {
            index,
            colWidth: parseFloat(colStyle.replace(/.*width:\s*([0-9.]+)px.*/, "$1") || "0"),
            colStyle,
            computedCol,
            computedColWidth: parseFloat(computedCol) || 0,
            cellWidth: cellRect?.width ?? 0,
            hasSelect: Boolean(cell?.querySelector(".col-select-pill")),
            hasNativeSelect: Boolean(cell?.querySelector("select")),
          };
        });
        assert.ok(info.index > 0, "Constructor select column exists");
        assert.equal(
          Math.round(info.colWidth),
          160,
          `constructor select colgroup width ${info.colWidth}px (${info.colStyle})`,
        );
        assert.equal(info.computedCol, "160px", "constructor select computed col width");
        assert.equal(Math.round(info.computedColWidth), 160, "constructor select computed width");
        assert.ok(
          Math.abs(info.cellWidth - 160) <= 1,
          `constructor select cell width ${info.cellWidth}px`,
        );
        assert.equal(
          info.hasSelect,
          true,
          "constructor select cell renders the custom option menu trigger",
        );
        assert.equal(info.hasNativeSelect, false, "constructor select cell has no native select");
      });
    },
  );

  await scenario(
    "mobile 390px keeps two-line chrome, compact counts and every touch target at least 44px",
    async () => {
      await withPage(
        browser,
        { width: 390, height: 844, lang: "en", theme: "light" },
        async ({ page, fixture }) => {
          await openRoadmap(page);
          await assertNoHorizontalOverflow(page, "mobile layout");
          const layout = await page.evaluate(() => {
            const rect = (el) => {
              const r = el.getBoundingClientRect();
              return {
                top: r.top,
                bottom: r.bottom,
                left: r.left,
                right: r.right,
                width: r.width,
                height: r.height,
              };
            };
            const header = rect(document.querySelector(".col-header"));
            const tabbar = rect(document.querySelector(".col-tabbar"));
            const tabs = [...document.querySelectorAll(".col-view-tab")].filter(
              (el) => el.getBoundingClientRect().width > 0,
            );
            const tools = [...document.querySelectorAll(".col-tools .col-tool-btn")].filter(
              (el) =>
                getComputedStyle(el).display !== "none" && el.getBoundingClientRect().width > 0,
            );
            const compact = document.querySelector(".col-count-compact");
            const full = document.querySelector(".col-count-full");
            const activeFilters = document.querySelector(".col-active-filters");
            return {
              header,
              tabbar,
              tabRects: tabs.map(rect),
              toolRects: tools.map((el) => ({ label: el.getAttribute("aria-label"), ...rect(el) })),
              compactDisplay: compact ? getComputedStyle(compact).display : "missing",
              compactRect: compact ? rect(compact) : null,
              compactText: compact?.textContent ?? "",
              fullDisplay: full ? getComputedStyle(full).display : "missing",
              activeFilters: activeFilters ? rect(activeFilters) : null,
              countLabel: document.querySelector(".col-count")?.getAttribute("aria-label") ?? "",
              countTitle: document.querySelector(".col-count")?.getAttribute("title") ?? "",
            };
          });
          assert.ok(
            layout.header.height >= 48 && layout.header.height <= 60,
            `header height ${layout.header.height}`,
          );
          assert.ok(
            layout.tabbar.height >= 42 && layout.tabbar.height <= 48,
            `tabbar height ${layout.tabbar.height}`,
          );
          assert.ok(
            Math.abs(layout.tabbar.top - layout.header.bottom) <= 1,
            "tabbar is line 2 directly below header",
          );
          assert.equal(layout.toolRects.length, 2, "resting mobile tool region has two buttons");
          for (const tool of layout.toolRects) {
            assert.ok(
              Math.abs(tool.top - layout.tabbar.top) <= 2 &&
                Math.abs(tool.bottom - layout.tabbar.bottom) <= 2,
              `tool ${tool.label} sits on the tab row: ${tool.top}-${tool.bottom} vs ${layout.tabbar.top}-${layout.tabbar.bottom}`,
            );
          }
          for (const tab of layout.tabRects) {
            assert.ok(
              tab.top >= layout.tabbar.top - 1 && tab.bottom <= layout.tabbar.bottom + 1,
              "tab stays inside row 2",
            );
          }
          assert.equal(layout.activeFilters, null, "no active filter chips at rest");
          assert.notEqual(layout.compactDisplay, "none", "compact count visible at 390px");
          assert.equal(layout.fullDisplay, "none", "full count hidden at 390px");
          assert.ok(layout.compactRect.width > 0, "compact count has width");
          assert.match(layout.compactText, /5/, "compact count shows total");
          assert.equal(layout.countLabel, "1 document · 4 standalone");
          assert.equal(layout.countTitle, "1 document · 4 standalone");
          await assertTouchTargets(
            page,
            [
              ".col-title-link",
              ".col-name-input",
              ".col-check-hit",
              ".col-multi-trigger",
              ".col-select-field",
              ".col-select-pill",
              ".col-col-resize",
              ".col-primary-btn",
              ".col-header-more",
              ".col-view-tab",
              ".col-view-tab-menu",
              ".col-tool-btn",
              ".col-row-menu-btn",
            ],
            "390px workspace targets",
          );
          await page.locator(".col-table .col-multi-trigger").first().click();
          await page.locator(".col-multi-pop").waitFor();
          await assertTouchTargets(
            page,
            [".col-multi-pop .col-check-inline"],
            "390px tag popover targets",
          );
          await page.keyboard.press("Escape");
          await page.locator(".col-multi-pop").waitFor({ state: "hidden" });
          await page.locator(".col-table .col-select-pill").first().click();
          await page.locator(".col-option-menu").waitFor();
          await assertTouchTargets(
            page,
            [".col-option-menu .col-option-menu-item"],
            "390px status option menu targets",
          );
          await page.keyboard.press("Escape");
          await page.locator(".col-option-menu").waitFor({ state: "hidden" });
          await openKickoffPeek(page);
          await assertTouchTargets(
            page,
            [
              ".col-peek-close",
              ".col-peek-more",
              ".col-peek-open-doc",
              ".col-peek-title-input",
              ".col-peek .col-cell-input",
              ".col-peek .col-select-field",
              ".col-peek .col-select-pill",
              ".col-peek .col-multi-trigger",
              ".col-peek .col-check-hit",
            ],
            "390px peek targets",
          );
          await assertNoHorizontalOverflow(page, "390px peek");
          await page.locator(".col-peek-close").click();
          await page.locator(".col-peek").waitFor({ state: "hidden" });
          await page.getByRole("button", { name: "More actions" }).click();
          await page.getByRole("menuitem", { name: "Link documents" }).click();
          await page.locator(".col-link-docs-dlg").waitFor();
          await page.locator(".col-link-docs-item").first().waitFor();
          await assertTouchTargets(
            page,
            [
              ".col-link-docs-dlg .col-dlg-head .btn.icon",
              ".col-link-docs-search",
              ".col-link-docs-item",
              ".col-dlg-actions .btn",
            ],
            "390px link dialog targets",
          );
          await page.getByRole("button", { name: "Cancel", exact: true }).click();
          await page.locator(".col-link-docs-dlg").waitFor({ state: "hidden" });
          // Filter and verify matched/visible count at 390px.
          await page.locator(".col-tools-adjust").click();
          await page.getByRole("menuitem", { name: "Filter", exact: true }).click();
          await page.getByRole("button", { name: "Add filter" }).click();
          await page.locator('.col-filter-row input[aria-label="Filter value"]').fill("Kick");
          await waitForCondition(
            async () => (await page.locator(".col-table tbody tr").count()) === 1,
            "filtered row shown",
          );
          await waitForCondition(
            async () => (await page.locator(".col-count-compact").textContent()).trim() === "1/5",
            "compact filtered matched count",
          );
          assert.equal(
            await page.locator(".col-count").getAttribute("aria-label"),
            "1 document · 4 standalone",
            "full accessible breakdown retained while filtered",
          );
          await assertNoHorizontalOverflow(page, "390px filtered");
        },
      );
    },
  );

  await scenario(
    "1024px coarse pointer reveals gallery item menu at rest with 44px target",
    async () => {
      await withPage(browser, { width: 1024, height: 800, coarse: true }, async ({ page }) => {
        assert.equal(
          await page.evaluate(() => matchMedia("(pointer: coarse)").matches),
          true,
          "1024px emulated coarse pointer media matches",
        );
        await openCollection(page, "Roadmap");
        await page.getByRole("tab", { name: "Gallery", exact: true }).click();
        await page.locator(".col-gallery").waitFor();
        const menu = page.locator(".col-gallery-menu").first();
        await menu.waitFor();
        const metrics = await menu.evaluate((el) => {
          const rect = el.getBoundingClientRect();
          return {
            opacity: getComputedStyle(el).opacity,
            width: rect.width,
            height: rect.height,
          };
        });
        assert.equal(metrics.opacity, "1", "gallery item menu visible at rest on coarse pointer");
        assert.ok(
          metrics.width >= 44 && metrics.height >= 44,
          `1024px coarse gallery menu ${Math.round(metrics.width)}x${Math.round(metrics.height)} < 44px`,
        );
        await assertTouchTargets(page, [".col-gallery-menu"], "1024px coarse gallery menu");
      });
    },
  );

  await scenario(
    "1440px coarse pointer keeps every control at least 44px and strip controls hug values",
    async () => {
      await withPage(browser, { width: 1440, height: 900, coarse: true }, async ({ page }) => {
        const coarse = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
        assert.equal(coarse, true, "emulated coarse pointer media matches");
        await openRoadmap(page);
        await assertTouchTargets(
          page,
          [
            ".col-title-link",
            ".col-name-input",
            ".col-check-hit",
            ".col-multi-trigger",
            ".col-select-field",
            ".col-select-pill",
            ".col-col-resize",
            ".col-primary-btn",
            ".col-header-more",
            ".col-view-tab",
            ".col-view-tab-menu",
            ".col-tool-btn",
            ".col-row-menu-btn",
          ],
          "1440px coarse workspace targets",
        );
        await page.locator(".col-table .col-select-pill").first().click();
        await page.locator(".col-option-menu").waitFor();
        await assertTouchTargets(
          page,
          [".col-option-menu .col-option-menu-item"],
          "1440px coarse option menu targets",
        );
        await page.keyboard.press("Escape");
        await page.locator(".col-option-menu").waitFor({ state: "hidden" });
        await openKickoffPeek(page);
        await assertTouchTargets(
          page,
          [
            ".col-peek-close",
            ".col-peek-more",
            ".col-peek-open-doc",
            ".col-peek-title-input",
            ".col-peek .col-cell-input",
            ".col-peek .col-select-field",
            ".col-peek .col-select-pill",
            ".col-peek .col-multi-trigger",
            ".col-peek .col-check-hit",
          ],
          "1440px coarse peek targets",
        );
        await page.locator(".col-peek-close").click();
        await page.locator(".col-peek").waitFor({ state: "hidden" });
        await page.getByRole("button", { name: "More actions" }).click();
        await page.getByRole("menuitem", { name: "Link documents" }).click();
        await page.locator(".col-link-docs-dlg").waitFor();
        await page.locator(".col-link-docs-item").first().waitFor();
        await assertTouchTargets(
          page,
          [
            ".col-link-docs-dlg .col-dlg-head .btn.icon",
            ".col-link-docs-search",
            ".col-link-docs-item",
            ".col-dlg-actions .btn",
          ],
          "1440px coarse link dialog targets",
        );
        await page.getByRole("button", { name: "Cancel", exact: true }).click();
        await page.goto("https://example.invalid/?workspace=w&note=n-linked");
        await page.locator("#note-title").waitFor();
        await page.locator(".nprops-strip").waitFor();
        await assertTouchTargets(
          page,
          [
            ".nprops-disclosure",
            ".nprops-chip",
            ".nprops-select",
            ".nprops-date-wrap input",
            ".nprops-clear-btn",
            ".nprops-check-label",
            ".nprops-add-btn",
            ".nprops-multi-wrap .nprops-chip-add",
          ],
          "1440px coarse strip targets",
        );
        const strip = await page.evaluate(() => {
          const select = document.querySelector(".nprops-select");
          const dateWrap = document.querySelector(".nprops-date-wrap");
          const clear = document.querySelector(".nprops-clear-btn");
          const statusRow = document.querySelector('.nprops-row[data-prop-id="status"]');
          const statusRect = statusRow?.getBoundingClientRect();
          return {
            selectWidth: select?.getBoundingClientRect().width ?? 0,
            statusRight: statusRect?.right ?? 0,
            selectRight: select?.getBoundingClientRect().right ?? 0,
            dateWidth: dateWrap?.getBoundingClientRect().width ?? 0,
            clearWidth: clear?.getBoundingClientRect().width ?? 0,
            clearHeight: clear?.getBoundingClientRect().height ?? 0,
          };
        });
        assert.ok(strip.selectWidth < 240, `strip select hugs value (${strip.selectWidth}px)`);
        assert.ok(
          strip.selectRight < strip.statusRight - 80,
          "strip select does not float to the far right",
        );
        assert.ok(strip.dateWidth < 240, `strip date wrapper hugs value (${strip.dateWidth}px)`);
        assert.ok(
          strip.clearWidth >= 44 && strip.clearHeight >= 44,
          "clear x has its own 44px target",
        );
        await assertNoHorizontalOverflow(page, "1440px coarse strip");
        await page.locator(".nprops-add-btn").click();
        await page.locator(".nprops-add-dlg").waitFor();
        await page.locator(".nprops-add-dlg .nprops-tab").filter({ hasText: "New" }).click();
        await assertTouchTargets(
          page,
          [".nprops-add-dlg .col-dlg-head .btn.icon", ".nprops-add-dlg .col-dlg-actions .btn"],
          "1440px coarse add-property targets",
        );
        await assertNoHorizontalOverflow(page, "1440px coarse add-property dialog");
        await page
          .locator(".nprops-add-dlg")
          .getByRole("button", { name: "Cancel", exact: true })
          .click();
        await page.locator(".nprops-add-dlg").waitFor({ state: "hidden" });
      });
    },
  );

  await scenario(
    "property manager rename and clear notices work in both English and Korean",
    async () => {
      for (const lang of ["en", "ko"]) {
        await withPage(browser, { lang }, async ({ page, fixture }) => {
          await openRoadmap(page);
          const propertiesLabel = lang === "ko" ? "속성" : "Properties";
          const applyLabel = lang === "ko" ? "적용" : "Apply";
          const removeLabel = lang === "ko" ? "옵션 제거" : "Remove option";
          const renameNotice =
            lang === "ko"
              ? "이 컬렉션의 옵션 값을 변경했습니다. 기존 전역 옵션은 유지됩니다."
              : "Renamed option values in this collection. The original workspace option remains.";
          const clearNotice =
            lang === "ko"
              ? "이 컬렉션의 옵션 값을 지웠습니다. 기존 전역 옵션은 유지됩니다."
              : "Cleared option values in this collection. The original workspace option remains.";
          await page.getByRole("button", { name: propertiesLabel, exact: true }).click();
          await page.locator(".col-manage-props-btn").click();
          await page.locator(".col-prop-manager").waitFor();
          const statusRow = page.locator('.col-prop-row[data-prop-id="status"]');
          const firstOption = statusRow.locator(".col-option-row").first();
          await firstOption.locator(".col-option-input").fill("Started");
          await firstOption.getByRole("button", { name: applyLabel, exact: true }).click();
          await waitForCondition(
            () =>
              fixture.mutations.some(
                (m) => m.method === "PUT" && m.body.option_remaps?.status?.Todo === "Started",
              ),
            `${lang}: rename remap sent`,
          );
          await expectText(
            page.locator(".col-prop-manager"),
            renameNotice,
            `${lang} rename notice`,
          );
          assert.equal(
            fixture.globalProps.get("status").options.some((o) => o.value === "Todo"),
            true,
          );
          assert.equal(fixture.noteProps.get("n-linked").properties.status, "Started");
          const updatedOptionRow = statusRow.locator(".col-option-row").last();
          await updatedOptionRow.getByRole("button", { name: removeLabel, exact: true }).click();
          await updatedOptionRow.locator(".col-option-remove .btn.danger").click();
          await waitForCondition(
            () =>
              fixture.mutations.some(
                (m) =>
                  m.method === "PUT" &&
                  m.body.option_remaps?.status &&
                  "Started" in m.body.option_remaps.status &&
                  m.body.option_remaps.status.Started === null,
              ),
            `${lang}: clear remap sent`,
          );
          await expectText(page.locator(".col-prop-manager"), clearNotice, `${lang} clear notice`);
          assert.equal(fixture.noteProps.get("n-linked").properties.status, undefined);
        });
      }
    },
  );

  await scenario(
    "pinned property manager blocks stale schema and catalog saves then reload restores",
    async () => {
      await withPage(browser, {}, async ({ page, fixture, network }) => {
        await openRoadmap(page);
        await page.getByRole("button", { name: "Properties", exact: true }).click();
        await page.locator(".col-manage-props-btn").click();
        await page.locator(".col-prop-manager").waitFor();
        await page.waitForTimeout(120);
        const col = fixture.collections.get("c1");
        col.properties.push({ id: "peer_field", name: "Peer field", type: "text" });
        col.rev += 1;
        col.content_rev += 1;
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.locator(".col-schema-conflict").waitFor();
        const schemaPutsBefore = network.filter(
          (n) => n.method === "PUT" && n.path === "/api/collections/c1",
        ).length;
        await page.locator(".col-add-prop-form").getByLabel("Property name").fill("Owner stale");
        await page
          .locator(".col-add-prop-form")
          .getByRole("button", { name: "Add property" })
          .click();
        await page.waitForTimeout(180);
        assert.equal(
          network.filter((n) => n.method === "PUT" && n.path === "/api/collections/c1").length,
          schemaPutsBefore,
          "stale schema save blocked",
        );
        await expectText(
          page.locator(".col-prop-manager"),
          "Properties changed elsewhere",
          "schema conflict notice",
        );
        // Reload restores the peer field in the pinned manager.
        await page.locator(".col-schema-conflict .btn").click();
        await waitForCondition(
          async () => (await page.locator(".col-prop-row").count()) >= 8,
          "peer field restored after schema reload",
        );
        await waitForCondition(
          async () => (await page.locator(".col-schema-conflict").count()) === 0,
          "schema conflict cleared after reload",
        );
      });
      await withPage(browser, {}, async ({ page, fixture, network }) => {
        await openRoadmap(page);
        await page.getByRole("button", { name: "Properties", exact: true }).click();
        await page.locator(".col-manage-props-btn").click();
        await page.locator(".col-prop-manager").waitFor();
        await page.waitForTimeout(120);
        const def = fixture.globalProps.get("status");
        def.options.push({ value: "Z", color: "gray" });
        def.rev += 1;
        const statusRow = page.locator('.col-prop-row[data-prop-id="status"]');
        const firstOption = statusRow.locator(".col-option-row").first();
        const propertyPutsBefore = network.filter(
          (n) => n.method === "PUT" && n.path === "/api/properties/status",
        ).length;
        await chooseOption(page, firstOption.locator(".col-option-color-select"), "Purple");
        await firstOption.getByRole("button", { name: "Apply", exact: true }).click();
        await waitForCondition(
          async () =>
            (await page.locator(".col-prop-manager").textContent()).includes(
              "Select options changed elsewhere",
            ),
          "catalog conflict notice",
        );
        assert.equal(
          network.filter((n) => n.method === "PUT" && n.path === "/api/properties/status").length,
          propertyPutsBefore,
          "stale catalog save blocked",
        );
        assert.equal(
          fixture.globalProps.get("status").options.find((o) => o.value === "Todo")?.color,
          "gray",
          "peer canonical color preserved",
        );
        // Reload restores canonical options including peer option Z.
        await page.locator(".col-prop-manager .col-inline-error .btn").last().click();
        await waitForCondition(
          async () =>
            (await page.locator('.col-prop-row[data-prop-id="status"]').textContent()).includes(
              "Z",
            ),
          "reload restored canonical catalog options",
        );
        await waitForCondition(
          async () =>
            !(await page.locator(".col-prop-manager").textContent()).includes(
              "Select options changed elsewhere",
            ),
          "catalog conflict cleared after reload",
        );
        // Next request uses the reloaded canonical revision and succeeds.
        const nextOption = page
          .locator('.col-prop-row[data-prop-id="status"] .col-option-row')
          .first();
        await chooseOption(page, nextOption.locator(".col-option-color-select"), "Purple");
        await nextOption.getByRole("button", { name: "Apply", exact: true }).click();
        await waitForCondition(
          () =>
            network.some(
              (n) => n.method === "PUT" && n.path === "/api/properties/status" && n.status === 200,
            ),
          "canonical property update accepted after reload",
        );
        assert.equal(
          fixture.globalProps.get("status").options.find((o) => o.value === "Todo")?.color,
          "purple",
        );
      });
    },
  );

  await scenario(
    "cross-tab sync refreshes via storage fallback when BroadcastChannel is disabled",
    async () => {
      await runCrossTabSync(browser, true);
    },
  );
} finally {
  await browser.close();
}

const failed = results.filter((r) => !r.ok);
console.log(
  JSON.stringify(
    {
      total: results.length,
      passed: results.length - failed.length,
      failed: failed.length,
      pages: stats.pages,
      uncaughtErrors: stats.uncaughtErrors,
      unexpectedConsoleErrors: stats.unexpectedConsoleErrors,
      expectedConsoleErrors: stats.expectedConsoleErrors,
      overflowChecks: stats.overflowChecks,
    },
    null,
    2,
  ),
);
if (failed.length) {
  for (const item of failed) console.error("FAILED:", item.name, item.error);
  process.exitCode = 1;
}
