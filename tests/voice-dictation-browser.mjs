import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { en } from "../frontend/presentation/i18n/locales/en.ts";
import { ko } from "../frontend/presentation/i18n/locales/ko.ts";

const { chromium } = createRequire(import.meta.url)("playwright-core");
const dist = process.argv[2] || "frontend/dist";
const LOCALES = { en, ko };
const SECRET = "synthetic-voice-secret-key";
const SECRET_TWO = "synthetic-voice-secret-key-two";
const SECRET_THREE = "synthetic-voice-secret-key-three";
const SECRET_FOUR = "synthetic-voice-secret-key-four";

function voiceDefaults() {
  return {
    enabled: false,
    base_url: "",
    model: "",
    language: "auto",
    api_key_present: false,
    api_key_version: null,
    api_key_readable: false,
    needs_rotation: false,
  };
}

function createHarness({
  role = "owner",
  write = true,
  ready = false,
  shared = false,
  collaborative = true,
} = {}) {
  const wid = "00000000-0000-0000-0000-000000000001";
  const otherWid = "00000000-0000-4000-8000-000000000002";
  const initialBodyA = "\ufeff# Synthetic page\r\n\r\nFirst paragraph ✅\n\nSecond paragraph\r\n";
  const initialBodyB = "\ufeff# Second page\r\n\r\nAnother body\r\n";
  const h = {
    role,
    wid,
    otherWid,
    write,
    initialBodyA,
    initialBodyB,
    nextGetError: null,
    nextPutError: null,
    nextPreflightError: null,
    nextPostError: null,
    nextSaveError: null,
    postGate: null,
    putGate: null,
    putStarted: false,
    noteGate: null,
    nextNoteGetError: null,
    puts: [],
    transcribeGets: [],
    transcribePosts: [],
    saves: [],
    lastConfigVersion: null,
    transcript: "Synthetic transcript",
    collaborative: new Set(collaborative ? ["c"] : []),
    noteWrite: new Map([
      ["a", write],
      ["b", write],
      ["c", write],
      ["n", false],
      ["s", write],
    ]),
    notes: new Map([
      [
        "a",
        {
          id: "a",
          workspace_id: wid,
          title: "Synthetic page A",
          body: initialBodyA,
          rev: 2,
          indexed: 2,
          updated: "2026-01-01T00:00:00Z",
        },
      ],
      [
        "b",
        {
          id: "b",
          workspace_id: wid,
          title: "Synthetic page B",
          body: initialBodyB,
          rev: 1,
          indexed: 1,
          updated: "2026-01-01T00:00:00Z",
        },
      ],
      [
        "n",
        {
          id: "n",
          workspace_id: wid,
          title: "Read only page N",
          body: "\ufeff# Read only\r\n",
          rev: 1,
          indexed: 1,
          updated: "2026-01-01T00:00:00Z",
        },
      ],
      [
        "c",
        {
          id: "c",
          workspace_id: wid,
          title: "Collaborative page C",
          body: "\ufeff# Collaborative\r\n",
          rev: 1,
          indexed: 1,
          updated: "2026-01-01T00:00:00Z",
        },
      ],
      [
        "s",
        {
          id: "s",
          workspace_id: otherWid,
          title: "Shared page S",
          body: "\ufeff# Shared page\r\n",
          rev: 1,
          indexed: 1,
          updated: "2026-01-01T00:00:00Z",
        },
      ],
    ]),
    shared: shared
      ? [
          {
            id: "s",
            workspace_id: otherWid,
            workspace_name: "Other workspace",
            share_role: "editor",
            title: "Shared page S",
            rev: 1,
            indexed: 1,
            updated: "2026-01-01T00:00:00Z",
          },
        ]
      : [],
    voice: ready
      ? {
          enabled: true,
          base_url: "https://api.invalid/v1",
          model: "whisper-1",
          language: "en",
          api_key_present: true,
          api_key_version: 1,
          api_key_readable: true,
          needs_rotation: false,
        }
      : voiceDefaults(),
  };
  return h;
}

function summaryOf(note) {
  return {
    id: note.id,
    workspace_id: note.workspace_id,
    title: note.title,
    rev: note.rev,
    indexed: note.indexed,
    updated: note.updated,
  };
}

function preflightPayload(h) {
  const v = h.voice;
  const enabled = Boolean(v.enabled);
  const ready =
    enabled &&
    Boolean(v.base_url) &&
    Boolean(v.model) &&
    v.api_key_present &&
    v.api_key_readable &&
    ["auto", "ko", "en"].includes(v.language);
  const configVersion = v.api_key_present
    ? `cv-${v.api_key_version || 0}-${v.enabled ? "1" : "0"}-${v.base_url}-${v.model}-${v.language}-${v.api_key_readable ? "r" : "u"}`
    : null;
  return { enabled, ready, config_version: configVersion };
}

function normalizeBaseUrl(raw) {
  if (raw === "") return "";
  if (!/^https:\/\/[a-z0-9.-]+(\/v1)?$/.test(raw)) return null;
  return raw.endsWith("/v1") ? raw : `${raw}/v1`;
}

async function attachRoutes(page, h) {
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const api = path.slice(4);
    const method = req.method();
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const file = join(dist, basename(path));
      return route.fulfill({
        path: existsSync(file) ? file : join("app", path),
      });
    }
    if (api === "/settings/voice" && method === "GET") {
      if (h.nextGetError) {
        const failure = h.nextGetError;
        h.nextGetError = null;
        return route.fulfill({ status: failure.status, json: { detail: failure.detail } });
      }
      if (h.role !== "owner") {
        return route.fulfill({ status: 403, json: { detail: "forbidden" } });
      }
      return route.fulfill({ json: h.voice });
    }
    if (api === "/settings/voice" && method === "PUT") {
      if (h.role !== "owner") {
        return route.fulfill({ status: 403, json: { detail: "forbidden" } });
      }
      if (h.putGate) {
        h.putStarted = true;
        await h.putGate;
        h.putStarted = false;
      }
      if (h.nextPutError) {
        const failure = h.nextPutError;
        h.nextPutError = null;
        return route.fulfill({ status: failure.status, json: { detail: failure.detail } });
      }
      const body = req.postDataJSON();
      h.puts.push(body);
      const v = h.voice;
      const fail = (status, detail) => route.fulfill({ status, json: { detail } });
      if (body.clear_api_key === true) {
        if (body.enabled) return fail(400, "voice_api_key_required");
        h.voice = voiceDefaults();
        return route.fulfill({ json: h.voice });
      }
      const base = normalizeBaseUrl(body.base_url);
      if (base === null) return fail(400, "voice_base_url_invalid");
      if (body.model !== "" && !/^[A-Za-z0-9_./:-]{1,128}$/.test(body.model)) {
        return fail(400, "voice_model_invalid");
      }
      if (body.language !== undefined && !["auto", "ko", "en"].includes(body.language)) {
        return fail(400, "voice_configuration_invalid");
      }
      const key = body.api_key;
      if (key !== undefined && (typeof key !== "string" || !/^[!-~]{1,512}$/.test(key))) {
        return fail(400, "voice_api_key_invalid");
      }
      if (key !== undefined) {
        if (!base) return fail(400, "voice_base_url_invalid");
        if (!body.model) return fail(400, "voice_model_invalid");
        h.voice = {
          enabled: Boolean(body.enabled),
          base_url: base,
          model: body.model,
          language: body.language || "auto",
          api_key_present: true,
          api_key_version: (v.api_key_version || 0) + 1,
          api_key_readable: true,
          needs_rotation: false,
        };
        return route.fulfill({ json: h.voice });
      }
      if (v.api_key_present) {
        if (!base) return fail(400, "voice_base_url_invalid");
        if (base !== v.base_url) return fail(400, "voice_api_key_required");
        if (!body.model) return fail(400, "voice_model_invalid");
        if (!v.api_key_readable && body.enabled) {
          return fail(503, "llm_credential_unreadable");
        }
        h.voice = {
          ...v,
          enabled: Boolean(body.enabled),
          base_url: base,
          model: body.model,
          language: body.language || "auto",
        };
        return route.fulfill({ json: h.voice });
      }
      if (body.enabled) {
        if (!base) return fail(400, "voice_base_url_invalid");
        if (!body.model) return fail(400, "voice_model_invalid");
        return fail(400, "voice_api_key_required");
      }
      h.voice = {
        ...voiceDefaults(),
        base_url: base,
        model: body.model,
        language: body.language || "auto",
      };
      return route.fulfill({ json: h.voice });
    }
    const transcribeMatch = api.match(/^\/notes\/([^/]+)\/transcribe$/);
    if (transcribeMatch && method === "GET") {
      const noteId = decodeURIComponent(transcribeMatch[1]);
      h.transcribeGets.push({
        noteId,
        workspaceId: req.headers()["x-workspace-id"] || "",
      });
      if (h.nextPreflightError) {
        const failure = h.nextPreflightError;
        h.nextPreflightError = null;
        return route.fulfill({ status: failure.status, json: { detail: failure.detail } });
      }
      if (h.collaborative.has(noteId)) {
        return route.fulfill({ status: 409, json: { detail: "collaboration_required" } });
      }
      const note = h.notes.get(noteId);
      if (!note || note.workspace_id !== h.wid) {
        return route.fulfill({ status: 404, json: { detail: "Note not found" } });
      }
      const payload = preflightPayload(h);
      h.lastConfigVersion = payload.config_version;
      return route.fulfill({ json: payload });
    }
    if (transcribeMatch && method === "POST") {
      const noteId = decodeURIComponent(transcribeMatch[1]);
      const headers = req.headers();
      const body = req.postDataBuffer();
      h.transcribePosts.push({
        noteId,
        headers,
        bodySize: body ? body.length : 0,
        body: body ? Buffer.from(body) : Buffer.alloc(0),
      });
      if (h.postGate) await h.postGate;
      const respond = async (status, detail) => {
        try {
          return await route.fulfill({ status, json: { detail } });
        } catch {
          return;
        }
      };
      if (h.nextPostError) {
        const failure = h.nextPostError;
        h.nextPostError = null;
        return respond(failure.status, failure.detail);
      }
      if (headers["x-voice-consent"] !== "1") {
        return respond(403, "voice_consent_required");
      }
      if (h.collaborative.has(noteId)) {
        return respond(409, "collaboration_required");
      }
      const current = preflightPayload(h);
      if (!current.enabled) return respond(409, "voice_disabled");
      if (!current.ready) return respond(409, "voice_unconfigured");
      if (!headers["x-voice-config"] || headers["x-voice-config"] !== current.config_version) {
        return respond(409, "voice_config_changed");
      }
      if (
        !headers["content-type"] ||
        !/^audio\/(webm|ogg|mp4|wav)$/.test(headers["content-type"])
      ) {
        return respond(415, "voice_format_invalid");
      }
      if (!body || !body.length) return respond(400, "voice_audio_invalid");
      if (body.length > 4 * 1024 * 1024) return respond(413, "voice_too_large");
      try {
        return await route.fulfill({ json: { text: h.transcript } });
      } catch {
        return;
      }
    }
    const notePermMatch = api.match(/^\/notes\/([^/]+)\/permissions$/);
    if (notePermMatch && method === "GET") {
      const noteId = decodeURIComponent(notePermMatch[1]);
      const writable = h.role !== "viewer" && h.noteWrite.get(noteId) === true;
      return route.fulfill({
        json: {
          id: noteId,
          read: true,
          write: writable,
          admin: false,
          restricted: false,
          parent_id: null,
          grants: [],
        },
      });
    }
    const noteAnnotMatch = api.match(/^\/notes\/([^/]+)\/annotations$/);
    if (noteAnnotMatch) {
      return route.fulfill({
        json: {
          manual: { rev: 0, tags: [], categories: [], related: [], suppressions: {} },
          related: [],
          derived: null,
        },
      });
    }
    const noteVersionsMatch = api.match(/^\/notes\/([^/]+)\/versions$/);
    if (noteVersionsMatch && method === "GET") {
      const noteId = decodeURIComponent(noteVersionsMatch[1]);
      const note = h.notes.get(noteId);
      return route.fulfill({
        json: {
          id: noteId,
          current_rev: note?.rev ?? 1,
          items: [],
          next_before_rev: null,
          collaborative: false,
        },
      });
    }
    const noteMatch = api.match(/^\/notes\/([^/]+)$/);
    if (noteMatch) {
      const noteId = decodeURIComponent(noteMatch[1]);
      if (method === "GET") {
        if (h.nextNoteGetError && h.nextNoteGetError.noteId === noteId) {
          const failure = h.nextNoteGetError;
          h.nextNoteGetError = null;
          return route.fulfill({ status: failure.status, json: { detail: failure.detail } });
        }
        if (h.noteGate && h.noteGate.noteId === noteId) {
          h.noteGate.started = true;
          await h.noteGate.promise;
        }
        const note = h.notes.get(noteId);
        if (!note) return route.fulfill({ status: 404, json: { detail: "not_found" } });
        return route.fulfill({ json: note });
      }
      if (method === "PUT") {
        if (h.nextSaveError) {
          const failure = h.nextSaveError;
          h.nextSaveError = null;
          return route.fulfill({ status: failure.status, json: { detail: failure.detail } });
        }
        const body = req.postDataJSON();
        h.saves.push({ noteId, ...body });
        const note = h.notes.get(noteId);
        if (note) {
          note.title = body.title;
          note.body = body.body;
          note.rev += 1;
        }
        return route.fulfill({ json: { id: noteId } });
      }
    }
    if (api === "/session") {
      return route.fulfill({
        json: {
          csrf: "synthetic",
          workspace_id: h.wid,
          role: h.role,
          user: {
            id: h.role === "owner" ? "owner" : "editor",
            username: h.role === "owner" ? "owner" : "editor",
            display_name: h.role === "owner" ? "Owner" : "Editor",
            is_admin: h.role === "owner",
          },
        },
      });
    }
    if (api === "/workspaces") {
      return route.fulfill({
        json: [{ id: h.wid, name: "Synthetic workspace", role: h.role }],
      });
    }
    if (api === "/shared-notes") return route.fulfill({ json: h.shared });
    if (api === "/notes") {
      const list = ["a", "b", "n", "c"].map((id) => summaryOf(h.notes.get(id)));
      return route.fulfill({ json: list });
    }
    if (api === "/preview-blocks" && method === "POST") {
      const body = req.postDataJSON();
      return route.fulfill({
        json: { html: (body.blocks || []).map(() => "<p>preview</p>") },
      });
    }
    const fixed = {
      "/databases": [{ id: "db", workspace_id: h.wid, name: "Synthetic database" }],
      "/graph": { nodes: [], edges: [] },
      "/status": { jobs: [], indexed: 1, total: 1 },
      "/organization/settings": { enabled: false, rev: 1 },
      "/jev/settings": null,
      "/setup/status": { enabled: false },
      "/plugins/installed": [],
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
      "/agent/desktop-status": { running: true, connected: false, pending: false },
      "/workspace/me/navigation": {
        rev: 0,
        updated_at: null,
        pinned_note_ids: [],
        recent_note_ids: [],
        recent_enabled: true,
        section_order: ["favorites", "recent", "shared", "databases", "pages"],
        section_hidden: [],
        section_collapsed: [],
        landing_note_id: null,
      },
    };
    if (api in fixed) return route.fulfill({ json: fixed[api] });
    if (api.startsWith("/backlinks/")) return route.fulfill({ json: [] });
    return route.fulfill({ json: [] });
  });
}

async function instrumentPage(page, { theme, lang }) {
  await page.addInitScript(
    ({ theme, lang }) => {
      localStorage.setItem("wiki-theme", theme);
      localStorage.setItem("graphstead-lang", lang);
      const probe = {
        getUserMediaCalls: 0,
        stoppedTracks: 0,
        lateStops: 0,
        mode: "real",
        deferred: null,
        originalFlush: null,
        flushCalls: 0,
        originalMediaRecorder: window.MediaRecorder,
      };
      window.__voiceProbe = probe;
      const mediaDevices = navigator.mediaDevices;
      if (mediaDevices && mediaDevices.getUserMedia) {
        const original = mediaDevices.getUserMedia.bind(mediaDevices);
        mediaDevices.getUserMedia = async (constraints) => {
          probe.getUserMediaCalls++;
          if (probe.mode === "pending") {
            return await new Promise((resolve, reject) => {
              probe.deferred = { resolve, reject };
            });
          }
          if (probe.mode === "deny") {
            throw new DOMException("Permission denied", "NotAllowedError");
          }
          if (probe.mode === "stub") {
            return {
              getTracks: () => [
                {
                  stop: () => {
                    probe.stoppedTracks++;
                  },
                },
              ],
            };
          }
          const stream = await original(constraints);
          for (const track of stream.getTracks()) {
            const stop = track.stop.bind(track);
            track.stop = () => {
              probe.stoppedTracks++;
              stop();
            };
          }
          return stream;
        };
      }
    },
    { theme, lang },
  );
}

function waitPut(page, status = 200) {
  return page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/settings/voice") &&
      response.request().method() === "PUT" &&
      response.status() === status,
  );
}

function normalizeText(value) {
  return (value || "").replace(/\s+/g, " ").trim();
}

async function openSettings(page, width, lang) {
  if (
    width === 390 &&
    !(await page
      .locator(".drawer")
      .isVisible()
      .catch(() => false))
  ) {
    await page.locator("[data-sidebar-toggle=true]:visible").first().click();
  }
  await page.locator(".account:visible").first().click();
  const menu = page.locator(".pop.account-menu");
  await menu.waitFor();
  await menu
    .locator('[role="menuitem"]')
    .filter({ hasText: lang === "ko" ? "설정" : "Settings" })
    .click();
  await page.locator(".settings-dlg").waitFor();
}

async function closeSettings(page) {
  await page.keyboard.press("Escape");
  await page.locator(".settings-dlg").waitFor({ state: "hidden" });
}

async function openVoiceSettings(page, width, lang, T) {
  await openSettings(page, width, lang);
  const input = page.locator(".settings-search-input");
  await input.fill(lang === "ko" ? "받아쓰기" : "dictation");
  await page.locator('.settings-search-item[id$="voice.config"]').waitFor();
  await input.press("Enter");
  await page.locator(".voice-settings").waitFor();
  await page.waitForFunction(
    () =>
      document.activeElement?.closest("[data-setting-id]")?.getAttribute("data-setting-id") ===
      "voice.config",
  );
}

async function assertNoOverflow(page, label) {
  const fits = await page.evaluate(
    () =>
      document.documentElement.scrollWidth <= window.innerWidth &&
      document.body.scrollWidth <= window.innerWidth,
  );
  assert.equal(fits, true, `horizontal overflow: ${label}`);
}

async function assertTouchTargets(page, selector, label) {
  const small = await page.evaluate((sel) => {
    return [...document.querySelectorAll(sel)]
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => ({
        text: (el.textContent || "").trim().slice(0, 30),
        height: el.getBoundingClientRect().height,
      }))
      .filter((item) => item.height < 44);
  }, selector);
  assert.deepEqual(small, [], `touch targets under 44px: ${label}`);
}

async function toggleSource(page, T, enabled) {
  await page.locator(`[aria-label="${T.topbar.pageMenuLabel}"]`).first().click();
  await page.locator(".page-actions-dialog").waitFor();
  await page
    .locator(".page-actions-styles .style-toggle-row", {
      hasText: T.editor.sourceEditorLabel,
    })
    .locator("button")
    .click();
  await page.keyboard.press("Escape");
  await page.locator(".page-actions-dialog").waitFor({ state: "hidden" });
  if (enabled) await page.locator("#m3-source").waitFor();
  else await page.locator("#blocks").waitFor();
}

async function recordAndStop(page, root, T) {
  await root.locator(".voice-record-btn").click();
  await page.waitForFunction(
    () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recording",
  );
  await page.waitForTimeout(350);
  const timer = root.locator(".voice-timer");
  await timer.waitFor();
  assert.match(normalizeText(await timer.innerText()), /^\d{2}:\d{2}$/);
  await root.getByRole("button", { name: T.voice.stop, exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
  );
}

async function sendRecorded(page, root, T, noteId) {
  await Promise.all([
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname === `/api/notes/${noteId}/transcribe` &&
        response.request().method() === "POST",
    ),
    root.getByRole("button", { name: T.voice.send, exact: true }).click(),
  ]);
  await root.locator("[data-voice-transcript]").waitFor();
}

async function saveCurrentNote(page, h, noteId) {
  const before = h.saves.length;
  const [response] = await Promise.all([
    page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === `/api/notes/${noteId}` && res.request().method() === "PUT",
    ),
    page.locator("button.save").click(),
  ]);
  assert.equal(response.status(), 200);
  await page.waitForFunction(
    () => !document.querySelector("button.save")?.hasAttribute("data-dirty"),
  );
  for (let i = 0; i < 100 && h.saves.length === before; i++) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(h.saves.length, before + 1);
  return h.saves[h.saves.length - 1];
}

async function assertNoAudioStorage(page, forbidden) {
  const storage = await page.evaluate(async () => {
    const databases = typeof indexedDB.databases === "function" ? await indexedDB.databases() : [];
    const cacheKeys = "caches" in window ? await caches.keys() : [];
    return {
      localStorage: JSON.stringify(localStorage),
      sessionStorage: JSON.stringify(sessionStorage),
      databases: databases.map((db) => db.name),
      cacheKeys,
    };
  });
  assert.deepEqual(storage.databases, []);
  assert.deepEqual(storage.cacheKeys, []);
  for (const value of forbidden) {
    assert.equal(
      storage.localStorage.includes(value),
      false,
      `localStorage leaked ${value.slice(0, 16)}`,
    );
    assert.equal(
      storage.sessionStorage.includes(value),
      false,
      `sessionStorage leaked ${value.slice(0, 16)}`,
    );
  }
  assert.equal(storage.localStorage.includes("audio/webm"), false);
}

async function openPage(browser, options) {
  const { width, height, theme, lang, harness } = options;
  const page = await browser.newPage({
    locale: lang === "ko" ? "ko-KR" : "en-US",
    viewport: { width, height },
    colorScheme: theme,
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await instrumentPage(page, { theme, lang });
  await attachRoutes(page, harness);
  return { page, errors };
}

async function openNoteUrl(page, harness, noteId = "a") {
  await page.goto(`https://example.invalid/?workspace=${harness.wid}&note=${noteId}`);
  await page.locator("#note-title").waitFor();
  await page.locator("#blocks, .source-live textarea").first().waitFor();
}

async function triggerSidebarNote(page, width, title) {
  if (
    width === 390 &&
    !(await page
      .locator(".drawer")
      .isVisible()
      .catch(() => false))
  ) {
    await page.locator("[data-sidebar-toggle=true]:visible").first().click();
  }
  const row = page
    .locator(`.notion-tree:visible [role="treeitem"][aria-label="${title}"] .page-name`)
    .first();
  await row.waitFor();
  await row.click();
  if (width === 390) {
    await page.keyboard.press("Escape");
    await page.locator(".drawer").waitFor({ state: "hidden" });
  }
}

async function openSidebarNote(page, width, title) {
  await triggerSidebarNote(page, width, title);
  await page.waitForFunction(
    (wanted) => document.querySelector("#note-title")?.value === wanted,
    title,
  );
}

async function waitForPreflightGet(h, noteId, previousCount) {
  for (let i = 0; i < 150; i++) {
    const last = h.transcribeGets[h.transcribeGets.length - 1];
    if (h.transcribeGets.length > previousCount && last?.noteId === noteId) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`preflight GET for ${noteId} not observed`);
}

async function waitBlockedMessage(page, expected) {
  await page.waitForFunction((text) => {
    const root = document.querySelector(".voice-dictation");
    return root?.dataset.voiceStatus === "blocked" && (root.innerText || "").includes(text);
  }, normalizeText(expected));
}

async function runSettingsFlow(page, h, T, lang, width) {
  await openVoiceSettings(page, width, lang, T);
  const section = page.locator(".voice-settings");
  const saveButton = section.locator('button[type="submit"]');
  const toggle = section.locator(".voice-toggle-row [role=switch]");
  assert.equal(await toggle.getAttribute("aria-checked"), "false");
  assert.ok(
    normalizeText(await section.locator(".voice-banner").innerText()).includes(
      normalizeText(T.voice.statusOff),
    ),
  );
  assert.equal(await section.locator(".voice-inline-error").count(), 0);
  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-checked"), "true");
  await section.locator(".voice-inline-error").waitFor();
  assert.equal(await saveButton.isDisabled(), true);
  const baseUrl = section.getByRole("textbox", { name: T.voice.baseUrlLabel, exact: true });
  const model = section.getByRole("textbox", { name: T.voice.modelLabel, exact: true });
  const language = section.getByRole("combobox", { name: T.voice.languageLabel, exact: true });
  const key = section.locator("#voice-api-key");
  await baseUrl.fill("https://api.invalid/v1");
  await model.fill("whisper-1");
  await language.selectOption("ko");
  assert.equal(await key.getAttribute("type"), "password");
  assert.equal(await key.inputValue(), "");
  assert.equal(
    await section.locator(".voice-key-badge").getAttribute("data-voice-key-state"),
    T.voice.keyNotSet,
  );
  await key.fill(SECRET);
  assert.equal(await section.locator(".voice-inline-error").count(), 0);
  assert.equal(await saveButton.isDisabled(), false);
  if (width === 390) {
    await assertTouchTargets(
      page,
      ".voice-settings .btn, .voice-settings .field",
      "voice settings controls",
    );
  }
  await assertNoOverflow(page, `${lang} settings draft`);
  await Promise.all([waitPut(page), saveButton.click()]);
  await section.locator(".voice-success").waitFor();
  assert.equal(h.puts.length, 1);
  assert.deepEqual(h.puts[0], {
    enabled: true,
    base_url: "https://api.invalid/v1",
    model: "whisper-1",
    language: "ko",
    api_key: SECRET,
  });
  assert.equal(await key.inputValue(), "");
  assert.equal(
    await section.locator(".voice-key-badge").getAttribute("data-voice-key-state"),
    T.voice.keySaved,
  );
  assert.ok(
    normalizeText(await section.locator(".voice-banner").innerText()).includes(
      normalizeText(T.voice.statusReady),
    ),
  );
  assert.equal(
    await page.evaluate((secret) => JSON.stringify(localStorage).includes(secret), SECRET),
    false,
  );
  // Blank password retains the saved key.
  await Promise.all([waitPut(page), saveButton.click()]);
  assert.equal(h.puts.length, 2);
  assert.equal("api_key" in h.puts[1], false);
  assert.equal(h.puts[1].enabled, true);
  assert.equal(await key.inputValue(), "");
  // Clearing unsaved input leaves the stored key, then replacement saves a new key.
  await key.fill(SECRET_TWO);
  assert.equal(
    await section.locator(".voice-key-badge").getAttribute("data-voice-key-state"),
    T.voice.keyReplace,
  );
  await section.getByRole("button", { name: T.voice.clearKey, exact: true }).click();
  assert.equal(await key.inputValue(), "");
  assert.equal(
    await section.locator(".voice-key-badge").getAttribute("data-voice-key-state"),
    T.voice.keySaved,
  );
  await key.fill(SECRET_THREE);
  await Promise.all([waitPut(page), saveButton.click()]);
  assert.equal(h.puts.length, 3);
  assert.equal(h.puts[2].api_key, SECRET_THREE);
  assert.equal(h.voice.api_key_version, 2);
  assert.equal(await key.inputValue(), "");
  // Unreadable stored key error stays distinct and never echoes a raw error.
  h.nextPutError = { status: 503, detail: "llm_credential_unreadable" };
  await Promise.all([waitPut(page, 503), saveButton.click()]);
  const unreadableError = section.locator(".voice-error[role='alert']");
  await unreadableError.waitFor();
  assert.equal(
    normalizeText(await unreadableError.innerText()),
    normalizeText(T.voice.credentialUnreadable),
  );
  assert.equal(h.puts.length, 3);
  assert.equal(await key.inputValue(), "");
  assert.ok(
    normalizeText(await section.locator(".voice-banner").innerText()).includes(
      normalizeText(T.voice.statusReady),
    ),
  );
  // Loaded unreadable key shows guidance, requires disabled state, and clears the stored key.
  h.voice = { ...h.voice, enabled: true, api_key_readable: false, needs_rotation: false };
  await closeSettings(page);
  await openVoiceSettings(page, width, lang, T);
  const section2 = page.locator(".voice-settings");
  const warningBanner = section2.locator(".voice-banner.is-warning");
  await warningBanner.waitFor();
  assert.ok(
    normalizeText(await warningBanner.innerText()).includes(
      normalizeText(T.voice.credentialUnreadable),
    ),
  );
  assert.ok(
    (await section2.locator(".voice-note.is-warning").innerText()).includes(
      normalizeText(T.voice.unreadableHint),
    ),
  );
  const toggle2 = section2.locator(".voice-toggle-row [role=switch]");
  const removeButton = section2.getByRole("button", {
    name: T.voice.removeStoredKey,
    exact: true,
  });
  assert.equal(await removeButton.isDisabled(), true);
  await toggle2.click();
  assert.equal(await removeButton.isDisabled(), false);
  await removeButton.click();
  await section2.getByRole("button", { name: T.voice.keepStoredKey, exact: true }).waitFor();
  const clearNote = section2.locator(".voice-note.is-warning").last();
  await clearNote.waitFor();
  assert.ok(normalizeText(await clearNote.innerText()).includes(normalizeText(T.voice.clearReady)));
  assert.equal(await section2.locator("#voice-api-key").isDisabled(), true);
  assert.equal(
    await section2.getByRole("textbox", { name: T.voice.modelLabel, exact: true }).isDisabled(),
    true,
  );
  await Promise.all([waitPut(page), section2.locator('button[type="submit"]').click()]);
  assert.equal(h.puts.length, 4);
  assert.deepEqual(h.puts[3], {
    enabled: false,
    base_url: "",
    model: "",
    language: "auto",
    clear_api_key: true,
  });
  assert.equal(h.voice.api_key_present, false);
  await section2.locator(".voice-success").waitFor();
  assert.equal(await section2.locator("#voice-api-key").inputValue(), "");
  assert.equal(await section2.locator("#voice-api-key").isDisabled(), false);
  // Re-enable so the note editor can exercise dictation.
  await section2.locator(".voice-toggle-row [role=switch]").click();
  await section2
    .getByRole("textbox", { name: T.voice.baseUrlLabel, exact: true })
    .fill("https://api.invalid/v1");
  await section2.getByRole("textbox", { name: T.voice.modelLabel, exact: true }).fill("whisper-2");
  await section2.locator("#voice-api-key").fill(SECRET_FOUR);
  await Promise.all([waitPut(page), section2.locator('button[type="submit"]').click()]);
  assert.equal(h.puts.length, 5);
  assert.equal(h.voice.enabled, true);
  assert.equal(h.voice.model, "whisper-2");
  assert.equal(
    await page.evaluate(
      (values) => values.some((value) => JSON.stringify(localStorage).includes(value)),
      [SECRET, SECRET_TWO, SECRET_THREE, SECRET_FOUR],
    ),
    false,
  );
  await assertNoOverflow(page, `${lang} settings saved`);
  await closeSettings(page);
}

async function runDictationFlow(page, h, T, lang, width) {
  const root = page.locator(".voice-dictation");
  await root.waitFor();
  await page.waitForFunction(
    () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
  );
  assert.ok(h.transcribeGets.length >= 1, "preflight GET happens before microphone access");
  assert.equal(await page.evaluate(() => window.__voiceProbe.getUserMediaCalls), 0);
  assert.equal(await root.locator(".voice-record-btn").isDisabled(), false);
  assert.ok(normalizeText(await root.locator(".voice-consent").innerText()).length > 0);
  if (width === 390) {
    await assertTouchTargets(
      page,
      ".voice-dictation .btn, .voice-dictation .voice-upload-btn",
      "dictation idle controls",
    );
  }
  await assertNoOverflow(page, `${lang} dictation idle`);
  // Simulate a pending inline editor edit that only becomes visible when flushed.
  const marker = `Pending inline ${lang}`;
  await page.evaluate((pending) => {
    const probe = window.__voiceProbe;
    probe.flushCalls = 0;
    probe.originalFlush = window.wikiFlushBlock;
    window.wikiFlushBlock = () => {
      const raw = probe.originalFlush ? probe.originalFlush() : undefined;
      if (typeof raw !== "string") return raw;
      probe.flushCalls++;
      if (raw.includes(pending)) return raw;
      return `${raw}\r\n\r\n${pending}`;
    };
  }, marker);
  h.transcript = `First dictation ${lang} 한국어`;
  const preflightCount = h.transcribeGets.length;
  await recordAndStop(page, root, T);
  assert.ok((await page.evaluate(() => window.__voiceProbe.stoppedTracks)) >= 1);
  await sendRecorded(page, root, T, "a");
  assert.equal(await root.locator("[data-voice-transcript]").innerText(), h.transcript);
  const previewAnnouncement = root.locator("[data-voice-preview-announcement]");
  await previewAnnouncement.waitFor();
  assert.equal(
    normalizeText(await previewAnnouncement.innerText()),
    normalizeText(T.voice.previewReady),
  );
  assert.equal(await previewAnnouncement.getAttribute("role"), "status");
  assert.equal(await previewAnnouncement.getAttribute("aria-live"), "polite");
  assert.equal((await previewAnnouncement.innerText()).includes(h.transcript), false);
  assert.ok(h.transcribeGets.length >= preflightCount + 1, "fresh preflight before send");
  const post = h.transcribePosts[h.transcribePosts.length - 1];
  assert.equal(post.noteId, "a");
  assert.equal(post.headers["x-voice-consent"], "1");
  assert.equal(post.headers["x-csrf"], "synthetic");
  assert.equal(post.headers["x-workspace-id"], h.wid);
  assert.equal(post.headers["content-type"], "audio/webm");
  assert.equal(post.headers["x-voice-config"], h.lastConfigVersion);
  assert.match(post.headers["x-voice-duration-ms"], /^\d+$/);
  assert.ok(Number(post.headers["x-voice-duration-ms"]) >= 1);
  assert.ok(Number(post.headers["x-voice-duration-ms"]) <= 120000);
  assert.ok(post.bodySize > 0);
  assert.equal(
    await page.evaluate(
      (text) => document.querySelector("#blocks")?.innerText.includes(text) ?? false,
      h.transcript,
    ),
    false,
    "transcript must not be inserted before Append",
  );
  if (width === 390) {
    await assertTouchTargets(page, ".voice-dictation .btn", "dictation transcript controls");
  }
  await assertNoOverflow(page, `${lang} dictation transcript preview`);
  await root.getByRole("button", { name: T.voice.append, exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
  );
  assert.ok((await page.evaluate(() => window.__voiceProbe.flushCalls)) >= 1);
  assert.equal(
    await page.evaluate(() => document.activeElement?.classList.contains("voice-dictation")),
    true,
  );
  const expectedInline = h.initialBodyA + "\r\n\r\n" + marker + "\r\n\r\n" + h.transcript;
  const savedInline = await saveCurrentNote(page, h, "a");
  assert.equal(savedInline.body, expectedInline);
  assert.ok(savedInline.body.startsWith("\ufeff# Synthetic page\r\n\r\nFirst paragraph ✅\n"));
  // Restore the original flush hook before unmounting the inline editor.
  await page.evaluate(() => {
    const probe = window.__voiceProbe;
    if (probe.originalFlush) window.wikiFlushBlock = probe.originalFlush;
    else delete window.wikiFlushBlock;
  });
  await toggleSource(page, T, true);
  const toLf = (value) => value.replace(/\r\n?/g, "\n");
  const source = page.locator("#m3-source");
  assert.equal(await source.inputValue(), toLf(expectedInline));
  // App undo/redo shortcuts work when focus is on the non-editable dictation panel.
  await page.evaluate(() => document.querySelector(".voice-dictation")?.focus());
  await page.keyboard.press("Control+z");
  await page.waitForFunction(
    (text) => document.querySelector("#m3-source")?.value === text,
    toLf(h.initialBodyA + "\r\n\r\n" + marker),
  );
  await page.evaluate(() => document.querySelector(".voice-dictation")?.focus());
  await page.keyboard.press("Control+Shift+z");
  await page.waitForFunction(
    (text) => document.querySelector("#m3-source")?.value === text,
    toLf(expectedInline),
  );
  // Pending source edit stays intact through recording and Append.
  const sourceLine = `Pending source ${lang}`;
  await source.click();
  await page.evaluate(() => {
    const el = document.querySelector("#m3-source");
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  });
  await page.keyboard.type(`\n\n${sourceLine}`);
  await page.waitForFunction(
    (needle) => document.querySelector("#m3-source")?.value.includes(needle),
    sourceLine,
  );
  const rawBeforeSecond = await source.inputValue();
  h.transcript = `Second dictation ${lang} 日本語`;
  await recordAndStop(page, root, T);
  await sendRecorded(page, root, T, "a");
  await page.evaluate(() => {
    const el = document.querySelector("#m3-source");
    el.focus();
    el.setSelectionRange(2, 5);
  });
  await root.getByRole("button", { name: T.voice.append, exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
  );
  const selectionAfterAppend = await page.evaluate(() => {
    const el = document.querySelector("#m3-source");
    return {
      start: el.selectionStart,
      end: el.selectionEnd,
      textareaFocused: document.activeElement === el,
      rootFocused: Boolean(document.activeElement?.classList.contains("voice-dictation")),
    };
  });
  assert.equal(selectionAfterAppend.start, 2);
  assert.equal(selectionAfterAppend.end, 5);
  assert.equal(selectionAfterAppend.textareaFocused, false);
  assert.equal(selectionAfterAppend.rootFocused, true);
  const valueAfterSecond = await source.inputValue();
  assert.equal(valueAfterSecond, `${rawBeforeSecond}\n\n${h.transcript}`);
  await page.evaluate(() => document.querySelector(".voice-dictation")?.focus());
  await page.keyboard.press("Control+z");
  await page.waitForFunction(
    (text) => document.querySelector("#m3-source")?.value === text,
    rawBeforeSecond,
  );
  await page.evaluate(() => document.querySelector(".voice-dictation")?.focus());
  await page.keyboard.press("Control+Shift+z");
  await page.waitForFunction(
    (text) => document.querySelector("#m3-source")?.value === text,
    valueAfterSecond,
  );
  // Cancel during recording clears state and stops every microphone track.
  const stoppedBeforeCancel = await page.evaluate(() => window.__voiceProbe.stoppedTracks);
  const mediaCallsBeforeCancel = await page.evaluate(() => window.__voiceProbe.getUserMediaCalls);
  await root.locator(".voice-record-btn").click();
  await page.waitForFunction(
    () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recording",
  );
  await root.getByRole("button", { name: T.voice.cancel, exact: true }).click();
  await page.waitForFunction(
    () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
  );
  assert.ok(
    (await page.evaluate(() => window.__voiceProbe.getUserMediaCalls)) > mediaCallsBeforeCancel,
  );
  assert.ok(
    (await page.evaluate(() => window.__voiceProbe.stoppedTracks)) >= stoppedBeforeCancel + 1,
  );
  assert.equal(await root.locator("[data-voice-transcript]").count(), 0);
  // Normal dirty save path surfaces a version conflict and disables dictation.
  h.nextSaveError = { status: 409, detail: "conflict" };
  const [conflictResponse] = await Promise.all([
    page.waitForResponse(
      (res) => new URL(res.url()).pathname === "/api/notes/a" && res.request().method() === "PUT",
    ),
    page.locator("button.save").click(),
  ]);
  assert.equal(conflictResponse.status(), 409);
  await page.locator(".banner[role='alert']").waitFor();
  assert.ok(
    normalizeText(await page.locator(".banner[role='alert']").innerText()).includes(
      normalizeText(T.editor.conflictBanner),
    ),
  );
  await page.waitForFunction(
    () => document.querySelector(".voice-dictation")?.dataset.voiceDisabled === "true",
  );
  assert.equal(
    await page.evaluate(
      () => document.querySelector(".voice-dictation .voice-record-btn")?.disabled,
    ),
    true,
  );
  assert.ok(normalizeText(await root.innerText()).includes(normalizeText(T.voice.conflictBlocked)));
  assert.ok((await source.inputValue()).includes(h.transcript));
  await assertNoOverflow(page, `${lang} dictation conflict`);
  await assertNoAudioStorage(page, [
    SECRET,
    SECRET_TWO,
    SECRET_THREE,
    SECRET_FOUR,
    h.transcript,
    "First dictation",
    "Second dictation",
  ]);
}

async function runMainCombo(browser, { width, height, theme, lang }) {
  const T = LOCALES[lang];
  const h = createHarness();
  const { page, errors } = await openPage(browser, {
    width,
    height,
    theme,
    lang,
    harness: h,
  });
  try {
    await openNoteUrl(page, h, "a");
    await page.waitForFunction(() => typeof window.wikiFlushBlock === "function");
    // Preflight must block before settings are enabled, and record stays disabled.
    const root = page.locator(".voice-dictation");
    await root.waitFor();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "blocked",
    );
    assert.equal(await root.locator(".voice-record-btn").isDisabled(), true);
    assert.ok(normalizeText(await root.innerText()).includes(normalizeText(T.voice.disabled)));
    assert.equal(await page.evaluate(() => window.__voiceProbe.getUserMediaCalls), 0);
    assert.ok(h.transcribeGets.length >= 1);
    await openVoiceSettings(page, width, lang, T);
    await closeSettings(page);
    await runSettingsFlow(page, h, T, lang, width);
    await runDictationFlow(page, h, T, lang, width);
    assert.deepEqual(errors, []);
    console.log("PASS main", width, height, theme, lang);
  } catch (error) {
    await assertNoAudioStorage(page, [SECRET, SECRET_TWO, SECRET_THREE, SECRET_FOUR]).catch(
      () => {},
    );
    console.error("FAIL main", width, height, theme, lang, errors.slice(0, 2), error.stack);
    throw error;
  } finally {
    await page.close();
  }
}

async function runEdgeSuite(browser, { width, height, theme, lang }) {
  const T = LOCALES[lang];
  const h = createHarness({ ready: true, shared: true });
  const { page, errors } = await openPage(browser, {
    width,
    height,
    theme,
    lang,
    harness: h,
  });
  try {
    await openNoteUrl(page, h, "a");
    const root = page.locator(".voice-dictation");
    await root.waitFor();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    // Microphone denial maps to the dedicated message.
    await page.evaluate(() => {
      window.__voiceProbe.mode = "deny";
    });
    await root.locator(".voice-record-btn").click();
    const denyAlert = root.locator(".voice-error[role='alert']");
    await denyAlert.waitFor();
    assert.equal(normalizeText(await denyAlert.innerText()), normalizeText(T.voice.micDenied));
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    const callsAfterDeny = await page.evaluate(() => window.__voiceProbe.getUserMediaCalls);
    assert.ok(callsAfterDeny >= 1);
    await page.evaluate(() => {
      window.__voiceProbe.mode = "real";
    });
    // Synchronous MediaRecorder.start failure stops every track and allows retry.
    const stoppedBeforeStartFailure = await page.evaluate(() => window.__voiceProbe.stoppedTracks);
    await page.evaluate(() => {
      window.__voiceProbe.mode = "stub";
      window.MediaRecorder = class {
        static isTypeSupported(mime) {
          return mime === "audio/webm";
        }
        constructor(stream, options) {
          this.stream = stream;
          this.mimeType = options.mimeType;
          this.state = "inactive";
          this.ondataavailable = null;
          this.onstop = null;
          this.onerror = null;
        }
        start() {
          throw new DOMException("Not supported", "NotSupportedError");
        }
        stop() {}
      };
    });
    await root.locator(".voice-record-btn").click();
    const startFailureAlert = root.locator(".voice-error[role='alert']");
    await startFailureAlert.waitFor();
    assert.equal(
      normalizeText(await startFailureAlert.innerText()),
      normalizeText(T.voice.unsupported),
    );
    assert.equal(
      await startFailureAlert.getAttribute("data-voice-error-code"),
      "voice_unsupported",
    );
    assert.ok(
      (await page.evaluate(() => window.__voiceProbe.stoppedTracks)) > stoppedBeforeStartFailure,
    );
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    await page.evaluate(() => {
      window.MediaRecorder = window.__voiceProbe.originalMediaRecorder;
      window.__voiceProbe.mode = "real";
    });
    await root.locator(".voice-record-btn").click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recording",
    );
    assert.equal(await root.locator(".voice-error[role='alert']").count(), 0);
    await root.getByRole("button", { name: T.voice.cancel, exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    // Late permission grant after Cancel stops every track.
    await page.evaluate(() => {
      window.__voiceProbe.mode = "pending";
      window.__voiceProbe.lateStops = 0;
    });
    await root.locator(".voice-record-btn").click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "requesting",
    );
    const cancelRequesting = root.getByRole("button", { name: T.voice.cancel, exact: true });
    await cancelRequesting.click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    await page.evaluate(() => {
      const probe = window.__voiceProbe;
      probe.mode = "real";
      probe.deferred.resolve({
        getTracks: () => [
          {
            stop() {
              probe.lateStops++;
            },
          },
        ],
      });
    });
    await page.waitForFunction(() => window.__voiceProbe.lateStops === 1);
    assert.equal(await root.locator(".voice-error[role='alert']").count(), 0);
    // Navigation while a permission prompt is pending also stops late tracks.
    await page.evaluate(() => {
      window.__voiceProbe.mode = "pending";
    });
    await root.locator(".voice-record-btn").click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "requesting",
    );
    await openSidebarNote(page, width, "Synthetic page B");
    await page.locator(".voice-dictation").waitFor();
    await page.evaluate(() => {
      const probe = window.__voiceProbe;
      probe.mode = "real";
      probe.deferred.resolve({
        getTracks: () => [
          {
            stop() {
              probe.lateStops++;
            },
          },
        ],
      });
    });
    await page.waitForFunction(() => window.__voiceProbe.lateStops === 2);
    // Navigation while recording stops tracks.
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    const stoppedBeforeNav = await page.evaluate(() => window.__voiceProbe.stoppedTracks);
    await page.locator(".voice-dictation .voice-record-btn").click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recording",
    );
    await openSidebarNote(page, width, "Synthetic page A");
    await page.waitForFunction(
      (count) => window.__voiceProbe.stoppedTracks > count,
      stoppedBeforeNav,
    );
    // Error code mapping for POST transcribe using the upload fallback.
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    const fileInput = page.locator(".voice-dictation input[type=file]");
    const upload = async (name, mime, buffer) => {
      await fileInput.setInputFiles({ name, mimeType: mime, buffer });
    };
    const validAudio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6]);
    const ensureRecorded = async () => {
      const phase = await page.evaluate(
        () => document.querySelector(".voice-dictation")?.dataset.voicePhase,
      );
      if (phase !== "recorded") await upload("clip.webm", "audio/webm", validAudio);
      await page.waitForFunction(
        () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
      );
    };
    // Pending navigation invalidates the originating epoch before Append can commit.
    h.transcript = "Pending navigation transcript";
    await upload("pending-nav.webm", "audio/webm", validAudio);
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
    );
    await sendRecorded(page, root, T, "a");
    const savesBeforePendingNav = h.saves.length;
    h.noteGate = { noteId: "b", started: false, promise: null };
    h.noteGate.promise = new Promise((resolve) => {
      h.releaseNoteGate = resolve;
    });
    await triggerSidebarNote(page, width, "Synthetic page B");
    for (let i = 0; i < 150 && !h.noteGate?.started; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(h.noteGate.started, true);
    assert.equal(await page.locator("#note-title").inputValue(), "Synthetic page A");
    await root.getByRole("button", { name: T.voice.append, exact: true }).click();
    const pendingAppendAlert = root.locator(".voice-error[role='alert']");
    await pendingAppendAlert.waitFor();
    assert.equal(
      normalizeText(await pendingAppendAlert.innerText()),
      normalizeText(T.voice.appendBlocked),
    );
    assert.equal(await root.locator("[data-voice-transcript]").innerText(), h.transcript);
    assert.equal(
      await page.evaluate(
        (text) => document.querySelector("#blocks")?.innerText.includes(text) ?? false,
        h.transcript,
      ),
      false,
    );
    assert.equal(h.saves.length, savesBeforePendingNav);
    assert.equal(h.notes.get("a").body, h.initialBodyA);
    h.releaseNoteGate();
    h.noteGate = null;
    await page.waitForFunction(
      () => document.querySelector("#note-title")?.value === "Synthetic page B",
    );
    assert.equal(h.notes.get("b").body, h.initialBodyB);
    assert.equal(
      await page.evaluate(
        (text) => document.querySelector("#blocks")?.innerText.includes(text) ?? false,
        h.transcript,
      ),
      false,
    );
    await openSidebarNote(page, width, "Synthetic page A");
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    // Send is bound to the preflight config_version shown before the click.
    const oldConfigVersion = h.lastConfigVersion;
    h.transcript = "Config binding transcript";
    await upload("config-binding.webm", "audio/webm", validAudio);
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
    );
    const uploadReadyText = normalizeText(await root.locator(".voice-status").last().innerText());
    assert.ok(uploadReadyText.includes("KB"));
    assert.equal(/\b0(?:\.0)?\s*(?:s|초)\b/.test(uploadReadyText), false);
    h.voice = {
      ...h.voice,
      base_url: "https://api2.invalid/v1",
      model: "whisper-2",
    };
    const postsBeforeConfigChange = h.transcribePosts.length;
    const [changedPreflight] = await Promise.all([
      page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/notes/a/transcribe" &&
          res.request().method() === "GET",
      ),
      root.getByRole("button", { name: T.voice.send, exact: true }).click(),
    ]);
    assert.equal(changedPreflight.status(), 200);
    const configAlert = root.locator(".voice-error[role='alert']");
    await configAlert.waitFor();
    assert.equal(
      normalizeText(await configAlert.innerText()),
      normalizeText(T.voice.configChanged),
    );
    assert.notEqual(
      normalizeText(T.voice.configChanged),
      normalizeText(T.voice.configChangedAfterSend),
    );
    assert.equal(await configAlert.getAttribute("data-voice-error-code"), "voice_config_changed");
    assert.equal(h.transcribePosts.length, postsBeforeConfigChange);
    assert.equal(
      await page.evaluate(() => document.querySelector(".voice-dictation")?.dataset.voicePhase),
      "recorded",
    );
    assert.equal(
      await root.getByRole("button", { name: T.voice.send, exact: true }).isDisabled(),
      false,
    );
    const [confirmedPost] = await Promise.all([
      page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/notes/a/transcribe" &&
          res.request().method() === "POST",
      ),
      root.getByRole("button", { name: T.voice.send, exact: true }).click(),
    ]);
    assert.equal(confirmedPost.status(), 200);
    assert.equal(h.transcribePosts.length, postsBeforeConfigChange + 1);
    assert.notEqual(h.lastConfigVersion, oldConfigVersion);
    assert.equal(
      h.transcribePosts[h.transcribePosts.length - 1].headers["x-voice-config"],
      h.lastConfigVersion,
    );
    await root.locator("[data-voice-transcript]").waitFor();
    assert.equal(await root.locator("[data-voice-transcript]").innerText(), h.transcript);
    await root.getByRole("button", { name: T.voice.cancel, exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    const postErrors = [
      ["voice_consent_required", 403, T.voice.consentRequired],
      ["voice_config_changed", 409, T.voice.configChangedAfterSend],
      ["voice_busy", 429, T.voice.busy],
      ["voice_timeout", 504, T.voice.timeout],
      ["voice_endpoint_blocked", 503, T.voice.endpointBlocked],
      ["llm_credential_unreadable", 503, T.voice.credentialUnreadable],
      ["llm_encryption_key_unavailable", 503, T.voice.encryptionKeyUnavailable],
      ["voice_provider_failed", 502, T.voice.providerFailed],
      ["voice_response_invalid", 502, T.voice.responseInvalid],
      ["voice_too_large", 413, T.voice.tooLarge],
      ["voice_format_invalid", 415, T.voice.formatInvalid],
      ["voice_audio_invalid", 400, T.voice.audioInvalid],
    ];
    for (const [code, status, expected] of postErrors) {
      await ensureRecorded();
      h.nextPostError = { status, detail: code };
      const [response] = await Promise.all([
        page.waitForResponse(
          (res) =>
            new URL(res.url()).pathname === "/api/notes/a/transcribe" &&
            res.request().method() === "POST",
        ),
        page
          .locator(".voice-dictation")
          .getByRole("button", {
            name: T.voice.send,
            exact: true,
          })
          .click(),
      ]);
      assert.equal(response.status(), status);
      const alert = page.locator(".voice-dictation .voice-error[role='alert']");
      await alert.waitFor();
      assert.equal(normalizeText(await alert.innerText()), normalizeText(expected), code);
      assert.equal(await alert.getAttribute("data-voice-error-code"), code);
      if (code === "voice_config_changed") {
        assert.notEqual(
          normalizeText(await alert.innerText()),
          normalizeText(T.voice.configChanged),
        );
      }
      const phase = await page.evaluate(
        () => document.querySelector(".voice-dictation")?.dataset.voicePhase,
      );
      if (phase === "recorded") {
        await page
          .locator(".voice-dictation")
          .getByRole("button", { name: T.voice.cancel, exact: true })
          .click();
      }
      await page.waitForFunction(
        () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
      );
    }
    // Unknown API detail is neither shown nor written to element attributes.
    await ensureRecorded();
    const unknownDetail = "synthetic-unknown-provider-detail-9f3a";
    h.nextPostError = { status: 502, detail: unknownDetail };
    const [unknownResponse] = await Promise.all([
      page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/notes/a/transcribe" &&
          res.request().method() === "POST",
      ),
      root.getByRole("button", { name: T.voice.send, exact: true }).click(),
    ]);
    assert.equal(unknownResponse.status(), 502);
    const unknownAlert = root.locator(".voice-error[role='alert']");
    await page.waitForFunction(
      () =>
        document
          .querySelector(".voice-dictation .voice-error[role='alert']")
          ?.getAttribute("data-voice-error-code") === "voice_failed",
    );
    assert.equal(await unknownAlert.getAttribute("data-voice-error-code"), "voice_failed");
    assert.equal(normalizeText(await unknownAlert.innerText()), normalizeText(T.voice.failed));
    assert.equal(
      (await unknownAlert.evaluate((el) => el.outerHTML)).includes(unknownDetail),
      false,
    );
    await root.getByRole("button", { name: T.voice.cancel, exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    // Upload validation errors.
    const expectAlert = async (expected) => {
      await page.waitForFunction(
        (text) =>
          (document.querySelector(".voice-dictation .voice-error[role='alert']")?.textContent || "")
            .replace(/\s+/g, " ")
            .trim() === text,
        normalizeText(expected),
      );
      assert.equal(
        normalizeText(
          await page.locator(".voice-dictation .voice-error[role='alert']").innerText(),
        ),
        normalizeText(expected),
      );
    };
    await upload("bad.txt", "text/plain", Buffer.from("not audio"));
    await expectAlert(T.voice.formatInvalid);
    await upload("empty.webm", "audio/webm", Buffer.alloc(0));
    await expectAlert(T.voice.audioInvalid);
    await upload("huge.webm", "audio/webm", Buffer.alloc(4 * 1024 * 1024 + 1));
    await expectAlert(T.voice.tooLarge);
    // Successful upload send and explicit cancel without append.
    h.transcript = "Uploaded transcript check";
    await upload("ok.webm", "audio/webm", validAudio);
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
    );
    const [uploadSend] = await Promise.all([
      page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/notes/a/transcribe" &&
          res.request().method() === "POST",
      ),
      page
        .locator(".voice-dictation")
        .getByRole("button", {
          name: T.voice.send,
          exact: true,
        })
        .click(),
    ]);
    assert.equal(uploadSend.status(), 200);
    const uploadedPost = h.transcribePosts[h.transcribePosts.length - 1];
    assert.equal(uploadedPost.headers["content-type"], "audio/webm");
    assert.equal(uploadedPost.body.equals(validAudio), true);
    assert.equal(uploadedPost.headers["x-voice-duration-ms"], undefined);
    await page.locator(".voice-dictation [data-voice-transcript]").waitFor();
    await page
      .locator(".voice-dictation")
      .getByRole("button", { name: T.voice.cancel, exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    // Local 4 MiB recorder guard stops and reports before any POST.
    const postsBeforeCap = h.transcribePosts.length;
    await page.evaluate(() => {
      const probe = window.__voiceProbe;
      probe.mode = "stub";
      window.MediaRecorder = class {
        static isTypeSupported(mime) {
          return mime === "audio/webm";
        }
        constructor(stream, options) {
          this.stream = stream;
          this.mimeType = options.mimeType;
          this.state = "inactive";
          this.ondataavailable = null;
          this.onstop = null;
          this.onerror = null;
        }
        start() {
          this.state = "recording";
        }
        stop() {
          this.state = "inactive";
          const data = new Blob([new Uint8Array(4 * 1024 * 1024 + 16)], {
            type: "audio/webm",
          });
          this.ondataavailable?.({ data });
          this.onstop?.();
        }
      };
    });
    await page.locator(".voice-dictation .voice-record-btn").click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recording",
    );
    await page
      .locator(".voice-dictation")
      .getByRole("button", {
        name: T.voice.stop,
        exact: true,
      })
      .click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    const capAlert = page.locator(".voice-dictation .voice-error[role='alert']");
    await capAlert.waitFor();
    assert.equal(normalizeText(await capAlert.innerText()), normalizeText(T.voice.tooLarge));
    assert.equal(h.transcribePosts.length, postsBeforeCap);
    await page.evaluate(() => {
      window.MediaRecorder = window.__voiceProbe.originalMediaRecorder;
      window.__voiceProbe.mode = "real";
    });
    // The 120-second auto-stop timer calls recorder.stop without user input.
    const postsBeforeAutoStop = h.transcribePosts.length;
    await page.evaluate(() => {
      const probe = window.__voiceProbe;
      probe.mode = "stub";
      probe.autoStops = 0;
      probe.originalSetTimeout = window.setTimeout.bind(window);
      window.setTimeout = (fn, delay, ...args) => {
        if (delay === 120000) {
          return probe.originalSetTimeout(() => {
            probe.autoStops++;
            fn(...args);
          }, 120);
        }
        return probe.originalSetTimeout(fn, delay, ...args);
      };
      window.MediaRecorder = class {
        static isTypeSupported(mime) {
          return mime === "audio/webm";
        }
        constructor(stream, options) {
          this.stream = stream;
          this.mimeType = options.mimeType;
          this.state = "inactive";
          this.ondataavailable = null;
          this.onstop = null;
          this.onerror = null;
        }
        start() {
          this.state = "recording";
        }
        stop() {
          this.state = "inactive";
          const data = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4])], {
            type: "audio/webm",
          });
          this.ondataavailable?.({ data });
          this.onstop?.();
        }
      };
    });
    await page.locator(".voice-dictation .voice-record-btn").click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
    );
    assert.equal(await page.evaluate(() => window.__voiceProbe.autoStops), 1);
    assert.equal(h.transcribePosts.length, postsBeforeAutoStop);
    await page.evaluate(() => {
      window.MediaRecorder = window.__voiceProbe.originalMediaRecorder;
      window.setTimeout = window.__voiceProbe.originalSetTimeout;
      window.__voiceProbe.mode = "real";
    });
    await page
      .locator(".voice-dictation")
      .getByRole("button", { name: T.voice.cancel, exact: true })
      .click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    // Navigation while an upload POST is pending aborts the request and leaves the page clean.
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    await upload("nav.webm", "audio/webm", validAudio);
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
    );
    h.postGate = new Promise((resolve) => {
      h.releasePost = resolve;
    });
    const postsBeforeNav = h.transcribePosts.length;
    await page
      .locator(".voice-dictation")
      .getByRole("button", {
        name: T.voice.send,
        exact: true,
      })
      .click();
    for (let i = 0; i < 50 && h.transcribePosts.length === postsBeforeNav; i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(h.transcribePosts.length, postsBeforeNav + 1);
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "sending",
    );
    await openSidebarNote(page, width, "Synthetic page B");
    h.releasePost();
    h.postGate = null;
    await page.waitForTimeout(120);
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    assert.equal(
      await page.evaluate(
        () =>
          document.querySelector("#blocks")?.innerText.includes("Uploaded transcript check") ??
          false,
      ),
      false,
    );
    // Unsupported MediaRecorder stays visible while upload fallback remains usable.
    await page.evaluate(() => {
      window.MediaRecorder = undefined;
    });
    await openSidebarNote(page, width, "Synthetic page A");
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    assert.ok(
      normalizeText(await page.locator(".voice-dictation").innerText()).includes(
        normalizeText(T.voice.unsupported),
      ),
    );
    assert.equal(
      await page.evaluate(
        () => document.querySelector(".voice-dictation .voice-record-btn")?.disabled,
      ),
      true,
    );
    assert.equal(await page.locator(".voice-dictation input[type=file]").count(), 1);
    await page.evaluate(() => {
      window.MediaRecorder = window.__voiceProbe.originalMediaRecorder;
    });
    // Unconfigured and disabled preflight states are distinct.
    h.voice = { ...h.voice, enabled: true, api_key_readable: false };
    const preflightBeforeUnconfigured = h.transcribeGets.length;
    await openSidebarNote(page, width, "Synthetic page B");
    await waitForPreflightGet(h, "b", preflightBeforeUnconfigured);
    await waitBlockedMessage(page, T.voice.unconfigured);
    assert.ok(
      normalizeText(await page.locator(".voice-dictation").innerText()).includes(
        normalizeText(T.voice.unconfigured),
      ),
    );
    assert.equal(
      await page.evaluate(
        () => document.querySelector(".voice-dictation .voice-record-btn")?.disabled,
      ),
      true,
    );
    h.voice = { ...h.voice, enabled: false };
    const preflightBeforeDisabled = h.transcribeGets.length;
    await openSidebarNote(page, width, "Synthetic page A");
    await waitForPreflightGet(h, "a", preflightBeforeDisabled);
    await waitBlockedMessage(page, T.voice.disabled);
    assert.ok(
      normalizeText(await page.locator(".voice-dictation").innerText()).includes(
        normalizeText(T.voice.disabled),
      ),
    );
    h.voice = {
      ...h.voice,
      enabled: true,
      api_key_readable: true,
      language: "en",
    };
    // Preflight error mapping stays specific and disables recording.
    for (const [status, detail, expected] of [
      [403, "forbidden", T.voice.permissionDenied],
      [404, "not_found", T.voice.noteUnavailable],
      [409, "collaboration_required", T.voice.collaborationRequired],
      [502, "synthetic-preflight-detail-77ab", T.voice.failed],
    ]) {
      h.nextPreflightError = { status, detail };
      const targetNote = status === 403 || status === 409 ? "b" : "a";
      const targetTitle = targetNote === "b" ? "Synthetic page B" : "Synthetic page A";
      const preflightBeforeError = h.transcribeGets.length;
      await openSidebarNote(page, width, targetTitle);
      await waitForPreflightGet(h, targetNote, preflightBeforeError);
      const alert = page.locator(".voice-dictation .voice-error[role='alert']");
      await alert.waitFor();
      assert.equal(normalizeText(await alert.innerText()), normalizeText(expected), detail);
      if (status === 502) {
        assert.equal(await alert.getAttribute("data-voice-error-code"), "voice_failed");
        assert.equal((await alert.evaluate((el) => el.outerHTML)).includes(detail), false);
      }
      assert.equal(
        await page.evaluate(
          () => document.querySelector(".voice-dictation .voice-record-btn")?.disabled,
        ),
        true,
      );
    }
    await openSidebarNote(page, width, "Synthetic page B");
    await openSidebarNote(page, width, "Synthetic page A");
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    // Owner settings maps server validation and custody codes without raw errors.
    await openVoiceSettings(page, width, lang, T);
    const settings = page.locator(".voice-settings");
    for (const [status, code, expected] of [
      [400, "voice_configuration_invalid", T.voice.configInvalid],
      [400, "voice_base_url_invalid", T.voice.baseUrlInvalid],
      [400, "voice_model_invalid", T.voice.modelInvalid],
      [400, "voice_api_key_required", T.voice.keyRequiredError],
      [400, "voice_api_key_invalid", T.voice.keyInvalidError],
      [503, "llm_encryption_key_unavailable", T.voice.encryptionKeyUnavailable],
      [503, "llm_credential_unreadable", T.voice.credentialUnreadable],
    ]) {
      h.nextPutError = { status, detail: code };
      await Promise.all([waitPut(page, status), settings.locator('button[type="submit"]').click()]);
      const alert = settings.locator(".voice-error[role='alert']");
      await alert.waitFor();
      assert.equal(normalizeText(await alert.innerText()), normalizeText(expected), code);
    }
    await closeSettings(page);
    // Password input is wiped immediately on endpoint change, submit and unmount.
    await openVoiceSettings(page, width, lang, T);
    const wipeForm = page.locator(".voice-settings");
    const keyLoc = wipeForm.locator("#voice-api-key");
    await keyLoc.fill("synthetic-transient-key");
    const retainedInput = await page.evaluateHandle(() => document.querySelector("#voice-api-key"));
    const urlInput = wipeForm.getByRole("textbox", {
      name: T.voice.baseUrlLabel,
      exact: true,
    });
    const savedUrl = await urlInput.inputValue();
    await urlInput.fill("https://changed.invalid/v1");
    assert.equal(await retainedInput.evaluate((el) => el.value), "");
    assert.equal(
      await wipeForm.locator(".voice-key-badge").getAttribute("data-voice-key-state"),
      T.voice.keySaved,
    );
    await urlInput.fill(savedUrl);
    await keyLoc.fill("synthetic-held-put-key");
    h.putGate = new Promise((resolve) => {
      h.releasePut = resolve;
    });
    h.putStarted = false;
    await wipeForm.locator('button[type="submit"]').click();
    for (let i = 0; i < 150 && !h.putStarted; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(h.putStarted, true);
    assert.equal(await retainedInput.evaluate((el) => el.value), "");
    assert.equal(
      await wipeForm.locator(".voice-key-badge").getAttribute("data-voice-key-state"),
      T.voice.keySaved,
    );
    h.releasePut();
    h.putGate = null;
    await wipeForm.locator(".voice-success").waitFor();
    await closeSettings(page);
    await openVoiceSettings(page, width, lang, T);
    const keyLoc2 = page.locator(".voice-settings #voice-api-key");
    await keyLoc2.fill("synthetic-unsubmitted-key");
    const retainedUnmounted = await page.evaluateHandle(() =>
      document.querySelector("#voice-api-key"),
    );
    await page.keyboard.press("Escape");
    await page.locator(".settings-dlg").waitFor({ state: "hidden" });
    assert.equal(await retainedUnmounted.evaluate((el) => el.value), "");
    const waitForCapture = async () => {
      await page.waitForFunction(() => {
        const panel = document.querySelector(".voice-dictation");
        return (
          panel?.dataset.voicePhase === "idle" &&
          panel.dataset.voiceStatus === "ready" &&
          panel.querySelector(".voice-record-btn:enabled") &&
          panel.querySelector("input[type=file]:enabled") !== null
        );
      });
    };
    // Same-note reopen rebinds fresh sessions to the settled context epoch.
    await waitForCapture();
    const beforeSameReopen = h.transcribeGets.length;
    await triggerSidebarNote(page, width, "Synthetic page A");
    await waitForPreflightGet(h, "a", beforeSameReopen);
    await waitForCapture();
    assert.equal(await page.locator("#note-title").inputValue(), "Synthetic page A");
    h.transcript = "Same note reopened transcript";
    await upload("same-note.webm", "audio/webm", validAudio);
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
    );
    await sendRecorded(page, root, T, "a");
    assert.equal(await root.locator("[data-voice-transcript]").innerText(), h.transcript);
    await root.getByRole("button", { name: T.voice.append, exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    assert.equal(await root.locator(".voice-error[role='alert']").count(), 0);
    const savedSameNote = await saveCurrentNote(page, h, "a");
    assert.ok(savedSameNote.body.includes(h.transcript));
    // Failed note B navigation settles back on A: stale preview stays blocked, fresh session works.
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    h.transcript = "Stale before failed navigation";
    await upload("stale-before-fail.webm", "audio/webm", validAudio);
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
    );
    await sendRecorded(page, root, T, "a");
    assert.equal(await root.locator("[data-voice-transcript]").innerText(), h.transcript);
    const beforeFailedNav = h.transcribeGets.length;
    h.nextNoteGetError = { noteId: "b", status: 503, detail: "synthetic_note_failure" };
    await triggerSidebarNote(page, width, "Synthetic page B");
    await waitForPreflightGet(h, "a", beforeFailedNav);
    await page.waitForFunction(() => {
      const root = document.querySelector(".voice-dictation");
      return root?.dataset.voiceStatus === "ready" && root.dataset.voicePhase === "transcribed";
    });
    assert.equal(await page.locator("#note-title").inputValue(), "Synthetic page A");
    assert.equal(await root.locator("[data-voice-transcript]").innerText(), h.transcript);
    await root.getByRole("button", { name: T.voice.append, exact: true }).click();
    const staleAppendAlert = root.locator(".voice-error[role='alert']");
    await staleAppendAlert.waitFor();
    assert.equal(
      normalizeText(await staleAppendAlert.innerText()),
      normalizeText(T.voice.appendBlocked),
    );
    assert.equal(await root.locator("[data-voice-transcript]").innerText(), h.transcript);
    await root.getByRole("button", { name: T.voice.cancel, exact: true }).click();
    await waitForCapture();
    h.transcript = "Fresh after failed navigation";
    await upload("fresh-after-fail.webm", "audio/webm", validAudio);
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
    );
    await sendRecorded(page, root, T, "a");
    assert.equal(await root.locator("[data-voice-transcript]").innerText(), h.transcript);
    await root.getByRole("button", { name: T.voice.append, exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "idle",
    );
    assert.equal(await root.locator(".voice-error[role='alert']").count(), 0);
    const savedAfterFailedNav = await saveCurrentNote(page, h, "a");
    assert.ok(savedAfterFailedNav.body.includes(h.transcript));
    assert.equal(savedAfterFailedNav.body.includes("Stale before failed navigation"), false);
    // Hold exactly one request until the UI assertions finish.
    const holdGet = async (url, navigate) => {
      const gate = Promise.withResolvers();
      await page.route(
        url,
        async (route) => {
          const failure = await gate.promise;
          if (failure) await route.fulfill({ status: 503, json: { detail: failure } });
          else await route.fallback();
        },
        { times: 1 },
      );
      const [request] = await Promise.all([page.waitForRequest(url), navigate()]);
      assert.equal(request.method(), "GET");
      return async (failure) => {
        gate.resolve(failure);
        assert.equal((await request.response())?.status(), failure ? 503 : 200);
      };
    };
    // Cancel dismisses the stale preview while A's availability recheck is still in flight.
    for (const target of ["Synthetic page A", "Synthetic page B"]) {
      await waitForCapture();
      await ensureRecorded();
      await sendRecorded(page, root, T, "a");
      if (target === "Synthetic page B") {
        h.nextNoteGetError = { noteId: "b", status: 503, detail: "synthetic_note_failure" };
      }
      const release = await holdGet("**/api/notes/a/transcribe", () =>
        triggerSidebarNote(page, width, target),
      );
      assert.equal(await root.getAttribute("data-voice-status"), "loading");
      await root.getByRole("button", { name: T.voice.cancel, exact: true }).click();
      assert.equal(await root.getAttribute("data-voice-phase"), "idle");
      await release();
      await waitForCapture();
      assert.equal(await page.locator("#note-title").inputValue(), "Synthetic page A");
    }
    // Database navigation owns the guard even when it supersedes a held note request.
    for (const supersedeNote of [false, true]) {
      await ensureRecorded();
      const posts = h.transcribePosts.length;
      const failNote = supersedeNote
        ? await holdGet("**/api/notes/b", () => triggerSidebarNote(page, width, "Synthetic page B"))
        : null;
      const failDatabase = await holdGet("**/api/databases/db?*", async () => {
        if (width === 390) await page.locator("[data-sidebar-toggle=true]:visible").first().click();
        await page
          .locator(".pinned-page:visible")
          .filter({ hasText: "Synthetic database" })
          .click();
        if (width === 390) {
          await page.keyboard.press("Escape");
          await page.locator(".drawer").waitFor({ state: "hidden" });
        }
      });
      if (failNote) await failNote("synthetic_note_failure");
      await root.locator(".voice-record-btn:disabled").waitFor();
      assert.equal(await page.locator("#note-title").inputValue(), "Synthetic page A");
      assert.equal(await fileInput.isDisabled(), true);
      await upload("pending-database.webm", "audio/webm", validAudio);
      assert.equal(await root.getAttribute("data-voice-phase"), "idle");
      assert.equal(await root.getByRole("button", { name: T.voice.send, exact: true }).count(), 0);
      const beforeRecovery = h.transcribeGets.length;
      await failDatabase("synthetic_database_failure");
      await waitForPreflightGet(h, "a", beforeRecovery);
      await waitForCapture();
      assert.equal(await page.locator("#note-title").inputValue(), "Synthetic page A");
      assert.equal(h.transcribePosts.length, posts);
    }
    // Held B navigation blocks new capture/upload and invalidates pending Send audio.
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    await upload("pending-capture.webm", "audio/webm", validAudio);
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voicePhase === "recorded",
    );
    h.noteGate = { noteId: "b", started: false, promise: null };
    h.noteGate.promise = new Promise((resolve) => {
      h.releaseNoteGate = resolve;
    });
    await triggerSidebarNote(page, width, "Synthetic page B");
    for (let i = 0; i < 150 && !h.noteGate?.started; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(h.noteGate.started, true);
    await page.waitForFunction(() => {
      const root = document.querySelector(".voice-dictation");
      const upload = root?.querySelector("input[type=file]");
      const record = root?.querySelector(".voice-record-btn");
      return (
        root?.dataset.voiceStatus === "ready" &&
        root.dataset.voicePhase === "idle" &&
        upload instanceof HTMLInputElement &&
        upload.disabled === true &&
        record instanceof HTMLButtonElement &&
        record.disabled === true
      );
    });
    assert.equal(await page.locator(".voice-dictation input[type=file]").isDisabled(), true);
    assert.equal(await root.locator(".voice-record-btn").isDisabled(), true);
    assert.equal(await root.getByRole("button", { name: T.voice.send, exact: true }).count(), 0);
    h.releaseNoteGate();
    h.noteGate = null;
    await page.waitForFunction(
      () => document.querySelector("#note-title")?.value === "Synthetic page B",
    );
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "ready",
    );
    // Collaborator, read-only, and shared pages disable dictation.
    await openSidebarNote(page, width, "Collaborative page C");
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceStatus === "error",
    );
    assert.ok(
      normalizeText(
        await page.locator(".voice-dictation .voice-error[role='alert']").innerText(),
      ).includes(normalizeText(T.voice.collaborationRequired)),
    );
    assert.equal(
      await page.evaluate(
        () => document.querySelector(".voice-dictation .voice-record-btn")?.disabled,
      ),
      true,
    );
    await openSidebarNote(page, width, "Read only page N");
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceDisabled === "true",
    );
    assert.ok(
      normalizeText(await page.locator(".voice-dictation").innerText()).includes(
        normalizeText(T.voice.readOnlyBlocked),
      ),
    );
    // New unsaved page is disabled with save-first guidance.
    if (
      width === 390 &&
      !(await page
        .locator(".drawer")
        .isVisible()
        .catch(() => false))
    ) {
      await page.locator("[data-sidebar-toggle=true]:visible").first().click();
    }
    if (width === 390) {
      await page.locator(".drawer").waitFor();
      await page.locator(`.drawer button[aria-label="${T.sidebar.newPage}"]`).click();
    } else {
      await page.locator(`#side button[aria-label="${T.sidebar.newPage}"]`).click();
    }
    await page.waitForFunction(
      (expected) =>
        document.querySelector(".voice-dictation")?.dataset.voiceDisabled === "true" &&
        document.querySelector(".voice-dictation")?.innerText.includes(expected),
      T.voice.saveFirst,
    );
    assert.ok(
      normalizeText(await page.locator(".voice-dictation").innerText()).includes(
        normalizeText(T.voice.saveFirst),
      ),
    );
    await page.goto(`https://example.invalid/?workspace=${h.wid}&note=s`);
    await page.locator("#note-title").waitFor();
    await page.waitForFunction(
      () => document.querySelector(".voice-dictation")?.dataset.voiceDisabled === "true",
    );
    assert.ok(
      normalizeText(await page.locator(".voice-dictation").innerText()).includes(
        normalizeText(T.voice.sharedBlocked),
      ),
    );
    await assertNoOverflow(page, `${lang} edge disabled states`);
    await assertNoAudioStorage(page, [SECRET, "Uploaded transcript check", "Synthetic transcript"]);
    assert.deepEqual(errors, []);
    console.log("PASS edge", width, height, theme, lang);
  } catch (error) {
    console.error("FAIL edge", width, height, theme, lang, errors.slice(0, 2), error.stack);
    throw error;
  } finally {
    await page.close();
  }
}

async function runNonOwnerSuite(browser, { width, height, theme, lang }) {
  const T = LOCALES[lang];
  const h = createHarness({ role: "editor", ready: true });
  const { page, errors } = await openPage(browser, {
    width,
    height,
    theme,
    lang,
    harness: h,
  });
  try {
    await openNoteUrl(page, h, "a");
    assert.equal(await page.locator(".voice-dictation").count(), 1);
    await openSettings(page, width, lang);
    assert.equal(
      await page
        .locator('.settings-tabs [role="tab"]')
        .filter({ hasText: T.settings.tabVoice })
        .count(),
      0,
    );
    const search = page.locator(".settings-search-input");
    await search.fill(lang === "ko" ? "받아쓰기" : "voice");
    await page.waitForTimeout(100);
    assert.equal(await page.locator('.settings-search-item[id$="voice.config"]').count(), 0);
    assert.equal(await page.locator(".voice-settings").count(), 0);
    await search.fill("");
    await page.keyboard.press("Escape");
    await page.locator(".settings-dlg").waitFor({ state: "hidden" });
    await page.goto(`https://example.invalid/?workspace=${h.wid}&note=a`);
    await page.locator("#note-title").waitFor();
    assert.equal(await page.locator(".voice-dictation").count(), 1);
    assert.deepEqual(errors, []);
    console.log("PASS non-owner", width, height, theme, lang);
  } catch (error) {
    console.error("FAIL non-owner", width, height, theme, lang, errors.slice(0, 2), error.stack);
    throw error;
  } finally {
    await page.close();
  }
}

const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
});
try {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    for (const theme of ["light", "dark"]) {
      for (const lang of ["en", "ko"]) {
        await runMainCombo(browser, { width, height, theme, lang });
      }
    }
  }
  for (const [width, height, theme, lang] of [
    [1440, 900, "light", "en"],
    [390, 844, "dark", "ko"],
  ]) {
    await runEdgeSuite(browser, { width, height, theme, lang });
    await runNonOwnerSuite(browser, { width, height, theme, lang });
  }
} finally {
  await browser.close();
}
