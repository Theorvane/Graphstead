import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { en } from "../frontend/presentation/i18n/locales/en.ts";
import { ko } from "../frontend/presentation/i18n/locales/ko.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const { chromium } = createRequire(import.meta.url)("playwright-core");
const dist = process.argv[2] || "frontend/dist";
const LOCALES = { en, ko };

const meetingSource = readFileSync(
  new URL("../frontend/presentation/meeting-recording.tsx", import.meta.url),
  "utf8",
);
assert.equal(
  meetingSource.includes("dangerouslySetInnerHTML"),
  false,
  "meeting UI must render untrusted text through React",
);
const cssSource = readFileSync(
  new URL("../app/static/workspace-shell.css", import.meta.url),
  "utf8",
);
const meetingCss = cssSource.slice(cssSource.indexOf("/* Unified voice and meeting audio */"));
assert.ok(meetingCss.length > 0, "meeting CSS section exists");
assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(meetingCss), false, "meeting CSS uses design tokens");
assert.equal(
  en.meeting.consentStep1,
  "Everyone must agree to recording and speaker labeling. Audio uploads to this workspace as you record. Confirm everyone agreed.",
);
assert.ok(
  ko.meeting.consentStep1.length > 0 && ko.meeting.consentStep1 !== en.meeting.consentStep1,
);

const WID = "00000000-0000-4000-8000-0000000000a1";
const WID2 = "00000000-0000-4000-8000-0000000000a2";
const NOTE_A = "a";
const NOTE_B = "b";
const SECRET_VOICE = "synthetic-voice-secret-key";
const SECRET_MEETING = "synthetic-meeting-secret-key";
const SECRET_MEETING_2 = "synthetic-meeting-secret-key-two";

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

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

function meetingSettingsDefault(ready = false, wid = WID) {
  return {
    enabled: ready,
    provider: "deepgram_nova3_ko",
    language: "ko",
    config_version: ready ? 4 : 1,
    api_key_present: ready,
    api_key_version: ready ? 2 : null,
    api_key_readable: ready,
    needs_rotation: false,
  };
}

function makeGate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release, arrived: false };
}

function createHarness(options = {}) {
  const ready = options.meetingReady !== false;
  const setting = meetingSettingsDefault(ready);
  const initialBodyA =
    "\ufeff# Synthetic page A\r\n\r\nFirst paragraph ✅\r\n\r\nSecond paragraph\r\n";
  const initialBodyB = "\ufeff# Synthetic page B\r\n\r\nAnother body\r\n";
  const h = {
    options,
    wid: WID,
    wid2: WID2,
    role: options.role || "owner",
    notes: new Map([
      [
        NOTE_A,
        {
          id: NOTE_A,
          workspace_id: WID,
          title: "Synthetic page A",
          body: initialBodyA,
          rev: 2,
          indexed: 2,
          updated: "2026-01-01T00:00:00Z",
          parent_id: null,
        },
      ],
      [
        NOTE_B,
        {
          id: NOTE_B,
          workspace_id: WID,
          title: "Synthetic page B",
          body: initialBodyB,
          rev: 1,
          indexed: 1,
          updated: "2026-01-01T00:00:00Z",
          parent_id: null,
        },
      ],
    ]),
    noteWrite: new Map([
      [NOTE_A, true],
      [NOTE_B, true],
    ]),
    collaborative: new Set(options.collaborative ? [NOTE_A] : []),
    noteShares: options.noteShares || [],
    noteLinks: options.noteLinks || [],
    workspaceLinks: options.workspaceLinks || [],
    sharesInvalid: false,
    voiceSettings: new Map([
      [
        WID,
        options.voiceReady
          ? {
              ...voiceDefaults(),
              enabled: true,
              base_url: "https://api.invalid/v1",
              model: "whisper-1",
              language: "en",
              api_key_present: true,
              api_key_version: 1,
              api_key_readable: true,
            }
          : voiceDefaults(),
      ],
      [WID2, voiceDefaults()],
    ]),
    meetingSettings: new Map([
      [WID, { ...setting }],
      [WID2, meetingSettingsDefault(false, WID2)],
    ]),
    settingsMeetingsGetGate: null,
    settingsMeetingsPutGate: null,
    settingsMeetingsGetError: null,
    settingsMeetingsPutError: null,
    settingsMeetingsPutStarted: false,
    preflightMode: options.preflightMode || "normal",
    preflightOverrides: options.preflightOverrides || {},
    preflightGate: null,
    preflightCount: 0,
    createGate: null,
    createError: null,
    createTruncated: false,
    partFailures: options.partFailures ? [...options.partFailures] : [],
    partGate: null,
    partTruncatedOrdinal: null,
    finalizeError: null,
    transcribeError: null,
    transcribeTruncated: false,
    pollStates: options.pollStates ? [...options.pollStates] : ["ready"],
    transcriptSegments: options.transcriptSegments || [
      { speaker_id: "0", start_ms: 5000, end_ms: 8000, text: "회의 시작하겠습니다." },
      { speaker_id: "1", start_ms: 314000, end_ms: 317000, text: "Next agenda item." },
    ],
    speakerLabels: options.speakerLabels || { 0: "Speaker 1", 1: "Speaker 2" },
    failureCode: options.failureCode || "provider_rejected",
    cancelCode: options.cancelCode || "configuration_changed",
    externalLabelBump: false,
    labelError: null,
    noteGate: null,
    nextNoteGetError: null,
    nextNotesGetError: null,
    nextMeetingStatusGetError: null,
    mcpDelegation: Boolean(options.mcpDelegation),
    adoptionAudienceSalt: "",
    adoptionPreviewGate: null,
    adoptionCommitGate: null,
    adoptionPreviewError: null,
    adoptionCommitError: null,
    adoptionPreviewTruncated: false,
    adoptionCommitTruncated: false,
    adoptionPreviewOverride: options.adoptionPreviewOverride || null,
    recordings: new Map(),
    nextMeetingId: 1,
    nextNoteId: 100,
    requests: {
      settingsMeetingsGet: [],
      settingsMeetingsPut: [],
      settingsVoicePut: [],
      voicePreflightGet: [],
      meetingPreflightGet: [],
      createMeeting: [],
      partPut: [],
      meetingStatusGet: [],
      finalize: [],
      transcribe: [],
      labels: [],
      adoptionPreview: [],
      adoptionCommit: [],
      deleteAudio: [],
      deleteMeeting: [],
      noteGet: [],
      notePut: [],
      notePost: [],
      permissionsGet: [],
      sharesGet: [],
      shareLinksGet: [],
      workspaceShareLinksGet: [],
      versionsGet: [],
    },
    polls: null,
  };
  return h;
}

function recordingPublic(rec) {
  return {
    id: rec.id,
    workspace_id: rec.workspace_id,
    note_id: rec.note_id,
    state: rec.state,
    format: rec.format,
    diarize: rec.diarize,
    total_bytes: rec.total_bytes,
    duration_ms: rec.duration_ms,
    revision: rec.revision,
    config_version: rec.config_version,
    consent_version: rec.consent_version,
    manifest_sha256: rec.manifest_sha256,
    expires_at: rec.expires_at,
    draft_expires_at: rec.draft_expires_at,
    error_code: rec.error_code,
    audio_present: rec.audio_present,
  };
}

function rangesOf(ordinals) {
  const ranges = [];
  for (const ordinal of [...ordinals].sort((a, b) => a - b)) {
    if (ranges.length && ordinal === ranges[ranges.length - 1][1] + 1) {
      ranges[ranges.length - 1][1] = ordinal;
    } else {
      ranges.push([ordinal, ordinal]);
    }
  }
  return ranges;
}

function meetingStatus(rec) {
  const ordinals = [...rec.acked.keys()].sort((a, b) => a - b);
  return {
    ...recordingPublic(rec),
    acknowledged_parts: ordinals,
    acknowledged_ranges: rangesOf(ordinals),
    transcript:
      rec.state === "ready" && rec.transcript
        ? {
            segments: rec.transcript.segments,
            speaker_labels: rec.transcript.speaker_labels,
            draft_expires_at: rec.transcript.draft_expires_at,
          }
        : null,
  };
}

function adoptionMarkdown(rec, lineEnding) {
  const labels = rec.transcript?.speaker_labels || {};
  const segments = rec.transcript?.segments || [];
  return segments
    .map((segment) => {
      const total = Math.max(0, Math.floor(segment.start_ms / 1000));
      const hours = String(Math.floor(total / 3600)).padStart(2, "0");
      const minutes = String(Math.floor(total / 60) % 60).padStart(2, "0");
      const seconds = String(total % 60).padStart(2, "0");
      const label =
        labels[segment.speaker_id] || `Speaker ${Number(segment.speaker_id) + 1}`;
      return `\\[${hours}:${minutes}:${seconds}\\] **${label}** ${segment.text}`;
    })
    .join(lineEnding);
}

function adoptionPlan(h, rec, body, wid) {
  const failure = (status, detail) => ({ error: { status, detail } });
  if (!rec || rec.workspace_id !== wid) {
    return failure(404, "Meeting not found or outside permitted scope");
  }
  if (!h.noteWrite.get(rec.note_id)) return failure(403, "adoption_access_denied");
  if (rec.state !== "ready") return failure(409, "meeting_not_ready");
  if (h.collaborative.has(rec.note_id)) return failure(409, "collaboration_required");
  let target = null;
  if (body.mode === "append") {
    target = h.notes.get(body.target_note_id);
    if (!target || !h.noteWrite.get(body.target_note_id)) {
      return failure(403, "adoption_access_denied");
    }
    if (h.collaborative.has(body.target_note_id)) return failure(409, "collaborative_target");
  }
  if (body.expected_recording_revision !== rec.revision) {
    return failure(409, "meeting_revision_conflict");
  }
  if (body.mode === "append" && body.expected_note_revision !== target.rev) {
    return failure(409, "meeting_revision_conflict");
  }
  const noteLinks = h.noteLinks || [];
  const workspaceLinks = h.workspaceLinks || [];
  const shares = h.noteShares || [];
  const hasShareLinks = noteLinks.length > 0 || workspaceLinks.length > 0;
  const publicRead = [...noteLinks, ...workspaceLinks].some(
    (link) => link.access_mode === "public_read",
  );
  const hasDirectShares = shares.length > 0;
  const broad =
    Boolean(h.mcpDelegation) || hasShareLinks || publicRead || hasDirectShares;
  if (broad) return failure(409, "audience_too_broad");
  const lineEnding =
    body.mode === "append" && target.body.includes("\r\n") ? "\r\n" : "\n";
  const markdown = adoptionMarkdown(rec, lineEnding);
  const title = body.mode === "append" ? target.title : body.title.trim();
  const targetReaders = 2 + shares.length;
  const rendered_sha256 = sha256(markdown);
  const audienceSnapshot = {
    schema: "meeting-adoption-audience-v1",
    workspace_id: wid,
    mode: body.mode,
    target_note_id: body.mode === "append" ? body.target_note_id : null,
    restricted: true,
    readers: targetReaders,
    public_read: publicRead,
    has_share_links: hasShareLinks,
    has_direct_shares: hasDirectShares,
    has_grants: true,
    collaborative: false,
    salt: h.adoptionAudienceSalt,
  };
  const audience_digest = sha256(JSON.stringify(audienceSnapshot));
  const proposal_digest = sha256(
    JSON.stringify({
      schema: "meeting-adoption-v1",
      workspace_id: wid,
      recording_id: rec.id,
      recording_revision: rec.revision,
      mode: body.mode,
      target_note_id: body.mode === "append" ? body.target_note_id : null,
      expected_note_revision:
        body.mode === "append" ? body.expected_note_revision : null,
      title,
      rendered_sha256,
      audience_digest,
      salt: h.adoptionAudienceSalt,
    }),
  );
  const payload = {
    mode: body.mode,
    workspace_id: wid,
    recording_id: rec.id,
    recording_revision: rec.revision,
    target_note_id: body.mode === "append" ? body.target_note_id : null,
    expected_note_revision:
      body.mode === "append" ? body.expected_note_revision : null,
    title,
    markdown,
    rendered_sha256,
    audience_digest,
    proposal_digest,
    target_readers: targetReaders,
    public_read: publicRead,
    restricted: true,
    has_share_links: hasShareLinks,
    has_direct_shares: hasDirectShares,
    has_grants: true,
    collaborative: false,
    ...(h.adoptionPreviewOverride || {}),
  };
  return { payload, target };
}

function currentWorkspace(req, h) {
  const header = req.headers()["x-workspace-id"];
  return typeof header === "string" && header ? header : h.wid;
}

function noteSummary(note) {
  return {
    id: note.id,
    workspace_id: note.workspace_id,
    title: note.title,
    rev: note.rev,
    indexed: note.indexed,
    updated: note.updated,
    parent_id: note.parent_id ?? null,
    restricted: false,
    icon: "",
    cover: "",
    notebook: "Pages",
  };
}

function futureIso(hours) {
  return new Date(Date.now() + hours * 3600 * 1000).toISOString();
}

function preflightPayload(h, wid) {
  const setting = h.meetingSettings.get(wid) || meetingSettingsDefault(false, wid);
  const enabled = Boolean(setting.enabled);
  const ready = Boolean(
    setting.enabled &&
      setting.api_key_present &&
      setting.api_key_readable &&
      setting.config_version,
  );
  return {
    enabled,
    ready,
    config_version: setting.config_version ?? null,
    provider: "deepgram_nova3_ko",
    language: "ko",
    recipient: "api.deepgram.com",
    supports_diarization: true,
    diarization_default: true,
    formats: ["mp4", "ogg", "wav", "webm"],
    max_duration_ms: 120 * 60 * 1000,
    max_bytes: 40 * 1024 * 1024,
    max_part_bytes: 1024 * 1024,
    max_parts: 8192,
    limits: {
      max_bytes: 40 * 1024 * 1024,
      max_duration_ms: 120 * 60 * 1000,
      part_max_bytes: 1024 * 1024,
      max_parts: 8192,
    },
    retention: "delete_on_commit",
    audio_expiry_hours: 24,
    draft_expiry_days: 7,
    consent_version: 1,
    note_id: NOTE_A,
    ...h.preflightOverrides,
  };
}

async function attachRoutes(page, h) {
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    const api = path.startsWith("/api") ? path.slice(4) : path;
    const method = req.method();
    if (path === "/" && h.csp) {
      return route.fulfill({
        contentType: "text/html",
        headers: { "Content-Security-Policy": h.csp },
        body: readFileSync("app/static/index.html", "utf8").replace(
          "__STYLE_NONCE__",
          "c3ludGhldGlj",
        ),
      });
    }
    if (path === "/") return route.fulfill({ path: "app/static/index.html" });
    if (path.startsWith("/static/")) {
      const file = join(dist, basename(path));
      return route.fulfill({
        existsSync: existsSync(file),
        path: existsSync(file) ? file : join("app", path),
      });
    }
    if (path.startsWith("/src/") || path.startsWith("/assets/")) {
      return route.fulfill({ path: "app/static/index.html" });
    }
    const headers = req.headers();
    const wid = currentWorkspace(req, h);
    const json = (status, payload) =>
      route.fulfill({
        status,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify(payload),
      });

    if (api === "/logout" && method === "POST") {
      return json(200, { ok: true });
    }
    if (api === "/session") {
      return json(200, {
        csrf: "synthetic-csrf",
        workspace_id: h.wid,
        role: h.role,
        user: {
          id: h.role === "owner" ? "owner" : "editor",
          username: h.role === "owner" ? "owner@example.invalid" : "editor@example.invalid",
          display_name: h.role === "owner" ? "Owner" : "Editor",
          is_admin: h.role === "owner",
        },
      });
    }
    if (api === "/workspaces") {
      return json(200, [
        { id: h.wid, name: "Alpha workspace", role: h.role },
        { id: h.wid2, name: "Beta workspace", role: "owner" },
      ]);
    }
    if (api === "/shared-notes") return json(200, []);
    if (api === "/plugins/installed") return json(200, []);
    if (api === "/setup/status") return json(200, { enabled: false, signup_enabled: false });
    if (api === "/organization/settings") return json(200, { enabled: false, rev: 1 });
    if (api === "/jev/settings")
      return json(200, { enabled: false, configured: false, sources: [] });
    if (api === "/workspace/me/navigation") {
      return json(200, {
        rev: 0,
        updated_at: null,
        pinned_note_ids: [],
        recent_note_ids: [],
        recent_enabled: true,
        section_order: ["favorites", "recent", "shared", "databases", "pages"],
        section_hidden: [],
        section_collapsed: [],
        landing_note_id: null,
      });
    }
    if (api === "/agent/settings") {
      return json(200, {
        enabled: false,
        provider_id: null,
        config_id: null,
        base_url: "",
        model: "",
        has_api_key: false,
        reasoning_effort: null,
        providers: [],
      });
    }
    if (api === "/agent/models") return json(200, { config_id: null, groups: [] });
    if (api === "/agent/desktop-status") {
      return json(200, { running: true, connected: false, pending: false });
    }
    if (api === "/settings/awareness" && method === "GET") {
      return json(200, { opt_out: false, deployment_enabled: false, scope: "editors_only" });
    }
    if (api === "/databases") return json(200, []);
    if (api === "/collections" && method === "GET") {
      return json(200, { collections: [], has_more: false, next_offset: null });
    }
    if (api === "/status") {
      return json(200, {
        total: 2,
        indexed: 2,
        jobs: [],
        embedding: "Local MiniLM",
        revision: "test-rev",
      });
    }
    if (api === "/graph") {
      const list = [...h.notes.values()].filter((n) => n.workspace_id === wid);
      return json(200, { nodes: list.map((n) => ({ id: n.id, title: n.title })), edges: [] });
    }
    if (api.startsWith("/backlinks/")) return json(200, []);
    if (api === "/preview-blocks" && method === "POST") {
      const body = req.postDataJSON();
      return json(200, { html: (body.blocks || []).map(() => "<p>preview</p>") });
    }

    if (api === "/settings/voice" && method === "GET") {
      if (h.role !== "owner") return json(403, { detail: "forbidden" });
      return json(200, h.voiceSettings.get(wid) || voiceDefaults());
    }
    if (api === "/settings/voice" && method === "PUT") {
      if (h.role !== "owner") return json(403, { detail: "forbidden" });
      const body = req.postDataJSON();
      h.requests.settingsVoicePut.push({ wid, body });
      const current = h.voiceSettings.get(wid) || voiceDefaults();
      let next = { ...current };
      if (body.clear_api_key) {
        next = voiceDefaults();
      } else {
        next = {
          ...current,
          enabled: Boolean(body.enabled),
          base_url: body.base_url || current.base_url,
          model: body.model || current.model,
          language: body.language || current.language,
          api_key_present: Boolean(body.api_key) || current.api_key_present,
          api_key_version: body.api_key
            ? (current.api_key_version || 0) + 1
            : current.api_key_version,
          api_key_readable: true,
        };
      }
      h.voiceSettings.set(wid, next);
      return json(200, next);
    }

    if (api === "/settings/meetings" && method === "GET") {
      h.requests.settingsMeetingsGet.push({ wid });
      if (h.role !== "owner") return json(403, { detail: "forbidden" });
      if (h.settingsMeetingsGetGate) {
        const gate = h.settingsMeetingsGetGate;
        h.settingsMeetingsGetGate = null;
        gate.arrived = true;
        await gate.promise;
      }
      if (h.settingsMeetingsGetError) {
        const failure = h.settingsMeetingsGetError;
        h.settingsMeetingsGetError = null;
        return json(failure.status, { detail: failure.detail });
      }
      return json(200, h.meetingSettings.get(wid) || meetingSettingsDefault(false, wid));
    }
    if (api === "/settings/meetings" && method === "PUT") {
      if (h.role !== "owner") return json(403, { detail: "forbidden" });
      const body = req.postDataJSON();
      h.requests.settingsMeetingsPut.push({ wid, body });
      h.settingsMeetingsPutStarted = true;
      if (h.settingsMeetingsPutGate) {
        const gate = h.settingsMeetingsPutGate;
        h.settingsMeetingsPutGate = null;
        gate.arrived = true;
        await gate.promise;
      }
      if (h.settingsMeetingsPutError) {
        const failure = h.settingsMeetingsPutError;
        h.settingsMeetingsPutError = null;
        return json(failure.status, { detail: failure.detail });
      }
      const allowed = new Set(["enabled", "api_key", "clear_api_key"]);
      if (
        !body ||
        typeof body !== "object" ||
        !("enabled" in body) ||
        Object.keys(body).some((key) => !allowed.has(key)) ||
        typeof body.enabled !== "boolean"
      ) {
        return json(400, { detail: "meeting_configuration_invalid" });
      }
      const clear = body.clear_api_key === true;
      if (clear && body.api_key !== undefined) {
        return json(400, { detail: "meeting_configuration_invalid" });
      }
      if (body.api_key !== undefined) {
        if (
          typeof body.api_key !== "string" ||
          !body.api_key.length ||
          body.api_key.length > 512 ||
          !/^[!-~]{1,512}$/.test(body.api_key)
        ) {
          return json(400, { detail: "meeting_api_key_invalid" });
        }
      }
      const current = h.meetingSettings.get(wid) || meetingSettingsDefault(false, wid);
      if (clear) {
        if (body.enabled) return json(400, { detail: "meeting_api_key_required" });
        const next = {
          ...current,
          enabled: false,
          config_version: (current.config_version || 0) + 1,
          api_key_present: false,
          api_key_version: null,
          api_key_readable: false,
          needs_rotation: false,
        };
        h.meetingSettings.set(wid, next);
        return json(200, next);
      }
      if (body.api_key !== undefined) {
        const next = {
          ...current,
          enabled: body.enabled,
          config_version: (current.config_version || 0) + 1,
          api_key_present: true,
          api_key_version: (current.api_key_version || 0) + 1,
          api_key_readable: true,
          needs_rotation: false,
        };
        h.meetingSettings.set(wid, next);
        return json(200, next);
      }
      if (body.enabled && (!current.api_key_present || !current.api_key_readable)) {
        return json(400, {
          detail: current.api_key_present
            ? "llm_credential_unreadable"
            : "meeting_api_key_required",
        });
      }
      const next = {
        ...current,
        enabled: body.enabled,
        config_version: (current.config_version || 0) + 1,
      };
      h.meetingSettings.set(wid, next);
      return json(200, next);
    }

    const voicePrefight = api.match(/^\/notes\/([^/]+)\/transcribe$/);
    if (voicePrefight && method === "GET") {
      const noteId = decodeURIComponent(voicePrefight[1]);
      h.requests.voicePreflightGet.push({ noteId, wid });
      const setting = h.voiceSettings.get(wid) || voiceDefaults();
      const ready = Boolean(
        setting.enabled &&
          setting.base_url &&
          setting.model &&
          setting.api_key_present &&
          setting.api_key_readable,
      );
      return json(200, {
        enabled: Boolean(setting.enabled),
        ready,
        config_version: setting.api_key_version ? `v-${setting.api_key_version}` : null,
      });
    }

    const meetingPreflight = api.match(/^\/notes\/([^/]+)\/meetings\/preflight$/);
    if (meetingPreflight && method === "GET") {
      const noteId = decodeURIComponent(meetingPreflight[1]);
      h.requests.meetingPreflightGet.push({ noteId, wid });
      h.preflightCount += 1;
      if (h.preflightGate) {
        const gate = h.preflightGate;
        h.preflightGate = null;
        gate.arrived = true;
        await gate.promise;
      }
      if (h.preflightMode === "404") return json(404, { detail: "meetings_disabled" });
      if (h.preflightMode === "error") return json(503, { detail: "meeting_storage_failed" });
      if (h.preflightMode === "collaborative" || h.collaborative.has(noteId)) {
        return json(409, { detail: "collaboration_required" });
      }
      const note = h.notes.get(noteId);
      if (!note || note.workspace_id !== wid) {
        return json(404, { detail: "Note not found or outside permitted scope" });
      }
      const payload = { ...preflightPayload(h, wid), note_id: noteId };
      if (h.preflightMode === "disabled") {
        return json(200, { ...payload, enabled: false, ready: false });
      }
      if (h.preflightMode === "unconfigured") {
        return json(200, { ...payload, enabled: true, ready: false });
      }
      return json(200, payload);
    }

    const createMeeting = api.match(/^\/notes\/([^/]+)\/meetings$/);
    if (createMeeting && method === "POST") {
      const noteId = decodeURIComponent(createMeeting[1]);
      const body = req.postDataJSON();
      h.requests.createMeeting.push({
        noteId,
        wid,
        body,
        idempotencyHeader: headers["idempotency-key"] || "",
      });
      if (h.createGate) {
        const gate = h.createGate;
        h.createGate = null;
        gate.arrived = true;
        await gate.promise;
      }
      if (h.createError) {
        const failure = h.createError;
        h.createError = null;
        return json(failure.status, { detail: failure.detail });
      }
      if (h.preflightMode === "404") return json(404, { detail: "meetings_disabled" });
      if (h.collaborative.has(noteId)) return json(409, { detail: "collaboration_required" });
      const setting = h.meetingSettings.get(wid) || meetingSettingsDefault(false, wid);
      if (!setting.enabled) return json(409, { detail: "meetings_disabled" });
      if (!setting.api_key_present || !setting.api_key_readable) {
        return json(409, { detail: "meetings_unconfigured" });
      }
      if (!body || body.participant_consent !== true) {
        return json(403, { detail: "meeting_consent_required" });
      }
      if (!["webm", "ogg", "mp4", "wav"].includes(body.format)) {
        return json(400, { detail: "meeting_format_invalid" });
      }
      if (typeof body.diarize !== "boolean") {
        return json(400, { detail: "meeting_request_invalid" });
      }
      const id =
        h.options.fixedMeetingId ||
        `00000000-0000-4000-8000-${String(h.nextMeetingId++).padStart(12, "0")}`;
      const rec = {
        id,
        workspace_id: wid,
        note_id: noteId,
        state: "uploading",
        format: body.format,
        diarize: body.diarize,
        total_bytes: 0,
        duration_ms: 0,
        revision: 1,
        config_version: setting.config_version || 1,
        consent_version: 1,
        manifest_sha256: null,
        expires_at: futureIso(24),
        draft_expires_at: futureIso(24 * 7),
        error_code: null,
        audio_present: true,
        acked: new Map(),
        nextOrdinal: 0,
        transcript: null,
        pollQueue: null,
      };
      h.recordings.set(id, rec);
      if (h.createTruncated) {
        return route.fulfill({ status: 200, contentType: "application/json", body: "{" });
      }
      return json(200, { ...recordingPublic(rec), ...h.createFault });
    }

    const partMatch = api.match(/^\/meetings\/([^/]+)\/parts\/([^/]+)$/);
    if (partMatch && method === "PUT") {
      const id = decodeURIComponent(partMatch[1]);
      const ordinal = Number(partMatch[2]);
      const buffer = req.postDataBuffer();
      const bytes = buffer ? buffer.length : 0;
      const entry = {
        id,
        ordinal,
        bytes,
        sha256: sha256(buffer || Buffer.alloc(0)),
        headers,
        buffer: buffer ? Buffer.from(buffer) : Buffer.alloc(0),
        attempt: h.requests.partPut.filter((item) => item.ordinal === ordinal).length + 1,
      };
      h.requests.partPut.push(entry);
      if (h.partGate && h.partGate.ordinal === ordinal) {
        const gate = h.partGate;
        h.partGate = null;
        gate.arrived = true;
        await gate.promise;
      }
      const failure = h.partFailures.find((item) => item.ordinal === ordinal && item.times > 0);
      if (failure) {
        failure.times -= 1;
        return json(failure.status, { detail: failure.detail || "meeting_storage_failed" });
      }
      const rec = h.recordings.get(id);
      if (!rec) return json(404, { detail: "Meeting not found or outside permitted scope" });
      if (rec.state !== "uploading") return json(409, { detail: "meeting_not_uploading" });
      if (!bytes) return json(400, { detail: "meeting_part_invalid" });
      if (bytes > 1024 * 1024) return json(413, { detail: "meeting_part_too_large" });
      const existing = rec.acked.get(ordinal);
      if (existing) {
        if (existing.sha256 === entry.sha256 && existing.bytes === bytes) {
          return json(200, {
            ordinal,
            bytes,
            sha256: entry.sha256,
            acknowledged: true,
            duplicate: true,
          });
        }
        return json(409, { detail: "meeting_part_conflict" });
      }
      if (ordinal !== rec.nextOrdinal) return json(409, { detail: "meeting_parts_incomplete" });
      rec.acked.set(ordinal, { bytes, sha256: entry.sha256 });
      rec.nextOrdinal += 1;
      rec.total_bytes += bytes;
      if (h.partTruncatedOrdinal === ordinal) {
        h.partTruncatedOrdinal = null;
        return route.fulfill({ status: 200, contentType: "application/json", body: "{" });
      }
      return json(200, {
        ordinal,
        bytes,
        sha256: entry.sha256,
        acknowledged: true,
        duplicate: false,
        ...h.partFault,
      });
    }

    const finalizeMatch = api.match(/^\/meetings\/([^/]+)\/finalize$/);
    if (finalizeMatch && method === "POST") {
      const id = decodeURIComponent(finalizeMatch[1]);
      const body = req.postDataJSON();
      h.requests.finalize.push({
        id,
        body,
        durationHeader: headers["x-meeting-duration-ms"] || "",
      });
      if (h.finalizeError) {
        const failure = h.finalizeError;
        h.finalizeError = null;
        return json(failure.status, { detail: failure.detail });
      }
      const rec = h.recordings.get(id);
      if (!rec) return json(404, { detail: "Meeting not found or outside permitted scope" });
      if (!["uploading", "sealed"].includes(rec.state)) {
        return json(409, { detail: "meeting_not_uploading" });
      }
      if (!rec.acked.size || rec.acked.size !== rec.nextOrdinal) {
        return json(409, { detail: "meeting_parts_incomplete" });
      }
      if (
        !body ||
        typeof body.duration_ms !== "number" ||
        body.duration_ms < 1 ||
        body.duration_ms > 120 * 60 * 1000
      ) {
        return json(400, { detail: "meeting_duration_invalid" });
      }
      const hasher = createHash("sha256");
      let total = 0;
      for (const [ordinal, part] of [...rec.acked.entries()].sort((a, b) => a[0] - b[0])) {
        hasher.update(`${ordinal}:${part.bytes}:${part.sha256}\n`);
        total += part.bytes;
      }
      rec.manifest_sha256 = hasher.digest("hex");
      rec.total_bytes = total;
      rec.duration_ms = body.duration_ms;
      if (h.verifyChrome) {
        const limits = preflightPayload(h, wid).limits;
        const streamed = Buffer.concat(
          h.requests.partPut.filter((part) => part.id === id).map((part) => part.buffer),
        );
        const measured = Number(
          execFileSync(
            process.env.PYTHON || "python3.12",
            [
              "-c",
              `
import math, struct, sys
from pathlib import Path
source = Path("app/meetings_api.py").read_text()
exec(source[source.index("def _media_duration_ms"):source.index("def _finalize_recording")])
data = sys.stdin.buffer.read()
print(_media_duration_ms("webm", iter([data]), len(data)))
`,
            ],
            { cwd: root, input: streamed },
          ),
        );
        assert.ok(
          measured > 0 && measured <= limits.max_duration_ms && streamed.length <= limits.max_bytes,
          "Chrome streaming bytes pass server measurement",
        );
        console.log("PASS Chrome WebM", streamed.length, "bytes", measured, "ms");
        rec.duration_ms = measured;
      }
      rec.state = "sealed";
      rec.revision += 1;
      return json(200, { ...recordingPublic(rec), ...h.finalizeFault });
    }

    const transcribeMatch = api.match(/^\/meetings\/([^/]+)\/transcribe$/);
    if (transcribeMatch && method === "POST") {
      const id = decodeURIComponent(transcribeMatch[1]);
      const body = req.postDataJSON();
      h.requests.transcribe.push({ id, body });
      if (h.transcribeError) {
        const failure = h.transcribeError;
        h.transcribeError = null;
        return json(failure.status, { detail: failure.detail });
      }
      if (!body || body.provider_consent !== true) {
        return json(403, { detail: "meeting_provider_consent_required" });
      }
      const rec = h.recordings.get(id);
      if (!rec) return json(404, { detail: "Meeting not found or outside permitted scope" });
      if (rec.state === "outcome_unknown") {
        if (body.retry_uncertain !== true) {
          return json(409, { detail: "meeting_retry_confirmation_required" });
        }
      } else if (rec.state !== "sealed") {
        return json(409, { detail: "meeting_not_sealed" });
      }
      if (
        body.manifest_sha256 !== rec.manifest_sha256 ||
        body.config_version !== rec.config_version
      ) {
        return json(409, { detail: "meeting_manifest_mismatch" });
      }
      if (h.transcribeTruncated) {
        rec.state = "queued";
        rec.revision += 1;
        rec.pollQueue = [...h.pollStates];
        return route.fulfill({ status: 202, contentType: "application/json", body: "{" });
      }
      rec.state = "queued";
      rec.revision += 1;
      rec.pollQueue = [...h.pollStates];
      return json(202, { ...recordingPublic(rec), ...h.transcribeFault });
    }

    const labelsMatch = api.match(/^\/meetings\/([^/]+)\/labels$/);
    if (labelsMatch && method === "PATCH") {
      const id = decodeURIComponent(labelsMatch[1]);
      const body = req.postDataJSON();
      h.requests.labels.push({ id, body });
      if (h.labelError) {
        const failure = h.labelError;
        h.labelError = null;
        return json(failure.status, { detail: failure.detail });
      }
      const rec = h.recordings.get(id);
      if (!rec) return json(404, { detail: "Meeting not found or outside permitted scope" });
      if (rec.state !== "ready") return json(409, { detail: "meeting_not_ready" });
      if (h.externalLabelBump) {
        h.externalLabelBump = false;
        rec.revision += 1;
        if (rec.transcript) rec.transcript.speaker_labels["0"] = "Remote speaker";
        return json(409, { detail: "meeting_revision_conflict" });
      }
      if (!body || body.revision !== rec.revision) {
        return json(409, { detail: "meeting_revision_conflict" });
      }
      if (
        !body.labels ||
        typeof body.labels !== "object" ||
        !Object.keys(body.labels).length ||
        Object.keys(body.labels).length > 64
      ) {
        return json(400, { detail: "meeting_label_invalid" });
      }
      for (const [key, value] of Object.entries(body.labels)) {
        if (
          !/^[A-Za-z0-9_-]{1,32}$/.test(key) ||
          typeof value !== "string" ||
          value.length < 1 ||
          value.length > 80 ||
          value !== value.trim() ||
          /[<>]/.test(value) ||
          /[\u0000-\u001f\u007f]/.test(value)
        ) {
          return json(400, { detail: "meeting_label_invalid" });
        }
      }
      rec.transcript.speaker_labels = {
        ...rec.transcript.speaker_labels,
        ...body.labels,
      };
      rec.revision += 1;
      return json(200, {
        id,
        workspace_id: wid,
        note_id: rec.note_id,
        revision: rec.revision,
        speaker_labels: rec.transcript.speaker_labels,
        ...h.labelFault,
      });
    }

    const adoptPreviewMatch = api.match(/^\/meetings\/([^/]+)\/adopt\/preview$/);
    if (adoptPreviewMatch && method === "POST") {
      const id = decodeURIComponent(adoptPreviewMatch[1]);
      const body = req.postDataJSON();
      h.requests.adoptionPreview.push({ id, body, headers, wid });
      if (h.adoptionPreviewGate) {
        const gate = h.adoptionPreviewGate;
        h.adoptionPreviewGate = null;
        gate.arrived = true;
        await gate.promise;
      }
      if (h.adoptionPreviewError) {
        const failure = h.adoptionPreviewError;
        h.adoptionPreviewError = null;
        return json(failure.status, { detail: failure.detail });
      }
      if (h.preflightMode === "404") return json(404, { detail: "meetings_disabled" });
      const rec = h.recordings.get(id);
      if (!rec || rec.workspace_id !== wid) {
        return json(404, { detail: "Meeting not found or outside permitted scope" });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(400, { detail: "meeting_request_invalid" });
      }
      const allowed =
        body.mode === "append"
          ? ["mode", "target_note_id", "expected_note_revision", "expected_recording_revision"]
          : body.mode === "create"
            ? ["mode", "title", "expected_recording_revision"]
            : null;
      if (
        !allowed ||
        Object.keys(body).length !== allowed.length ||
        Object.keys(body).some((key) => !allowed.includes(key)) ||
        typeof body.expected_recording_revision !== "number" ||
        !Number.isInteger(body.expected_recording_revision) ||
        body.expected_recording_revision < 1 ||
        (body.mode === "append" &&
          (typeof body.target_note_id !== "string" ||
            !body.target_note_id ||
            typeof body.expected_note_revision !== "number" ||
            !Number.isInteger(body.expected_note_revision) ||
            body.expected_note_revision < 1)) ||
        (body.mode === "create" &&
          (typeof body.title !== "string" ||
            !body.title.trim() ||
            body.title.trim().length > 180 ||
            body.title.trim().startsWith(".") ||
            /[/\\]|\[\[|\]\]/.test(body.title)))
      ) {
        return json(400, { detail: "meeting_request_invalid" });
      }
      const plan = adoptionPlan(h, rec, body, wid);
      if (plan.error) return json(plan.error.status, { detail: plan.error.detail });
      if (h.adoptionPreviewTruncated) {
        h.adoptionPreviewTruncated = false;
        return route.fulfill({ status: 200, contentType: "application/json", body: "{" });
      }
      return json(200, plan.payload);
    }

    const adoptCommitMatch = api.match(/^\/meetings\/([^/]+)\/adopt$/);
    if (adoptCommitMatch && method === "POST") {
      const id = decodeURIComponent(adoptCommitMatch[1]);
      const body = req.postDataJSON();
      h.requests.adoptionCommit.push({ id, body, headers, wid });
      if (h.adoptionCommitGate) {
        const gate = h.adoptionCommitGate;
        h.adoptionCommitGate = null;
        gate.arrived = true;
        await gate.promise;
      }
      if (h.adoptionCommitError) {
        const failure = h.adoptionCommitError;
        h.adoptionCommitError = null;
        return json(failure.status, { detail: failure.detail });
      }
      if (h.preflightMode === "404") return json(404, { detail: "meetings_disabled" });
      const rec = h.recordings.get(id);
      if (!rec || rec.workspace_id !== wid) {
        return json(404, { detail: "Meeting not found or outside permitted scope" });
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json(400, { detail: "meeting_request_invalid" });
      }
      const allowed =
        body.mode === "append"
          ? [
              "mode",
              "target_note_id",
              "expected_note_revision",
              "expected_recording_revision",
              "proposal_digest",
              "human_confirmed",
            ]
          : body.mode === "create"
            ? [
                "mode",
                "title",
                "expected_recording_revision",
                "proposal_digest",
                "human_confirmed",
              ]
            : null;
      if (
        !allowed ||
        Object.keys(body).length !== allowed.length ||
        Object.keys(body).some((key) => !allowed.includes(key)) ||
        typeof body.proposal_digest !== "string" ||
        !/^[0-9a-f]{64}$/.test(body.proposal_digest) ||
        typeof body.expected_recording_revision !== "number" ||
        !Number.isInteger(body.expected_recording_revision) ||
        body.expected_recording_revision < 1 ||
        (body.mode === "append" &&
          (typeof body.target_note_id !== "string" ||
            !body.target_note_id ||
            typeof body.expected_note_revision !== "number" ||
            !Number.isInteger(body.expected_note_revision) ||
            body.expected_note_revision < 1)) ||
        (body.mode === "create" &&
          (typeof body.title !== "string" ||
            !body.title.trim() ||
            body.title.trim().length > 180 ||
            body.title.trim().startsWith(".") ||
            /[/\\]|\[\[|\]\]/.test(body.title)))
      ) {
        return json(400, { detail: "meeting_request_invalid" });
      }
      if (!("human_confirmed" in body) || body.human_confirmed === false) {
        return json(403, { detail: "adoption_confirmation_required" });
      }
      if (body.human_confirmed !== true) {
        return json(400, { detail: "meeting_request_invalid" });
      }
      const previewBody = { ...body };
      delete previewBody.proposal_digest;
      delete previewBody.human_confirmed;
      const plan = adoptionPlan(h, rec, previewBody, wid);
      if (plan.error) return json(plan.error.status, { detail: plan.error.detail });
      if (plan.payload.proposal_digest !== body.proposal_digest) {
        return json(409, { detail: "adoption_precondition_stale" });
      }
      const result = {
        ok: true,
        mode: plan.payload.mode,
        workspace_id: wid,
        recording_id: rec.id,
        recording_revision: rec.revision + 1,
        note_id: "",
        revision: 1,
        title: plan.payload.title,
        rendered_sha256: plan.payload.rendered_sha256,
        proposal_digest: plan.payload.proposal_digest,
      };
      rec.revision += 1;
      if (plan.payload.mode === "append") {
        const target = plan.target;
        const lineEnding = target.body.includes("\r\n") ? "\r\n" : "\n";
        const separator = target.body.endsWith(lineEnding + lineEnding)
          ? ""
          : target.body.endsWith(lineEnding)
            ? lineEnding
            : lineEnding + lineEnding;
        target.body = target.body + separator + plan.payload.markdown;
        target.rev += 1;
        target.updated = new Date().toISOString();
        result.note_id = target.id;
        result.revision = target.rev;
      } else {
        const newId = `new-note-${h.nextNoteId++}`;
        h.notes.set(newId, {
          id: newId,
          workspace_id: wid,
          title: plan.payload.title,
          body: plan.payload.markdown,
          rev: 1,
          indexed: 1,
          updated: new Date().toISOString(),
          parent_id: null,
          restricted: true,
        });
        result.note_id = newId;
        result.revision = 1;
      }
      if (h.adoptionCommitTruncated) {
        h.adoptionCommitTruncated = false;
        return route.fulfill({ status: 200, contentType: "application/json", body: "{" });
      }
      return json(200, result);
    }

    const audioDeleteMatch = api.match(/^\/meetings\/([^/]+)\/audio$/);
    if (audioDeleteMatch && method === "DELETE") {
      const id = decodeURIComponent(audioDeleteMatch[1]);
      h.requests.deleteAudio.push({ id });
      if (h.audioDisabled) return json(404, { detail: "meetings_disabled" });
      const rec = h.recordings.get(id);
      if (!rec) return json(404, { detail: "Meeting not found or outside permitted scope" });
      rec.audio_present = false;
      rec.error_code = "audio_deleted";
      rec.acked.clear();
      if (rec.state === "ready" || rec.state === "expired") {
        // preserve ready/expired
      } else {
        rec.state = "cancelled";
      }
      rec.revision += 1;
      return json(200, {
        ok: true,
        id,
        workspace_id: wid,
        note_id: rec.note_id,
        state: rec.state,
        audio_deleted: true,
        audio_present: false,
        ...h.audioFault,
      });
    }

    const statusMatch = api.match(/^\/meetings\/([^/]+)$/);
    if (statusMatch && method === "GET") {
      const id = decodeURIComponent(statusMatch[1]);
      h.requests.meetingStatusGet.push({ id });
      if (h.nextMeetingStatusGetError) {
        const failure = h.nextMeetingStatusGetError;
        h.nextMeetingStatusGetError = null;
        return json(failure.status, { detail: failure.detail });
      }
      const rec = h.recordings.get(id);
      if (!rec) return json(404, { detail: "Meeting not found or outside permitted scope" });
      if (rec.pollQueue && rec.pollQueue.length) {
        const next = rec.pollQueue.shift();
        rec.state = next;
        if (next === "ready") {
          rec.transcript = {
            segments: h.transcriptSegments,
            speaker_labels: { ...h.speakerLabels },
            draft_expires_at: futureIso(24 * 7),
          };
          rec.revision += 1;
        } else if (next === "failed") {
          rec.error_code = h.failureCode;
          rec.audio_present = false;
        } else if (next === "cancelled") {
          rec.error_code = h.cancelCode;
          rec.audio_present = false;
        } else if (next === "expired") {
          rec.error_code = "audio_expired";
          rec.audio_present = false;
        } else if (next === "outcome_unknown") {
          rec.error_code = "delivery_unknown";
        } else if (next === "processing") {
          rec.error_code = null;
        }
      }
      return json(200, { ...meetingStatus(rec), ...h.statusFault });
    }
    if (statusMatch && method === "DELETE") {
      const id = decodeURIComponent(statusMatch[1]);
      h.requests.deleteMeeting.push({ id });
      if (h.deleteFailure) return json(503, { detail: "meeting_storage_failed" });
      if (h.deleteFault) return json(200, h.deleteFault);
      if (!h.recordings.has(id)) {
        return json(404, { detail: "Meeting not found or outside permitted scope" });
      }
      const note_id = h.recordings.get(id).note_id;
      h.recordings.delete(id);
      if (h.lostDeleteReceipt)
        return route.fulfill({ status: 200, contentType: "application/json", body: "{" });
      return json(200, { ok: true, id, workspace_id: wid, note_id });
    }

    if (api === "/workspace/share-links" && method === "GET") {
      h.requests.workspaceShareLinksGet.push({ wid });
      if (h.sharesInvalid) return json(500, { detail: "failed" });
      return json(200, h.workspaceLinks);
    }
    if (api === "/notes" && method === "GET") {
      if (h.nextNotesGetError) {
        const failure = h.nextNotesGetError;
        h.nextNotesGetError = null;
        return json(failure.status, { detail: failure.detail });
      }
      const list = [...h.notes.values()]
        .filter((note) => note.workspace_id === wid)
        .map(noteSummary);
      return json(200, list);
    }
    if (api === "/notes" && method === "POST") {
      const body = req.postDataJSON();
      h.requests.notePost.push({ wid, body });
      const id = `new-note-${h.nextNoteId++}`;
      const note = {
        id,
        workspace_id: wid,
        title: body.title || "Untitled",
        body: body.body || "",
        rev: 1,
        indexed: 1,
        updated: new Date().toISOString(),
        parent_id: null,
      };
      h.notes.set(id, note);
      return json(200, { id });
    }

    const noteSubMatch = api.match(
      /^\/notes\/([^/]+)\/(permissions|shares|share-links|versions|annotations|properties)$/,
    );
    if (noteSubMatch && method === "GET") {
      const noteId = decodeURIComponent(noteSubMatch[1]);
      const suffix = noteSubMatch[2];
      const note = h.notes.get(noteId);
      if (suffix === "permissions") {
        h.requests.permissionsGet.push({ noteId, wid });
        return json(200, {
          id: noteId,
          read: true,
          write: h.noteWrite.get(noteId) === true,
          admin: true,
          parent_id: null,
          restricted: false,
          grants: [],
        });
      }
      if (suffix === "shares") {
        h.requests.sharesGet.push({ noteId, wid });
        if (h.sharesInvalid) return json(500, { detail: "failed" });
        return json(200, h.noteShares);
      }
      if (suffix === "share-links") {
        h.requests.shareLinksGet.push({ noteId, wid });
        if (h.sharesInvalid) return json(500, { detail: "failed" });
        return json(200, h.noteLinks);
      }
      if (suffix === "versions") {
        h.requests.versionsGet.push({ noteId, wid });
        if (!note) return json(404, { detail: "Note not found" });
        return json(200, {
          id: noteId,
          current_rev: note.rev,
          items: [],
          next_before_rev: null,
          collaborative: h.collaborative.has(noteId),
        });
      }
      if (suffix === "properties") {
        if (!note) return json(404, { detail: "Note not found" });
        return json(200, {
          note_id: noteId,
          properties_rev: 0,
          properties: {},
          definitions: [],
          collections: [],
        });
      }
      return json(200, {
        manual: { rev: 0, tags: [], categories: [], related: [], suppressions: {} },
        related: [],
        derived: null,
      });
    }

    const noteMatch = api.match(/^\/notes\/([^/]+)$/);
    if (noteMatch) {
      const noteId = decodeURIComponent(noteMatch[1]);
      if (method === "GET") {
        h.requests.noteGet.push({ noteId, wid });
        if (h.noteGate && h.noteGate.noteId === noteId) {
          const gate = h.noteGate;
          h.noteGate = null;
          gate.arrived = true;
          await gate.promise;
        }
        if (h.nextNoteGetError && h.nextNoteGetError.noteId === noteId) {
          const failure = h.nextNoteGetError;
          h.nextNoteGetError = null;
          return json(failure.status, { detail: failure.detail });
        }
        const note = h.notes.get(noteId);
        if (!note) return json(404, { detail: "Note not found" });
        return json(200, note);
      }
      if (method === "PUT") {
        const body = req.postDataJSON();
        h.requests.notePut.push({ noteId, body, headers });
        const note = h.notes.get(noteId);
        if (!note) return json(404, { detail: "Note not found" });
        if (h.collaborative.has(noteId)) return json(409, { detail: "collaboration_required" });
        if (body.rev !== note.rev) {
          return json(409, { detail: "Revision conflict; reload before saving" });
        }
        note.title = body.title;
        note.body = body.body;
        note.rev += 1;
        note.updated = new Date().toISOString();
        return json(200, { id: noteId });
      }
    }

    return json(404, { detail: "not_found" });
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
        activeTracks: 0,
        mode: "real",
        deferred: null,
        originalMediaRecorder: window.MediaRecorder,
      };
      window.__meetingProbe = probe;
      window.__xss = 0;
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
            const track = {
              stopped: false,
              stop() {
                if (this.stopped) return;
                this.stopped = true;
                probe.stoppedTracks++;
                probe.activeTracks--;
              },
            };
            probe.activeTracks++;
            return { getTracks: () => [track] };
          }
          const stream = await original(constraints);
          probe.stream = stream;
          for (const track of stream.getTracks()) {
            probe.activeTracks++;
            const stop = track.stop.bind(track);
            let stopped = false;
            track.stop = () => {
              if (!stopped) {
                stopped = true;
                probe.stoppedTracks++;
                probe.activeTracks--;
              }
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

async function openPage(browser, { width, height, theme, lang, harness }) {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  await instrumentPage(page, { theme, lang });
  await attachRoutes(page, harness);
  return { page, context, errors };
}

function normalizeText(value) {
  return (value || "").replace(/\s+/g, " ").trim();
}

async function assertNoOverflow(page, label) {
  const fits = await page.evaluate(
    () =>
      document.documentElement.scrollWidth <= window.innerWidth &&
      document.body.scrollWidth <= window.innerWidth,
  );
  assert.equal(fits, true, `horizontal overflow: ${label}`);
}

async function assertUncertainButtonBounds(page, panel, label) {
  const metrics = await page.evaluate(() => {
    const panelEl = document.querySelector(".meeting-recording");
    const scroll = document.querySelector("#main .scroll");
    const uncertain = panelEl?.querySelector('[data-meeting-adopt-uncertain="true"]');
    const button = uncertain?.querySelector('[data-meeting-adopt-recheck="true"]');
    if (!panelEl || !scroll || !uncertain || !button) return null;
    const buttonRect = button.getBoundingClientRect();
    const uncertainRect = uncertain.getBoundingClientRect();
    const scrollRect = scroll.getBoundingClientRect();
    return {
      buttonLeft: buttonRect.left,
      buttonRight: buttonRect.right,
      uncertainLeft: uncertainRect.left,
      uncertainRight: uncertainRect.right,
      scrollRight: scrollRect.right,
      viewportWidth: window.innerWidth,
      scrollWidth: scroll.scrollWidth,
      clientWidth: scroll.clientWidth,
    };
  });
  assert.ok(metrics, `missing uncertain button bounds: ${label}`);
  assert.ok(
    metrics.buttonLeft >= metrics.uncertainLeft,
    `acknowledgement button left edge ${metrics.buttonLeft} precedes container ${metrics.uncertainLeft}: ${label}`,
  );
  assert.ok(
    metrics.buttonRight <= metrics.uncertainRight,
    `acknowledgement button right edge ${metrics.buttonRight} exceeds container ${metrics.uncertainRight}: ${label}`,
  );
  assert.ok(
    metrics.buttonRight <= metrics.scrollRight,
    `acknowledgement button right edge ${metrics.buttonRight} exceeds scroll ${metrics.scrollRight}: ${label}`,
  );
  assert.ok(
    metrics.buttonRight <= metrics.viewportWidth,
    `acknowledgement button right edge ${metrics.buttonRight} exceeds viewport ${metrics.viewportWidth}: ${label}`,
  );
  assert.ok(
    metrics.scrollWidth <= metrics.clientWidth,
    `.scroll overflows horizontally (${metrics.scrollWidth} > ${metrics.clientWidth}): ${label}`,
  );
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
    assert.equal(storage.localStorage.includes(value), false, `localStorage leaked ${value}`);
    assert.equal(storage.sessionStorage.includes(value), false, `sessionStorage leaked ${value}`);
  }
}

async function openNoteUrl(page, h, noteId) {
  await page.goto(`https://example.invalid/?workspace=${h.wid}&note=${noteId}`);
  await page.locator("#note-title").waitFor();
  await page.waitForFunction(() => document.querySelector(".voice-dictation"));
  await page.waitForFunction(() => typeof window.wikiFlushBlock === "function");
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

async function openUnifiedAudioSettings(page, width, lang) {
  await openSettings(page, width, lang);
  const input = page.locator(".settings-search-input");
  await input.fill(lang === "ko" ? "회의" : "meeting");
  await page.waitForFunction(
    () => document.querySelectorAll('.settings-search-item[id$="voice.config"]').length === 1,
  );
  assert.equal(await page.locator('.settings-search-item[id$="meeting"]').count(), 0);
  await input.press("Enter");
  await page.locator(".voice-settings").waitFor();
  await page.locator(".meeting-settings").waitFor();
}

async function closeSettings(page) {
  await page.keyboard.press("Escape");
  await page.locator(".settings-dlg").waitFor({ state: "hidden" });
}

async function openMeetingMode(page, T) {
  const root = page.locator(".voice-dictation");
  await root.waitFor();
  await root.locator('[data-audio-mode-tab="meeting"]').click();
  const panel = page.locator(".meeting-recording");
  await panel.waitFor();
  return { root, panel };
}

function audioBuffer(size) {
  const buffer = Buffer.alloc(size);
  buffer[0] = 0x1a;
  buffer[1] = 0x45;
  buffer[2] = 0xdf;
  buffer[3] = 0xa3;
  for (let i = 4; i < size; i += 4096) buffer[i] = i % 251;
  return buffer;
}

async function uploadMeetingFile(page, panel, file) {
  const input = panel.locator('[data-meeting-upload="true"]');
  await input.setInputFiles(file);
}

async function completeFlowToReady(page, h, T, options = {}) {
  const size = options.size || 2048;
  await openMeetingMode(page, T);
  const panel = page.locator(".meeting-recording");
  await page.waitForFunction(
    () =>
      document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle" &&
      document.querySelector('[data-meeting-participant-consent="true"]'),
  );
  const consent = panel.locator('[data-meeting-participant-consent="true"]');
  if (!(await consent.isChecked())) await consent.check();
  await uploadMeetingFile(page, panel, {
    name: options.name || "synthetic.webm",
    mimeType: "audio/webm",
    buffer: audioBuffer(size),
  });
  await page.waitForFunction(
    () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "sealed",
  );
  const step2 = panel.locator('[data-meeting-provider-consent="true"]');
  await step2.check();
  await panel.locator('[data-meeting-transcribe="true"]').click();
  await page.waitForFunction(
    () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "ready",
    null,
    { timeout: 8000 },
  );
  return panel;
}

async function switchWorkspace(page, name) {
  await page.locator(".account:visible").first().click();
  const menu = page.locator(".pop.account-menu");
  await menu.waitFor();
  const notesRefresh = page
    .waitForResponse(
      (res) => new URL(res.url()).pathname === "/api/notes" && res.request().method() === "GET",
    )
    .catch(() => null);
  await menu.locator(".ws-item").filter({ hasText: name }).click();
  await notesRefresh;
  await page.waitForFunction(
    (wanted) => document.querySelector(".ws-trigger-name")?.textContent === wanted,
    name,
  );
}

async function runMainCombo(browser, { width, height, theme, lang }) {
  const T = LOCALES[lang];
  const h = createHarness({ meetingReady: false });
  const { page, context, errors } = await openPage(browser, {
    width,
    height,
    theme,
    lang,
    harness: h,
  });
  try {
    await openNoteUrl(page, h, NOTE_A);
    const root = page.locator(".voice-dictation");
    await root.waitFor();
    assert.equal(await page.locator(".voice-dictation").count(), 1);
    assert.equal(await page.locator('[data-audio-mode-tab="meeting"]').count(), 1);
    assert.equal(await page.locator(".meeting-recording").count(), 0);

    await openUnifiedAudioSettings(page, width, lang);
    const settings = page.locator(".voice-settings");
    await page.waitForFunction(
      () => document.querySelector(".meeting-banner")?.textContent?.length > 0,
    );
    const meetingSettings = settings.locator(".meeting-settings");
    assert.ok(
      normalizeText(await meetingSettings.innerText()).includes(normalizeText(T.meeting.statusOff)),
    );
    assert.equal(await settings.locator(".voice-banner").count(), 1);
    assert.equal(await settings.locator(".meeting-banner").count(), 1);
    // Keep a dictation key in its own field to ensure meeting saves never reuse it.
    await settings.locator("#voice-api-key").fill(SECRET_VOICE);
    await meetingSettings.locator('[data-meeting-toggle="true"]').click();
    await meetingSettings.locator("#meeting-api-key").fill(SECRET_MEETING_2);
    await meetingSettings.locator('[data-meeting-cancel="true"]').click();
    assert.equal(await meetingSettings.locator("#meeting-api-key").inputValue(), "");
    assert.equal(
      await meetingSettings.locator('[data-meeting-toggle="true"]').getAttribute("aria-checked"),
      "false",
    );
    await meetingSettings.locator('[data-meeting-toggle="true"]').click();
    assert.equal(await meetingSettings.locator('[data-meeting-save="true"]').isDisabled(), true);
    await meetingSettings.locator(".meeting-inline-error").waitFor();
    assert.equal(h.requests.settingsMeetingsPut.length, 0);
    await meetingSettings.locator("#meeting-api-key").fill(SECRET_MEETING);
    const putPromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === "/api/settings/meetings" &&
        res.request().method() === "PUT",
    );
    await meetingSettings.locator('[data-meeting-save="true"]').click();
    assert.equal((await putPromise).status(), 200);
    await meetingSettings.locator(".meeting-success").waitFor();
    assert.deepEqual(h.requests.settingsMeetingsPut[0].body, {
      enabled: true,
      api_key: SECRET_MEETING,
    });
    assert.equal(Object.hasOwn(h.requests.settingsMeetingsPut[0].body, "base_url"), false);
    assert.equal(h.requests.settingsVoicePut.length, 0);
    assert.equal(await meetingSettings.locator("#meeting-api-key").inputValue(), "");
    assert.equal(
      await meetingSettings.locator(".meeting-key-badge").getAttribute("data-meeting-key-state"),
      T.meeting.keySaved,
    );
    assert.equal(
      await page.evaluate(
        (secret) => JSON.stringify(localStorage).includes(secret),
        SECRET_MEETING,
      ),
      false,
    );
    await assertNoOverflow(page, `${lang} unified settings`);
    await closeSettings(page);

    const { panel } = await openMeetingMode(page, T);
    await page.waitForFunction(
      () =>
        document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle" &&
        document.querySelector('[data-meeting-participant-consent="true"]'),
    );
    assert.equal(await page.locator(".voice-dictation .voice-record-btn").count(), 0);
    assert.equal(await page.locator(".meeting-recording").count(), 1);
    const consent = panel.locator('[data-meeting-participant-consent="true"]');
    assert.equal(await consent.isChecked(), false);
    assert.equal(await panel.locator('[data-meeting-upload="true"]').isDisabled(), true);
    assert.equal(await panel.locator('[data-meeting-start="true"]').isDisabled(), true);
    const preflightText = normalizeText(await panel.innerText());
    assert.ok(preflightText.includes(normalizeText(T.meeting.consentStep1)));
    assert.ok(preflightText.includes("api.deepgram.com"));
    assert.ok(preflightText.includes("24"));
    assert.ok(preflightText.includes("120"));
    assert.ok(preflightText.includes("40"));
    assert.equal(await page.evaluate(() => window.__meetingProbe.getUserMediaCalls), 0);
    await assertNoOverflow(page, `${lang} meeting initial`);

    await consent.check();
    assert.equal(await panel.locator('[data-meeting-upload="true"]').isEnabled(), true);
    assert.equal(await panel.locator('[data-meeting-start="true"]').isEnabled(), true);
    const gate = makeGate();
    h.partGate = { ordinal: 0, promise: gate.promise };
    const totalSize = 1024 * 1024 + 262144;
    await uploadMeetingFile(page, panel, {
      name: "synthetic.webm",
      mimeType: "audio/webm",
      buffer: audioBuffer(totalSize),
    });
    await page.waitForFunction(
      () => window.__meetingProbe && document.querySelector('[data-meeting-timer="true"]'),
    );
    for (let i = 0; i < 100 && !h.requests.partPut.some((item) => item.ordinal === 0); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      h.requests.partPut.some((item) => item.ordinal === 0),
      true,
      "first part upload started",
    );
    await page.waitForFunction(
      () =>
        document.querySelector(".meeting-recording")?.dataset.meetingPhase === "uploading" &&
        document.querySelector('[data-meeting-bytes="true"]')?.textContent?.includes("/"),
    );
    const progressText = normalizeText(await panel.locator(".meeting-progress").innerText());
    assert.ok(/\d+/.test(progressText), "progress shows numeric bytes/backlog");
    assert.match(
      normalizeText(await panel.locator('[data-meeting-timer="true"]').innerText()),
      /^\d{2}:\d{2}:\d{2}$/,
    );
    await assertNoOverflow(page, `${lang} meeting uploading`);
    gate.release();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "sealed",
      null,
      { timeout: 12000 },
    );
    assert.equal(await page.evaluate(() => window.__meetingProbe.getUserMediaCalls), 0);
    const parts = h.requests.partPut.filter((item) =>
      item.id === h.requests.createMeeting[0] ? true : true,
    );
    const firstId = h.requests.createMeeting[0] ? [...h.recordings.keys()][0] : "";
    const uploadedParts = h.requests.partPut.filter((item) => item.id === firstId);
    assert.deepEqual(
      [...new Set(uploadedParts.map((item) => item.ordinal))].sort((a, b) => a - b),
      [0, 1],
    );
    for (const part of uploadedParts) {
      assert.ok(part.bytes > 0 && part.bytes <= 1024 * 1024, "part size bounded by 1 MiB");
    }
    const part0 = uploadedParts.find((item) => item.ordinal === 0);
    const part1Attempts = uploadedParts.filter((item) => item.ordinal === 1);
    assert.equal(part0.bytes, 1024 * 1024);
    assert.equal(part1Attempts.length, 1);
    assert.equal(part1Attempts[0].bytes, totalSize - 1024 * 1024);
    const create = h.requests.createMeeting[0];
    assert.equal(create.body.format, "webm");
    assert.equal(create.body.diarize, true);
    assert.equal(create.body.participant_consent, true);
    assert.equal(create.body.consent_version, 1);
    assert.equal(create.idempotencyHeader, create.body.idempotency_key);
    assert.ok(create.idempotencyHeader.length > 0);
    const finalize = h.requests.finalize[0];
    assert.ok(finalize.body.duration_ms >= 1);
    assert.equal(finalize.durationHeader, String(finalize.body.duration_ms));

    const sealedPanel = page.locator(".meeting-recording");
    const step2 = sealedPanel.locator('[data-meeting-provider-consent="true"]');
    assert.equal(await step2.isChecked(), false);
    assert.equal(await sealedPanel.locator('[data-meeting-transcribe="true"]').isDisabled(), true);
    const sealedText = normalizeText(await sealedPanel.innerText());
    assert.ok(sealedText.includes("api.deepgram.com"));
    assert.ok(sealedText.includes("deepgram_nova3_ko"));
    assert.equal(h.requests.transcribe.length, 0);
    await assertNoOverflow(page, `${lang} meeting sealed`);
    await step2.check();
    assert.equal(await sealedPanel.locator('[data-meeting-transcribe="true"]').isEnabled(), true);
    const transcribePromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/transcribe") && res.request().method() === "POST",
    );
    await sealedPanel.locator('[data-meeting-transcribe="true"]').click();
    assert.equal((await transcribePromise).status(), 202);
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "ready",
      null,
      { timeout: 8000 },
    );
    assert.deepEqual(h.requests.transcribe[0].body, {
      manifest_sha256: h.recordings.get(firstId).manifest_sha256,
      config_version: h.recordings.get(firstId).config_version,
      provider_consent: true,
    });
    const transcriptText = normalizeText(
      await sealedPanel.locator(".meeting-transcript").innerText(),
    );
    assert.ok(transcriptText.includes("[00:00:05]"));
    assert.ok(transcriptText.includes("Speaker 1"));
    assert.ok(transcriptText.includes("회의 시작하겠습니다."));
    assert.ok(transcriptText.includes("Next agenda item."));

    const labelInput = sealedPanel.locator('[data-meeting-label-input="0"]');
    await labelInput.fill(lang === "ko" ? "민지" : "Minji");
    assert.ok(
      normalizeText(await sealedPanel.locator(".meeting-transcript").innerText()).includes(
        lang === "ko" ? "민지" : "Minji",
      ),
    );
    const labelPromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/labels") && res.request().method() === "PATCH",
    );
    await sealedPanel.locator('[data-meeting-save-labels="true"]').click();
    assert.equal((await labelPromise).status(), 200);
    await sealedPanel.locator(".meeting-success", { hasText: T.meeting.labelsSaved }).waitFor();
    const patch = h.requests.labels[0];
    assert.equal(patch.body.revision, 4);
    assert.equal(patch.body.labels["0"], lang === "ko" ? "민지" : "Minji");
    assert.equal(patch.body.labels["1"], "Speaker 2");

    assert.equal(await sealedPanel.locator("[data-meeting-adopt-append]").isDisabled(), false);
    assert.equal(await sealedPanel.locator("[data-meeting-adopt-create]").isDisabled(), false);
    assert.ok(
      normalizeText(await sealedPanel.locator("[data-meeting-adopt-status]").innerText()).includes(
        normalizeText(T.meeting.adoptIntroStatus),
      ),
    );
    assert.equal(h.requests.adoptionPreview.length, 0);
    assert.equal(h.requests.adoptionCommit.length, 0);
    assert.equal(h.requests.notePut.length + h.requests.notePost.length, 0);

    const deleteAudioCount = h.requests.deleteAudio.length;
    const deleteMeetingCount = h.requests.deleteMeeting.length;
    await sealedPanel.locator('[data-meeting-delete-now="true"]').click();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle",
    );
    assert.equal(h.requests.deleteAudio.length, deleteAudioCount + 1);
    assert.equal(h.requests.deleteMeeting.length, deleteMeetingCount + 1);
    assert.ok(
      normalizeText(await page.locator(".meeting-recording").innerText()).includes(
        normalizeText(T.meeting.deleted),
      ),
    );
    await assertNoAudioStorage(page, [SECRET_MEETING, SECRET_MEETING_2, "회의 시작하겠습니다."]);
    assert.deepEqual(errors, []);
    console.log("PASS main", width, height, theme, lang);
  } catch (error) {
    console.error("FAIL main", width, height, theme, lang, errors.slice(0, 3), error.stack);
    throw error;
  } finally {
    await context.close();
  }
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

function nonResourceErrors(errors) {
  return errors.filter((message) => !message.startsWith("Failed to load resource:"));
}

async function runSettingsEdge(browser) {
  const T = LOCALES.en;
  {
    const h = createHarness({ meetingReady: false });
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      await openUnifiedAudioSettings(page, 1440, "en");
      const settings = page.locator(".voice-settings");
      const meetingSettings = settings.locator(".meeting-settings");
      await page.waitForFunction(
        () => document.querySelector(".meeting-banner")?.textContent?.length > 0,
      );
      assert.ok(
        normalizeText(await meetingSettings.innerText()).includes(
          normalizeText(T.meeting.statusOff),
        ),
      );
      await settings.locator("#voice-api-key").fill(SECRET_VOICE);
      await meetingSettings.locator('[data-meeting-toggle="true"]').click();
      await meetingSettings.locator("#meeting-api-key").fill(SECRET_MEETING_2);
      await meetingSettings.locator('[data-meeting-cancel="true"]').click();
      assert.equal(await meetingSettings.locator("#meeting-api-key").inputValue(), "");
      assert.equal(
        await meetingSettings.locator('[data-meeting-toggle="true"]').getAttribute("aria-checked"),
        "false",
      );
      await meetingSettings.locator('[data-meeting-toggle="true"]').click();
      await meetingSettings.locator("#meeting-api-key").fill(SECRET_MEETING);
      const put1 = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/settings/meetings" &&
          res.request().method() === "PUT",
      );
      await meetingSettings.locator('[data-meeting-save="true"]').click();
      assert.equal((await put1).status(), 200);
      await meetingSettings.locator(".meeting-success").waitFor();
      assert.equal(h.requests.settingsVoicePut.length, 0);
      assert.deepEqual(h.requests.settingsMeetingsPut[0].body, {
        enabled: true,
        api_key: SECRET_MEETING,
      });
      assert.equal(await meetingSettings.locator("#meeting-api-key").inputValue(), "");
      assert.equal(await settings.locator("#voice-api-key").inputValue(), SECRET_VOICE);
      // Remove stored key and verify clear payload.
      await meetingSettings.locator('[data-meeting-toggle="true"]').click();
      await meetingSettings.locator('[data-meeting-remove-key="true"]').click();
      await meetingSettings.locator('[data-meeting-remove-key="true"]').waitFor();
      const put2 = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/settings/meetings" &&
          res.request().method() === "PUT",
      );
      await meetingSettings.locator('[data-meeting-save="true"]').click();
      assert.equal((await put2).status(), 200);
      assert.deepEqual(h.requests.settingsMeetingsPut[1].body, {
        enabled: false,
        clear_api_key: true,
      });
      assert.equal(h.meetingSettings.get(WID).api_key_present, false);
      // Sanitized server error mapping.
      h.settingsMeetingsPutError = { status: 400, detail: "meeting_api_key_invalid" };
      await meetingSettings.locator('[data-meeting-toggle="true"]').click();
      await meetingSettings.locator("#meeting-api-key").fill("synthetic-meeting-secret-three");
      const put3 = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/settings/meetings" &&
          res.request().method() === "PUT",
      );
      await meetingSettings.locator('[data-meeting-save="true"]').click();
      assert.equal((await put3).status(), 400);
      const alert = meetingSettings.locator(".meeting-error[role='alert']");
      await alert.waitFor();
      assert.equal(normalizeText(await alert.innerText()), normalizeText(T.meeting.keyInvalid));
      assert.equal((await alert.innerText()).includes("meeting_api_key_invalid"), false);
      assert.deepEqual(nonResourceErrors(errors), []);
      await closeSettings(page);
    } finally {
      await context.close();
    }
  }
  {
    const h = createHarness({ meetingReady: false });
    h.settingsMeetingsGetError = { status: 404, detail: "meetings_disabled" };
    const { page, context, errors } = await openPage(browser, {
      width: 390,
      height: 844,
      theme: "dark",
      lang: "ko",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      await openSettings(page, 390, "ko");
      const input = page.locator(".settings-search-input");
      await input.fill("회의");
      await page.waitForFunction(
        () => document.querySelectorAll('.settings-search-item[id$="voice.config"]').length === 1,
      );
      await input.press("Enter");
      await page.locator(".meeting-settings .meeting-banner.is-warning").waitFor();
      assert.ok(
        normalizeText(await page.locator(".meeting-settings").innerText()).includes(
          normalizeText(LOCALES.ko.meeting.deploymentDisabled),
        ),
      );
      assert.equal(await page.locator('[data-meeting-save="true"]').count(), 0);
      await assertNoOverflow(page, "ko 404 settings");
      assert.deepEqual(nonResourceErrors(errors), []);
      await closeSettings(page);
    } finally {
      await context.close();
    }
  }
  // Stale GET from the old workspace must not overwrite the new workspace.
  {
    const h = createHarness({ meetingReady: false });
    h.meetingSettings.set(WID, meetingSettingsDefault(true));
    h.meetingSettings.set(WID2, meetingSettingsDefault(false));
    const gate = makeGate();
    h.settingsMeetingsGetGate = gate;
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      await openSettings(page, 1440, "en");
      const input = page.locator(".settings-search-input");
      await input.fill("meeting");
      await input.press("Enter");
      await page.locator(".meeting-settings").waitFor();
      for (let i = 0; i < 100 && !gate.arrived; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(gate.arrived, true);
      await closeSettings(page);
      gate.release();
      await page.waitForTimeout(50);
      await switchWorkspace(page, "Beta workspace");
      await openUnifiedAudioSettings(page, 1440, "en");
      await page.waitForFunction(
        () => document.querySelector(".meeting-banner")?.textContent?.length > 0,
      );
      await page.waitForTimeout(150);
      assert.ok(
        normalizeText(await page.locator(".meeting-settings").innerText()).includes(
          normalizeText(T.meeting.statusOff),
        ),
      );
      assert.equal(
        await page
          .locator('.meeting-settings [data-meeting-toggle="true"]')
          .getAttribute("aria-checked"),
        "false",
      );
      assert.deepEqual(nonResourceErrors(errors), []);
    } finally {
      await context.close();
    }
  }
  // Stale PUT from the old workspace must not mutate the new workspace UI.
  {
    const h = createHarness({ meetingReady: false });
    h.meetingSettings.set(WID, meetingSettingsDefault(false));
    h.meetingSettings.set(WID2, meetingSettingsDefault(false));
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      await switchWorkspace(page, "Beta workspace");
      await openUnifiedAudioSettings(page, 1440, "en");
      await page.waitForFunction(
        () => document.querySelector(".meeting-banner")?.textContent?.length > 0,
      );
      const meetingSettings = page.locator(".meeting-settings");
      const gate = makeGate();
      h.settingsMeetingsPutGate = gate;
      await meetingSettings.locator('[data-meeting-toggle="true"]').click();
      await meetingSettings.locator("#meeting-api-key").fill(SECRET_MEETING);
      await meetingSettings.locator('[data-meeting-save="true"]').click();
      for (let i = 0; i < 100 && !gate.arrived; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(gate.arrived, true);
      await closeSettings(page);
      await switchWorkspace(page, "Alpha workspace");
      await openUnifiedAudioSettings(page, 1440, "en");
      await page.waitForFunction(
        () => document.querySelector(".meeting-banner")?.textContent?.length > 0,
      );
      gate.release();
      await page.waitForTimeout(200);
      assert.ok(
        normalizeText(await page.locator(".meeting-settings").innerText()).includes(
          normalizeText(T.meeting.statusOff),
        ),
      );
      assert.equal(
        await page
          .locator('.meeting-settings [data-meeting-toggle="true"]')
          .getAttribute("aria-checked"),
        "false",
      );
      assert.equal(h.meetingSettings.get(WID).enabled, false);
      assert.equal(h.meetingSettings.get(WID2).enabled, true);
      assert.equal(await page.locator(".meeting-settings #meeting-api-key").inputValue(), "");
      assert.deepEqual(nonResourceErrors(errors), []);
    } finally {
      await context.close();
    }
  }
  console.log("PASS settings-edge");
}

async function runPreflightDisclosures(browser) {
  const T = LOCALES.en;
  const cases = [
    ["404", T.meeting.deploymentDisabledEditor],
    ["disabled", T.meeting.workspaceDisabled],
    ["unconfigured", T.meeting.unconfiguredEditor],
    ["collaborative", T.meeting.collaborative],
    ["error", T.meeting.preflightError],
  ];
  for (const [mode, expected] of cases) {
    const h = createHarness({ meetingReady: false, preflightMode: mode });
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      const { panel } = await openMeetingMode(page, T);
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingBlocked === "true",
      );
      assert.ok(
        normalizeText(await panel.innerText()).includes(normalizeText(expected)),
        `preflight disclosure for ${mode}`,
      );
      assert.equal(await panel.locator('[data-meeting-participant-consent="true"]').count(), 0);
      assert.equal(await panel.locator('[data-meeting-upload="true"]').count(), 0);
      assert.equal(await panel.locator('[data-meeting-start="true"]').count(), 0);
      assert.equal(await page.evaluate(() => window.__meetingProbe.getUserMediaCalls), 0);
      await assertNoOverflow(page, `preflight ${mode}`);
      assert.deepEqual(nonResourceErrors(errors), []);
    } finally {
      await context.close();
    }
  }
  console.log("PASS preflight-disclosures");
}

async function runMicConsentAndRecovery(browser) {
  const T = LOCALES.en;
  const h = createHarness({ meetingReady: true });
  const { page, context, errors } = await openPage(browser, {
    width: 1440,
    height: 900,
    theme: "light",
    lang: "en",
    harness: h,
  });
  try {
    await openNoteUrl(page, h, NOTE_A);
    const { panel } = await openMeetingMode(page, T);
    await page.waitForFunction(
      () =>
        document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle" &&
        document.querySelector('[data-meeting-participant-consent="true"]'),
    );
    assert.equal(await page.evaluate(() => window.__meetingProbe.getUserMediaCalls), 0);
    assert.equal(
      await panel.locator('[data-meeting-participant-consent="true"]').isChecked(),
      false,
    );
    assert.equal(await panel.locator('[data-meeting-start="true"]').isDisabled(), true);
    assert.equal(await panel.locator('[data-meeting-upload="true"]').isDisabled(), true);
    // Denied microphone does not create a draft or leave tracks behind.
    await panel.locator('[data-meeting-participant-consent="true"]').check();
    await page.evaluate(() => {
      window.__meetingProbe.mode = "deny";
    });
    await panel.locator('[data-meeting-start="true"]').click();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle",
    );
    const denyError = panel.locator(".meeting-error[role='alert']");
    await denyError.waitFor();
    assert.equal(normalizeText(await denyError.innerText()), normalizeText(T.meeting.micDenied));
    assert.equal(h.requests.createMeeting.length, 0);
    // A synchronous start failure keeps the draft available for confirmed cancellation.
    await page.evaluate(() => {
      window.__meetingProbe.mode = "stub";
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
    const stopsBeforeStartFailure = await page.evaluate(() => window.__meetingProbe.stoppedTracks);
    await panel.locator('[data-meeting-start="true"]').click();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "upload_error",
    );
    const unsupportedError = panel.locator(".meeting-error[role='alert']");
    await unsupportedError.waitFor();
    assert.equal(
      normalizeText(await unsupportedError.innerText()),
      normalizeText(T.meeting.unsupported),
    );
    assert.ok(
      (await page.evaluate(() => window.__meetingProbe.stoppedTracks)) > stopsBeforeStartFailure,
    );
    await panel.locator("[data-meeting-cancel]").click();
    await panel.locator("[data-meeting-participant-consent]").check();
    assert.equal(h.requests.deleteMeeting.length, h.requests.createMeeting.length);
    await page.evaluate(() => {
      window.MediaRecorder = window.__meetingProbe.originalMediaRecorder;
      window.__meetingProbe.mode = "real";
    });
    h.verifyChrome = true;
    // Real fake-device recording: recording stops immediately when Stop is clicked.
    await panel.locator('[data-meeting-start="true"]').click();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "recording",
      null,
      { timeout: 8000 },
    );
    assert.equal(await page.evaluate(() => window.__meetingProbe.activeTracks), 1);
    await page.waitForTimeout(650);
    const timerBefore = normalizeText(
      await panel.locator('[data-meeting-timer="true"]').innerText(),
    );
    await page.waitForFunction(
      () => document.querySelector('[data-meeting-timer="true"]')?.textContent !== "00:00:00",
      null,
      { timeout: 3000 },
    );
    const timerAfter = normalizeText(
      await panel.locator('[data-meeting-timer="true"]').innerText(),
    );
    assert.notEqual(timerBefore, timerAfter);
    await panel.locator('[data-meeting-stop="true"]').click();
    assert.equal(await page.evaluate(() => window.__meetingProbe.activeTracks), 0);
    assert.ok((await page.evaluate(() => window.__meetingProbe.stoppedTracks)) >= 1);
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "sealed",
      null,
      { timeout: 12000 },
    );
    const create1 = h.requests.createMeeting[0].body;
    assert.equal(create1.diarize, true);
    assert.equal(create1.participant_consent, true);
    assert.equal(h.requests.createMeeting[0].idempotencyHeader, create1.idempotency_key);
    const recId = [...h.recordings.keys()][0];
    assert.equal(h.recordings.get(recId).format, "webm");
    h.verifyChrome = false;
    // Delete now at sealed stage calls both delete endpoints and resets.
    const deleteAudioBeforeSealed = h.requests.deleteAudio.length;
    const deleteMeetingBeforeSealed = h.requests.deleteMeeting.length;
    await panel.locator('[data-meeting-delete-now="true"]').click();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle",
    );
    assert.equal(h.requests.deleteAudio.length, deleteAudioBeforeSealed + 1);
    assert.equal(h.requests.deleteMeeting.length, deleteMeetingBeforeSealed + 1);
    assert.ok(normalizeText(await panel.innerText()).includes(normalizeText(T.meeting.deleted)));
    // Diarization false payload fidelity and Cancel stops tracks/cleans draft.
    await panel.locator('[data-meeting-participant-consent="true"]').check();
    await panel.locator('[data-meeting-diarize="true"]').uncheck();
    const createCountBeforeFalse = h.requests.createMeeting.length;
    await panel.locator('[data-meeting-start="true"]').click();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "recording",
      null,
      { timeout: 8000 },
    );
    assert.equal(h.requests.createMeeting.length, createCountBeforeFalse + 1);
    assert.equal(h.requests.createMeeting[createCountBeforeFalse].body.diarize, false);
    assert.equal(await page.evaluate(() => window.__meetingProbe.activeTracks), 1);
    await panel.locator('[data-meeting-cancel="true"]').click();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle",
    );
    assert.equal(await page.evaluate(() => window.__meetingProbe.activeTracks), 0);
    assert.equal(h.requests.deleteMeeting.length, deleteMeetingBeforeSealed + 2);
    // Navigation while recording stops every track; reopening recovers without microphone.
    await page.evaluate(() => {
      window.__meetingProbe.mode = "stub";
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
          const recorder = this;
          setTimeout(() => {
            const bytes = new Uint8Array(1024 * 1024 + 10000);
            bytes[0] = 0x1a;
            bytes[1] = 0x45;
            bytes[2] = 0xdf;
            bytes[3] = 0xa3;
            recorder.ondataavailable?.({ data: new Blob([bytes], { type: "audio/webm" }) });
          }, 50);
        }
        stop() {
          if (this.state === "inactive") return;
          this.state = "inactive";
          this.onstop?.();
        }
      };
    });
    await panel.locator('[data-meeting-participant-consent="true"]').check();
    const callsBeforeNav = await page.evaluate(() => window.__meetingProbe.getUserMediaCalls);
    await panel.locator('[data-meeting-start="true"]').click();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "recording",
      null,
      { timeout: 8000 },
    );
    const navigatingId = [...h.recordings.keys()].at(-1);
    for (let i = 0; i < 300; i++) {
      if (h.recordings.get(navigatingId)?.acked.size > 0) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(h.recordings.get(navigatingId)?.acked.size > 0, "some audio part acknowledged");
    await openSidebarNote(page, 1440, "Synthetic page B");
    assert.equal(await page.evaluate(() => window.__meetingProbe.activeTracks), 0);
    assert.ok(
      (await page.evaluate(() => window.__meetingProbe.getUserMediaCalls)) >= callsBeforeNav + 1,
    );
    const stoppedAtNav = await page.evaluate(() => window.__meetingProbe.stoppedTracks);
    await openSidebarNote(page, 1440, "Synthetic page A");
    const reopened = await openMeetingMode(page, T);
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "recovering",
      null,
      { timeout: 8000 },
    );
    await reopened.panel.locator('[data-meeting-recovery="true"]').waitFor();
    assert.equal(
      await page.evaluate(() => window.__meetingProbe.getUserMediaCalls),
      callsBeforeNav + 1,
      "recovery never restarts microphone",
    );
    assert.equal(await page.evaluate(() => window.__meetingProbe.activeTracks), 0);
    assert.equal(await page.evaluate(() => window.__meetingProbe.stoppedTracks), stoppedAtNav);
    await page.reload();
    await openMeetingMode(page, T);
    await page.locator("[data-meeting-finalize-recovery]").waitFor();
    assert.equal(await page.evaluate(() => window.__meetingProbe.getUserMediaCalls), 0);
    assert.equal(h.recordings.get(navigatingId).manifest_sha256, null);
    const finalizeRecovery = reopened.panel.locator('[data-meeting-finalize-recovery="true"]');
    await finalizeRecovery.waitFor();
    assert.equal(await finalizeRecovery.isEnabled(), true);
    await finalizeRecovery.click();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "sealed",
      null,
      { timeout: 8000 },
    );
    assert.equal(
      await reopened.panel.locator('[data-meeting-provider-consent="true"]').isChecked(),
      false,
    );
    await reopened.panel.locator('[data-meeting-delete-now="true"]').click();
    await page.waitForFunction(
      () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle",
    );
    await assertNoAudioStorage(page, [SECRET_MEETING, "회의 시작하겠습니다."]);
    assert.deepEqual(nonResourceErrors(errors), []);
    console.log("PASS mic-consent-recovery");
  } catch (error) {
    console.error("FAIL mic-consent-recovery", errors.slice(0, 5), error.stack);
    throw error;
  } finally {
    await context.close();
  }
}

async function runRetryCapsAndDelete(browser) {
  const T = LOCALES.en;
  // Transient part failure retries the exact same chunk from memory without losing order.
  {
    const h = createHarness({
      meetingReady: true,
      partFailures: [{ ordinal: 0, status: 503, detail: "meeting_storage_failed", times: 1 }],
    });
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      const panel = await completeFlowToReady(page, h, T, { size: 4096 });
      const attempts = h.requests.partPut.filter((item) => item.ordinal === 0);
      assert.equal(attempts.length, 2, "failed part retried once");
      assert.equal(attempts[1].sha256, attempts[0].sha256);
      assert.equal(attempts[1].bytes, attempts[0].bytes);
      assert.ok(
        normalizeText(await panel.locator(".meeting-transcript").innerText()).includes(
          "회의 시작하겠습니다.",
        ),
      );
      assert.deepEqual(nonResourceErrors(errors), []);
    } finally {
      await context.close();
    }
  }
  // Size cap rejects an oversized uploaded file before any draft is created.
  {
    const h = createHarness({
      meetingReady: true,
      preflightOverrides: {
        max_bytes: 5000,
        limits: {
          max_bytes: 5000,
          max_duration_ms: 120 * 60 * 1000,
          part_max_bytes: 1024 * 1024,
          max_parts: 8192,
        },
      },
    });
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      const { panel } = await openMeetingMode(page, T);
      await page.waitForFunction(
        () =>
          document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle" &&
          document.querySelector('[data-meeting-participant-consent="true"]'),
      );
      await panel.locator('[data-meeting-participant-consent="true"]').check();
      await uploadMeetingFile(page, panel, {
        name: "too-large.webm",
        mimeType: "audio/webm",
        buffer: audioBuffer(5001),
      });
      const alert = panel.locator(".meeting-error[role='alert']");
      await alert.waitFor();
      assert.equal(await alert.getAttribute("data-meeting-error-code"), "meeting_too_large");
      assert.equal(h.requests.createMeeting.length, 0);
      assert.equal(await page.evaluate(() => window.__meetingProbe.getUserMediaCalls), 0);
      assert.deepEqual(nonResourceErrors(errors), []);
    } finally {
      await context.close();
    }
  }
  // Verify the exact uploaded bytes, including the final event, with the Python parser.
  for (const cap of ["duration", "bytes"]) {
    const max_duration_ms = cap === "duration" ? 700 : 7200000;
    const max_bytes = cap === "bytes" ? 5000 : 40 * 1024 * 1024;
    const h = createHarness({
      meetingReady: true,
      preflightOverrides: {
        max_duration_ms,
        max_bytes,
        limits: {
          max_bytes,
          max_duration_ms,
          part_max_bytes: 1024 * 1024,
          max_parts: 8192,
        },
      },
    });
    h.verifyChrome = true;
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      const { panel } = await openMeetingMode(page, T);
      await page.waitForFunction(
        () =>
          document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle" &&
          document.querySelector('[data-meeting-participant-consent="true"]'),
      );
      await panel.locator('[data-meeting-participant-consent="true"]').check();
      await page.evaluate(() => {
        window.__meetingProbe.events = [];
        const start = MediaRecorder.prototype.start;
        MediaRecorder.prototype.start = function (...args) {
          this.addEventListener("dataavailable", (event) =>
            window.__meetingProbe.events.push(event.data),
          );
          return start.apply(this, args);
        };
      });
      await panel.locator('[data-meeting-start="true"]').click();
      await panel
        .locator("[data-meeting-warning]", { hasText: cap === "duration" ? "1-minute" : "MiB" })
        .waitFor({ timeout: 6000 });
      assert.equal(await page.evaluate(() => window.__meetingProbe.activeTracks), 0);
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "sealed",
        null,
        { timeout: 8000 },
      );
      assert.equal(
        await panel.locator('[data-meeting-provider-consent="true"]').isChecked(),
        false,
      );
      const emitted = await page.evaluate(async () =>
        Array.from(new Uint8Array(await new Blob(window.__meetingProbe.events).arrayBuffer())),
      );
      assert.deepEqual(
        Buffer.concat(h.requests.partPut.map((part) => part.buffer)),
        Buffer.from(emitted),
      );
      const [recording] = h.recordings.values();
      assert.ok(recording.total_bytes > 0 && recording.total_bytes < max_bytes);
      assert.ok(recording.duration_ms > 0 && recording.duration_ms <= max_duration_ms);
      assert.ok(h.requests.finalize[0].body.duration_ms < max_duration_ms);
      console.log("PASS complete Chrome stream within", cap, "cap");
      await panel.locator('[data-meeting-delete-now="true"]').click();
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle",
      );
      assert.deepEqual(nonResourceErrors(errors), []);
    } finally {
      await context.close();
    }
  }
  // Sustained backpressure stops early without losing already-buffered chunks.
  {
    const h = createHarness({ meetingReady: true });
    const gate = makeGate();
    h.partGate = { ordinal: 0, promise: gate.promise };
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      const { panel } = await openMeetingMode(page, T);
      await page.waitForFunction(
        () =>
          document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle" &&
          document.querySelector('[data-meeting-participant-consent="true"]'),
      );
      await page.evaluate(() => {
        window.__meetingProbe.mode = "stub";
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
            const recorder = this;
            setTimeout(() => {
              for (let index = 0; index < 4; index++) {
                const bytes = new Uint8Array(1024 * 1024);
                bytes[0] = 0x1a;
                bytes[1] = 0x45;
                bytes[2] = 0xdf;
                bytes[3] = 0xa3;
                recorder.ondataavailable?.({ data: new Blob([bytes], { type: "audio/webm" }) });
              }
            }, 40);
          }
          stop() {
            if (this.state === "inactive") return;
            this.state = "inactive";
            this.onstop?.();
          }
        };
      });
      await panel.locator('[data-meeting-participant-consent="true"]').check();
      await panel.locator('[data-meeting-start="true"]').click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-meeting-warning="true"]')
            ?.textContent?.includes("Recording stopped because uploads fell behind"),
        null,
        { timeout: 6000 },
      );
      assert.equal(await page.evaluate(() => window.__meetingProbe.activeTracks), 0);
      gate.release();
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "sealed",
        null,
        { timeout: 12000 },
      );
      const uploaded = h.requests.partPut;
      assert.deepEqual(
        uploaded.map((item) => item.ordinal).sort((a, b) => a - b),
        [0, 1, 2, 3],
      );
      for (const part of uploaded) {
        assert.equal(part.bytes, 1024 * 1024);
      }
      await panel.locator('[data-meeting-delete-now="true"]').click();
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle",
      );
      assert.deepEqual(nonResourceErrors(errors), []);
    } finally {
      await context.close();
    }
  }
  // Delete now while a part upload is in flight stops uploads and removes audio and draft.
  {
    const h = createHarness({ meetingReady: true });
    const gate = makeGate();
    h.partGate = { ordinal: 1, promise: gate.promise };
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      const { panel } = await openMeetingMode(page, T);
      await page.waitForFunction(
        () =>
          document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle" &&
          document.querySelector('[data-meeting-participant-consent="true"]'),
      );
      await panel.locator('[data-meeting-participant-consent="true"]').check();
      await uploadMeetingFile(page, panel, {
        name: "uploading.webm",
        mimeType: "audio/webm",
        buffer: audioBuffer(1024 * 1024 + 65536),
      });
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "uploading",
      );
      for (let i = 0; i < 100 && !h.requests.partPut.some((item) => item.ordinal === 1); i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(
        h.requests.partPut.some((item) => item.ordinal === 1),
        true,
      );
      await panel.locator('[data-meeting-delete-now="true"]').click();
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle",
      );
      assert.equal(h.requests.deleteAudio.length, 1);
      assert.equal(h.requests.deleteMeeting.length, 1);
      assert.equal(h.recordings.size, 0);
      assert.ok(normalizeText(await panel.innerText()).includes(normalizeText(T.meeting.deleted)));
      gate.release();
      await page.waitForTimeout(100);
      assert.deepEqual(nonResourceErrors(errors), []);
    } finally {
      await context.close();
    }
  }
  console.log("PASS retry-caps-delete");
}

async function startTinyUploadAndSeal(page, h, T, panel) {
  await page.waitForFunction(
    () =>
      document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle" &&
      document.querySelector('[data-meeting-participant-consent="true"]'),
  );
  await panel.locator('[data-meeting-participant-consent="true"]').check();
  await uploadMeetingFile(page, panel, {
    name: "tiny.webm",
    mimeType: "audio/webm",
    buffer: audioBuffer(512),
  });
  await page.waitForFunction(
    () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "sealed",
  );
}

async function runPollingStates(browser) {
  const T = LOCALES.en;
  // outcome_unknown warns, never auto-retries, and requires explicit retry confirmation.
  {
    const h = createHarness({
      meetingReady: true,
      pollStates: ["processing", "processing", "outcome_unknown"],
    });
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      const { panel } = await openMeetingMode(page, T);
      await startTinyUploadAndSeal(page, h, T, panel);
      await panel.locator('[data-meeting-provider-consent="true"]').check();
      const transcribeResponse = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname.endsWith("/transcribe") && res.request().method() === "POST",
      );
      await panel.locator('[data-meeting-transcribe="true"]').click();
      assert.equal((await transcribeResponse).status(), 202);
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "queued",
      );
      assert.equal(h.requests.transcribe.length, 1);
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "processing",
        null,
        { timeout: 4000 },
      );
      await page.waitForFunction(
        () =>
          document.querySelector(".meeting-recording")?.dataset.meetingPhase === "outcome_unknown",
        null,
        { timeout: 6000 },
      );
      const warning = panel.locator('[data-meeting-outcome-unknown="true"]');
      await warning.waitFor();
      assert.ok(
        normalizeText(await panel.innerText()).includes(
          normalizeText(T.meeting.outcomeUnknownWarning),
        ),
      );
      await page.waitForTimeout(900);
      assert.equal(h.requests.transcribe.length, 1, "outcome_unknown never auto-retries");
      assert.equal(
        await panel.locator('[data-meeting-retry-transcribe="true"]').isDisabled(),
        true,
      );
      assert.equal(await panel.locator('[data-meeting-retry-consent="true"]').isChecked(), false);
      h.pollStates = ["ready"];
      await panel.locator('[data-meeting-retry-consent="true"]').check();
      const retryResponse = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname.endsWith("/transcribe") && res.request().method() === "POST",
      );
      await panel.locator('[data-meeting-retry-transcribe="true"]').click();
      assert.equal((await retryResponse).status(), 202);
      assert.equal(h.requests.transcribe.length, 2);
      assert.equal(h.requests.transcribe[1].body.retry_uncertain, true);
      assert.equal(h.requests.transcribe[1].body.provider_consent, true);
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "ready",
        null,
        { timeout: 6000 },
      );
      assert.ok(
        normalizeText(await panel.locator(".meeting-transcript").innerText()).includes(
          "[00:00:05]",
        ),
      );
      assert.deepEqual(nonResourceErrors(errors), []);
    } finally {
      await context.close();
    }
  }
  for (const [state, expectedText] of [
    ["failed", T.meeting.failedMessage],
    ["cancelled", T.meeting.cancelledMessage],
    ["expired", T.meeting.expiredMessage],
  ]) {
    const h = createHarness({ meetingReady: true, pollStates: [state] });
    const { page, context, errors } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "dark",
      lang: "en",
      harness: h,
    });
    try {
      await openNoteUrl(page, h, NOTE_A);
      const { panel } = await openMeetingMode(page, T);
      await startTinyUploadAndSeal(page, h, T, panel);
      await panel.locator('[data-meeting-provider-consent="true"]').check();
      await panel.locator('[data-meeting-transcribe="true"]').click();
      await page.waitForFunction(
        (wanted) => document.querySelector(".meeting-recording")?.dataset.meetingPhase === wanted,
        state,
        { timeout: 6000 },
      );
      assert.ok(normalizeText(await panel.innerText()).includes(normalizeText(expectedText)));
      assert.equal(
        await panel.locator('[data-meeting-delete-now="true"]').count(),
        1,
        "delete now remains available on terminal states",
      );
      await panel.locator('[data-meeting-delete-now="true"]').click();
      await page.waitForFunction(
        () => document.querySelector(".meeting-recording")?.dataset.meetingPhase === "idle",
      );
      assert.equal(h.requests.deleteAudio.length, 1);
      assert.equal(h.requests.deleteMeeting.length, 1);
      assert.deepEqual(nonResourceErrors(errors), []);
    } finally {
      await context.close();
    }
  }
  console.log("PASS polling-states");
}

async function runLabelsConflictAndXss(browser) {
  const T = LOCALES.en;
  const h = createHarness({
    meetingReady: true,
    transcriptSegments: [
      {
        speaker_id: "0",
        start_ms: 5000,
        end_ms: 8000,
        text: "Hello [click](https://evil.invalid) <img src=x onerror=window.__xss=1> [[Secret]] **bold** `code`",
      },
      {
        speaker_id: "1",
        start_ms: 314000,
        end_ms: 317000,
        text: "Second line",
      },
    ],
    speakerLabels: {
      0: "Speaker 1",
      1: "**Evil** [x](https://evil.invalid)",
    },
  });
  const { page, context, errors } = await openPage(browser, {
    width: 1440,
    height: 900,
    theme: "light",
    lang: "en",
    harness: h,
  });
  try {
    await openNoteUrl(page, h, NOTE_A);
    const panel = await completeFlowToReady(page, h, T, { size: 1024 });
    const preview = panel.locator(".meeting-transcript");
    const previewText = normalizeText(await preview.innerText());
    assert.ok(previewText.includes("<img src=x onerror=window.__xss=1>"));
    assert.ok(previewText.includes("[[Secret]]"));
    assert.ok(previewText.includes("**Evil**"));
    assert.equal(await preview.locator("img, script, a").count(), 0);
    assert.equal(await page.evaluate(() => window.__xss), 0);
    // Client-side label validation blocks invalid labels before PATCH.
    const label0 = panel.locator('[data-meeting-label-input="0"]');
    await label0.fill("  bad  ");
    await panel.locator('[data-meeting-save-labels="true"]').click();
    const labelError = panel.locator('[data-meeting-label-error="true"]');
    await labelError.waitFor();
    assert.ok(
      normalizeText(await labelError.innerText()).includes(normalizeText(T.meeting.labelInvalid)),
    );
    assert.equal(h.requests.labels.length, 0);
    // Optimistic revision conflict preserves typed draft and retries with fresh revision.
    await label0.fill("Minji");
    assert.ok(normalizeText(await preview.innerText()).includes("Minji"));
    h.externalLabelBump = true;
    await panel.locator('[data-meeting-save-labels="true"]').click();
    await page.waitForFunction(() =>
      document
        .querySelector('[data-meeting-label-error="true"]')
        ?.textContent?.includes("Labels changed on another device or tab"),
    );
    assert.equal(await label0.inputValue(), "Minji");
    assert.ok(normalizeText(await preview.innerText()).includes("Minji"));
    assert.equal(h.requests.labels.length, 1);
    const firstRevision = h.requests.labels[0].body.revision;
    await panel.locator('[data-meeting-save-labels="true"]').click();
    await panel.locator(".meeting-success", { hasText: T.meeting.labelsSaved }).waitFor();
    assert.equal(h.requests.labels.length, 2);
    assert.equal(h.requests.labels[1].body.revision, firstRevision + 1);
    assert.equal(h.requests.labels[1].body.labels["0"], "Minji");
    assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), false);
    assert.equal(h.requests.notePut.length, 0);
    assert.equal(h.requests.adoptionPreview.length, 0);
    assert.equal(h.requests.adoptionCommit.length, 0);
    assert.equal(await preview.locator("img, script, a").count(), 0);
    assert.equal(await page.evaluate(() => window.__xss), 0);
    assert.deepEqual(nonResourceErrors(errors), []);
    console.log("PASS labels-conflict-xss");
  } catch (error) {
    console.error("FAIL labels-conflict-xss", errors.slice(0, 5), error.stack);
    throw error;
  } finally {
    await context.close();
  }
}

async function openAdoptionPage(browser, options = {}) {
  const lang = options.lang || "en";
  const T = LOCALES[lang];
  const h = createHarness({ meetingReady: true, ...(options.harness || {}) });
  const { page, context, errors } = await openPage(browser, {
    width: options.width || 1440,
    height: options.height || 900,
    theme: options.theme || "light",
    lang,
    harness: h,
  });
  await openNoteUrl(page, h, NOTE_A);
  const panel = await completeFlowToReady(page, h, T, { size: 512 });
  return { T, h, page, context, errors, panel };
}

async function runAdoptionCase(browser, name, options, run) {
  const opened = await openAdoptionPage(browser, options);
  try {
    await run(opened);
    assert.deepEqual(nonResourceErrors(opened.errors), []);
    console.log("PASS", name);
  } catch (error) {
    console.error("FAIL", name, opened.errors.slice(0, 5), error.stack);
    throw error;
  } finally {
    await opened.context.close();
  }
}

async function waitForAdoptionPreview(page, panel) {
  await panel
    .locator('.meeting-adopt-sheet[data-meeting-adopt-sheet-state="ready"]')
    .waitFor();
  const sheet = panel.locator(".meeting-adopt-sheet");
  const digest = await sheet
    .locator("[data-meeting-adopt-digest]")
    .getAttribute("data-meeting-adopt-digest");
  const audienceDigest = await sheet
    .locator("[data-meeting-adopt-audience]")
    .getAttribute("data-meeting-adopt-audience-digest");
  assert.match(digest || "", /^[0-9a-f]{64}$/);
  assert.match(audienceDigest || "", /^[0-9a-f]{64}$/);
  return { sheet, digest, audienceDigest };
}

async function assertPanelClearedAfterAdoptionLoss(page, panel, kind) {
  const text = normalizeText(await panel.innerText());
  assert.equal(text.includes("회의 시작하겠습니다."), false);
  assert.equal(await panel.locator("[data-meeting-transcript]").count(), 0);
  assert.equal(await panel.locator("[data-meeting-segment]").count(), 0);
  assert.equal(await panel.locator("[data-meeting-label-input]").count(), 0);
  assert.equal(await panel.locator("[data-meeting-provider-consent]").count(), 0);
  assert.equal(await panel.locator("[data-meeting-adopt-title]").count(), 0);
  assert.equal(await panel.locator("[data-meeting-adopt-sheet]").count(), 0);
  assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
  assert.equal(await panel.locator("[data-meeting-adopt-confirm-checkbox]").count(), 0);
  assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), true);
  assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), true);
  assert.equal(
    await panel.locator(".meeting-adopt").getAttribute("data-meeting-adopt-loss"),
    kind,
  );
  assert.equal(await panel.getAttribute("data-meeting-id"), "");
  assert.equal(await panel.getAttribute("data-meeting-state"), "");
  const consent = panel.locator('[data-meeting-participant-consent="true"]');
  await consent.waitFor();
  assert.equal(await consent.isChecked(), false);
  assert.equal(await panel.locator('[data-meeting-start="true"]').isDisabled(), true);
  assert.equal(await panel.locator('[data-meeting-upload="true"]').isDisabled(), true);
  await consent.check();
  assert.equal(await panel.locator('[data-meeting-upload="true"]').isDisabled(), false);
  assert.equal(await panel.locator('[data-meeting-start="true"]').isDisabled(), false);
  await consent.uncheck();
  assert.equal(await panel.locator('[data-meeting-start="true"]').isDisabled(), true);
  assert.equal(await panel.locator('[data-meeting-upload="true"]').isDisabled(), true);
  await assertNoOverflow(page, `adoption-loss-${kind}`);
}

async function sessionStorageUncertaintyEntries(page) {
  return page.evaluate(() =>
    Object.entries(sessionStorage)
      .filter(([key]) => key.startsWith("meeting-adoption-uncertain:"))
      .map(([key, value]) => ({ key, value })),
  );
}

async function runAdoptionAppendSuccess(browser) {
  await runAdoptionCase(browser, "adopt-append-success", {}, async ({ T, h, page, panel }) => {
    const rec = [...h.recordings.values()][0];
    const recordingRevision = rec.revision;
    const note = h.notes.get(NOTE_A);
    const noteRev = note.rev;
    const beforeBody = note.body;
    await toggleSource(page, T, true);
    const source = page.locator("#m3-source");
    await source.waitFor();
    assert.ok((await source.inputValue()).includes("First paragraph"));
    await panel.locator("[data-meeting-adopt-append]").click();
    const { sheet, digest, audienceDigest } = await waitForAdoptionPreview(page, panel);
    assert.equal(h.requests.adoptionPreview.length, 1);
    const previewReq = h.requests.adoptionPreview[0];
    assert.deepEqual(Object.keys(previewReq.body).sort(), [
      "expected_note_revision",
      "expected_recording_revision",
      "mode",
      "target_note_id",
    ]);
    assert.deepEqual(previewReq.body, {
      mode: "append",
      target_note_id: NOTE_A,
      expected_note_revision: noteRev,
      expected_recording_revision: recordingRevision,
    });
    assert.equal(Object.hasOwn(previewReq.body, "title"), false);
    assert.equal(previewReq.headers["x-csrf"], "synthetic-csrf");
    assert.match(previewReq.headers["content-type"], /^application\/json/);
    assert.equal(h.requests.adoptionCommit.length, 0);
    const sheetText = normalizeText(await sheet.innerText());
    assert.ok(sheetText.includes(digest));
    assert.ok(sheetText.includes(audienceDigest));
    assert.ok(
      sheetText.includes(
        normalizeText(
          T.meeting.adoptTargetAppend
            .replace("{{note}}", NOTE_A)
            .replace("{{revision}}", String(noteRev)),
        ),
      ),
    );
    assert.ok(
      sheetText.includes(
        normalizeText(
          T.meeting.adoptRecordingBinding
            .replace("{{recording}}", rec.id)
            .replace("{{revision}}", String(recordingRevision)),
        ),
      ),
    );
    assert.ok(sheetText.includes(normalizeText(T.meeting.adoptAudienceHeading)));
    assert.ok(
      sheetText.includes(
        normalizeText(T.meeting.adoptAudienceReaders.replace("{{count}}", "2")),
      ),
    );
    assert.ok(sheetText.includes(normalizeText(T.meeting.adoptAudienceWorkspaceWarning)));
    assert.ok(sheetText.includes(normalizeText(T.meeting.adoptMcpDelegationNote)));
    assert.ok(sheetText.includes(normalizeText(T.meeting.adoptWarningGrants)));
    assert.ok(sheetText.includes("회의 시작하겠습니다."));
    assert.equal(
      await sheet.locator('[data-meeting-adopt-warning="has_grants"]').count(),
      1,
    );
    const audience = sheet.locator("[data-meeting-adopt-audience]");
    assert.equal(await audience.getAttribute("data-meeting-adopt-target-readers"), "2");
    assert.equal(await audience.getAttribute("data-meeting-adopt-restricted"), "true");
    assert.equal(await audience.getAttribute("data-meeting-adopt-public-read"), "false");
    assert.equal(await audience.getAttribute("data-meeting-adopt-share-links"), "false");
    assert.equal(await audience.getAttribute("data-meeting-adopt-direct-shares"), "false");
    assert.equal(await audience.getAttribute("data-meeting-adopt-collaborative"), "false");
    const checkbox = sheet.locator("[data-meeting-adopt-confirm-checkbox]");
    const confirm = sheet.locator("[data-meeting-adopt-confirm]");
    assert.equal(await checkbox.isChecked(), false);
    assert.equal(await confirm.isDisabled(), true);
    await checkbox.check();
    assert.equal(await confirm.isDisabled(), false);
    const commitPromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/adopt") && res.request().method() === "POST",
    );
    await confirm.click();
    assert.equal((await commitPromise).status(), 200);
    await panel
      .locator("[data-meeting-adopt-status]")
      .filter({ hasText: T.meeting.adoptedAppend })
      .waitFor();
    assert.equal(h.requests.adoptionCommit.length, 1);
    const commitReq = h.requests.adoptionCommit[0];
    assert.deepEqual(Object.keys(commitReq.body).sort(), [
      "expected_note_revision",
      "expected_recording_revision",
      "human_confirmed",
      "mode",
      "proposal_digest",
      "target_note_id",
    ]);
    assert.deepEqual(commitReq.body, {
      mode: "append",
      target_note_id: NOTE_A,
      expected_note_revision: noteRev,
      expected_recording_revision: recordingRevision,
      proposal_digest: digest,
      human_confirmed: true,
    });
    assert.equal(Object.hasOwn(commitReq.body, "title"), false);
    assert.equal(commitReq.headers["x-csrf"], "synthetic-csrf");
    assert.equal(await panel.locator(".meeting-adopt-sheet").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-confirm-checkbox]").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), true);
    assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), true);
    assert.equal(h.notes.get(NOTE_A).rev, noteRev + 1);
    assert.ok(h.notes.get(NOTE_A).body.startsWith(beforeBody));
    assert.ok(h.notes.get(NOTE_A).body.includes("회의 시작하겠습니다."));
    assert.equal(h.requests.notePut.length + h.requests.notePost.length, 0);
    await page.waitForFunction(
      () => document.querySelector("#m3-source")?.value.includes("회의 시작하겠습니다."),
    );
    assert.ok((await source.inputValue()).includes("회의 시작하겠습니다."));
    assert.equal(await panel.locator("[data-meeting-adopt-refresh-warning]").count(), 0);
    await page.locator("#note-title").fill("Updated after adoption");
    const savePromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname === `/api/notes/${NOTE_A}` &&
        res.request().method() === "PUT",
    );
    await page.locator("button.save").click();
    assert.equal((await savePromise).status(), 200);
    assert.equal(h.requests.notePut.length, 1);
    assert.equal(h.requests.notePut[0].body.rev, noteRev + 1);
    assert.equal(h.requests.notePut[0].body.title, "Updated after adoption");
    assert.ok(h.requests.notePut[0].body.body.includes("회의 시작하겠습니다."));
    assert.equal(h.notes.get(NOTE_A).rev, noteRev + 2);
    await assertNoOverflow(page, "adopt-append-success");
  });
}

async function runAdoptionCreateSuccess(browser) {
  await runAdoptionCase(browser, "adopt-create-success", {}, async ({ T, h, page, panel }) => {
    const rec = [...h.recordings.values()][0];
    const recordingRevision = rec.revision;
    const titleInput = panel.locator("[data-meeting-adopt-title]");
    assert.equal(await titleInput.inputValue(), T.meeting.newNoteTitle);
    await titleInput.fill("Bad/Title");
    await panel.locator("[data-meeting-adopt-create]").click();
    await panel.locator('[data-meeting-adopt-error="true"]').waitFor();
    assert.ok(
      normalizeText(await panel.locator('[data-meeting-adopt-error="true"]').innerText()).includes(
        normalizeText(T.meeting.adoptTitleInvalid),
      ),
    );
    assert.equal(h.requests.adoptionPreview.length, 0);
    await titleInput.fill("Synthetic minutes");
    await panel.locator("[data-meeting-adopt-create]").click();
    const { sheet, digest, audienceDigest } = await waitForAdoptionPreview(page, panel);
    assert.equal(h.requests.adoptionPreview.length, 1);
    const previewReq = h.requests.adoptionPreview[0];
    assert.deepEqual(Object.keys(previewReq.body).sort(), [
      "expected_recording_revision",
      "mode",
      "title",
    ]);
    assert.deepEqual(previewReq.body, {
      mode: "create",
      title: "Synthetic minutes",
      expected_recording_revision: recordingRevision,
    });
    assert.equal(Object.hasOwn(previewReq.body, "target_note_id"), false);
    assert.equal(Object.hasOwn(previewReq.body, "expected_note_revision"), false);
    assert.equal(previewReq.headers["x-csrf"], "synthetic-csrf");
    const sheetText = normalizeText(await sheet.innerText());
    assert.ok(sheetText.includes(digest));
    assert.ok(sheetText.includes(audienceDigest));
    assert.ok(
      sheetText.includes(
        normalizeText(T.meeting.adoptTargetCreate.replace("{{title}}", "Synthetic minutes")),
      ),
    );
    assert.ok(sheetText.includes(normalizeText(T.meeting.adoptAudienceWorkspaceWarning)));
    assert.ok(sheetText.includes(normalizeText(T.meeting.adoptMcpDelegationNote)));
    assert.equal(await sheet.locator("[data-meeting-adopt-markdown]").getAttribute("data-meeting-adopt-markdown"), "true");
    assert.ok(sheetText.includes("회의 시작하겠습니다."));
    assert.equal(h.requests.adoptionCommit.length, 0);
    const checkbox = sheet.locator("[data-meeting-adopt-confirm-checkbox]");
    const confirm = sheet.locator("[data-meeting-adopt-confirm]");
    assert.equal(await confirm.isDisabled(), true);
    await checkbox.check();
    assert.equal(await confirm.isDisabled(), false);
    const commitPromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/adopt") && res.request().method() === "POST",
    );
    await confirm.click();
    assert.equal((await commitPromise).status(), 200);
    await panel
      .locator("[data-meeting-adopt-status]")
      .filter({ hasText: T.meeting.adoptedCreate })
      .waitFor();
    assert.equal(h.requests.adoptionCommit.length, 1);
    const commitReq = h.requests.adoptionCommit[0];
    assert.deepEqual(Object.keys(commitReq.body).sort(), [
      "expected_recording_revision",
      "human_confirmed",
      "mode",
      "proposal_digest",
      "title",
    ]);
    assert.deepEqual(commitReq.body, {
      mode: "create",
      title: "Synthetic minutes",
      expected_recording_revision: recordingRevision,
      proposal_digest: digest,
      human_confirmed: true,
    });
    assert.equal(Object.hasOwn(commitReq.body, "target_note_id"), false);
    assert.equal(Object.hasOwn(commitReq.body, "expected_note_revision"), false);
    assert.equal(commitReq.headers["x-csrf"], "synthetic-csrf");
    assert.equal(await panel.locator(".meeting-adopt-sheet").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
    const created = [...h.notes.values()].find((note) => note.title === "Synthetic minutes");
    assert.ok(created);
    assert.equal(created.rev, 1);
    assert.equal(created.restricted, true);
    assert.ok(created.body.includes("회의 시작하겠습니다."));
    assert.equal(h.requests.notePut.length + h.requests.notePost.length, 0);
    await assertNoOverflow(page, "adopt-create-success");
  });
}

async function runAdoptionContradictoryFlags(browser) {
  for (const [label, override, warningKey] of [
    ["public", { public_read: true }, "adoptWarningPublicRead"],
    ["collaborative", { collaborative: true }, "adoptWarningCollaborative"],
  ]) {
    await runAdoptionCase(
      browser,
      `adopt-contradictory-${label}`,
      { harness: { adoptionPreviewOverride: override } },
      async ({ T, h, page, panel }) => {
        await panel.locator("[data-meeting-adopt-append]").click();
        const { sheet } = await waitForAdoptionPreview(page, panel);
        const text = normalizeText(await sheet.innerText());
        assert.ok(text.includes(normalizeText(T.meeting[warningKey])));
        assert.equal(
          await sheet.locator('[data-meeting-adopt-contradictory="true"]').count(),
          1,
        );
        assert.ok(
          text.includes(normalizeText(T.meeting.adoptContradictoryPreview)),
        );
        assert.equal(
          await sheet.locator("[data-meeting-adopt-audience]").getAttribute(
            label === "public" ? "data-meeting-adopt-public-read" : "data-meeting-adopt-collaborative",
          ),
          "true",
        );
        assert.equal(
          await sheet.locator("[data-meeting-adopt-confirm-checkbox]").isDisabled(),
          true,
        );
        assert.equal(await sheet.locator("[data-meeting-adopt-confirm]").isDisabled(), true);
        await sheet.locator("[data-meeting-adopt-confirm]").dispatchEvent("click");
        assert.equal(h.requests.adoptionCommit.length, 0);
        await assertNoOverflow(page, `adopt-contradictory-${label}`);
      },
    );
  }
}

async function runAdoptionResponseMismatch(browser) {
  await runAdoptionCase(
    browser,
    "adopt-create-title-mismatch",
    { harness: { adoptionPreviewOverride: { title: "Different returned title" } } },
    async ({ T, h, panel }) => {
      await panel.locator("[data-meeting-adopt-create]").click();
      const error = panel.locator('[data-meeting-adopt-error="true"]');
      await error.waitFor();
      assert.ok(
        normalizeText(await error.innerText()).includes(
          normalizeText(T.meeting.adoptUnreadable),
        ),
      );
      assert.equal(
        await error.getAttribute("data-meeting-adopt-code"),
        "meeting_adoption_response_unreadable",
      );
      assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
      assert.equal(await panel.locator("[data-meeting-adopt-confirm-checkbox]").count(), 0);
      assert.equal(await panel.locator("[data-meeting-adopt-confirm]").count(), 0);
      assert.equal(h.requests.adoptionCommit.length, 0);
    },
  );
}

async function runAdoptionAudienceWarnings(browser) {
  await runAdoptionCase(
    browser,
    "adopt-audience-warnings",
    {
      harness: {
        adoptionPreviewOverride: {
          public_read: true,
          has_share_links: true,
          has_direct_shares: true,
          restricted: false,
          target_readers: 6,
        },
      },
    },
    async ({ T, h, page, panel }) => {
      await panel.locator("[data-meeting-adopt-append]").click();
      const { sheet } = await waitForAdoptionPreview(page, panel);
      const text = normalizeText(await sheet.innerText());
      for (const warning of [
        T.meeting.adoptWarningPublicRead,
        T.meeting.adoptWarningShareLinks,
        T.meeting.adoptWarningDirectShares,
        T.meeting.adoptWarningGrants,
        T.meeting.adoptWarningNotRestricted,
        T.meeting.adoptWarningBroad,
      ]) {
        assert.ok(text.includes(normalizeText(warning)), `missing warning: ${warning}`);
      }
      for (const flag of [
        "public_read",
        "has_share_links",
        "has_direct_shares",
        "not_restricted",
        "has_grants",
      ]) {
        assert.equal(
          await sheet.locator(`[data-meeting-adopt-warning="${flag}"]`).count(),
          1,
          `warning flag ${flag}`,
        );
      }
      assert.equal(
        await sheet.locator('[data-meeting-adopt-broad-warning="true"]').count(),
        1,
      );
      assert.equal(
        await sheet.locator('[data-meeting-adopt-contradictory="true"]').count(),
        1,
      );
      assert.equal(
        await sheet.locator("[data-meeting-adopt-audience]").getAttribute("data-meeting-adopt-target-readers"),
        "6",
      );
      assert.equal(
        await sheet.locator("[data-meeting-adopt-audience]").getAttribute("data-meeting-adopt-public-read"),
        "true",
      );
      assert.equal(await sheet.locator("[data-meeting-adopt-confirm-checkbox]").isChecked(), false);
      assert.equal(await sheet.locator("[data-meeting-adopt-confirm-checkbox]").isDisabled(), true);
      assert.equal(await sheet.locator("[data-meeting-adopt-confirm]").isDisabled(), true);
      assert.equal(h.requests.adoptionCommit.length, 0);
      await assertNoOverflow(page, "adopt-audience-warnings");
    },
  );
}

async function runAdoptionFailClosed(browser) {
  await runAdoptionCase(browser, "adopt-404-disabled", {}, async ({ T, h, page, panel }) => {
    assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), false);
    assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), false);
    h.adoptionPreviewError = { status: 404, detail: "meetings_disabled" };
    await panel.locator("[data-meeting-adopt-append]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.waitFor();
    assert.ok(normalizeText(await error.innerText()).includes(normalizeText(T.meeting.adoptDisabled404)));
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "meetings_disabled");
    assert.equal(
      await panel.locator(".meeting-adopt").getAttribute("data-meeting-adopt-unavailable"),
      "true",
    );
    assert.equal(await panel.locator(".meeting-adopt-sheet").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), true);
    assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), true);
    assert.equal(h.requests.adoptionCommit.length, 0);
    assert.equal(h.requests.notePut.length + h.requests.notePost.length, 0);
    await assertNoOverflow(page, "adopt-404-disabled");
  });

  await runAdoptionCase(
    browser,
    "adopt-mcp-delegation-fail-closed",
    { harness: { mcpDelegation: true } },
    async ({ T, h, page, panel }) => {
      await panel.locator("[data-meeting-adopt-append]").click();
      const error = panel.locator('[data-meeting-adopt-error="true"]');
      await error.waitFor();
      assert.ok(normalizeText(await error.innerText()).includes(normalizeText(T.meeting.adoptBlockedAudience)));
      assert.equal(await error.getAttribute("data-meeting-adopt-code"), "audience_too_broad");
      assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
      assert.equal(await panel.locator("[data-meeting-adopt-confirm]").count(), 0);
      assert.equal(h.requests.adoptionCommit.length, 0);
      assert.equal(
        await panel.locator(".meeting-adopt").getAttribute("data-meeting-adopt-unavailable"),
        "false",
      );
      const createPromise = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname.endsWith("/adopt/preview") &&
          res.request().method() === "POST",
      );
      await panel.locator("[data-meeting-adopt-create]").click();
      assert.equal((await createPromise).status(), 409);
      await page.waitForFunction(
        (wanted) => document.querySelector('[data-meeting-adopt-error="true"]')?.textContent?.includes(wanted),
        normalizeText(T.meeting.adoptBlockedAudience).slice(0, 24),
      );
      assert.equal(h.requests.adoptionPreview.length, 2);
      assert.equal(h.requests.adoptionCommit.length, 0);
      assert.equal(h.requests.notePut.length + h.requests.notePost.length, 0);
    },
  );

  await runAdoptionCase(browser, "adopt-collaboration-fail-closed", {}, async ({ T, h, panel }) => {
    h.collaborative.add(NOTE_A);
    await panel.locator("[data-meeting-adopt-append]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.waitFor();
    assert.ok(
      normalizeText(await error.innerText()).includes(
        normalizeText(T.meeting.adoptBlockedCollaboration),
      ),
    );
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "collaboration_required");
    assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-confirm]").count(), 0);
    assert.equal(h.requests.adoptionCommit.length, 0);
    assert.equal(h.requests.notePut.length + h.requests.notePost.length, 0);
  });

  await runAdoptionCase(browser, "adopt-stale-audience", {}, async ({ T, h, page, panel }) => {
    const rec = [...h.recordings.values()][0];
    const recordingRevision = rec.revision;
    const note = h.notes.get(NOTE_A);
    const noteRev = note.rev;
    const beforeBody = note.body;
    await panel.locator("[data-meeting-adopt-append]").click();
    const first = await waitForAdoptionPreview(page, panel);
    assert.equal(h.requests.adoptionPreview.length, 1);
    h.adoptionAudienceSalt = "audience-drift-after-preview";
    await first.sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    const stalePromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/adopt") && res.request().method() === "POST",
    );
    await first.sheet.locator("[data-meeting-adopt-confirm]").click();
    assert.equal((await stalePromise).status(), 409);
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.adoptStale }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "adoption_precondition_stale");
    assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-confirm-checkbox]").count(), 0);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
    await page.waitForTimeout(200);
    assert.equal(h.requests.adoptionPreview.length, 1);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.notes.get(NOTE_A).rev, noteRev);
    assert.equal(h.notes.get(NOTE_A).body, beforeBody);
    await panel.locator("[data-meeting-adopt-append]").click();
    const second = await waitForAdoptionPreview(page, panel);
    assert.notEqual(second.digest, first.digest);
    assert.equal(h.requests.adoptionPreview.length, 2);
    const checkbox = second.sheet.locator("[data-meeting-adopt-confirm-checkbox]");
    assert.equal(await checkbox.isChecked(), false);
    assert.equal(await second.sheet.locator("[data-meeting-adopt-confirm]").isDisabled(), true);
    await checkbox.check();
    const commitPromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/adopt") && res.request().method() === "POST",
    );
    await second.sheet.locator("[data-meeting-adopt-confirm]").click();
    assert.equal((await commitPromise).status(), 200);
    await panel
      .locator("[data-meeting-adopt-status]")
      .filter({ hasText: T.meeting.adoptedAppend })
      .waitFor();
    assert.equal(h.requests.adoptionCommit.length, 2);
    const freshReq = h.requests.adoptionCommit[1];
    assert.equal(freshReq.body.mode, "append");
    assert.equal(freshReq.body.target_note_id, NOTE_A);
    assert.equal(freshReq.body.expected_note_revision, noteRev);
    assert.equal(freshReq.body.expected_recording_revision, recordingRevision);
    assert.equal(freshReq.body.proposal_digest, second.digest);
    assert.equal(freshReq.body.human_confirmed, true);
    assert.equal(Object.hasOwn(freshReq.body, "title"), false);
    assert.equal(h.notes.get(NOTE_A).rev, noteRev + 1);
    assert.ok(h.notes.get(NOTE_A).body.includes("회의 시작하겠습니다."));
  });

  await runAdoptionCase(browser, "adopt-stale-recording-revision", {}, async ({ T, h, page, panel }) => {
    const rec = [...h.recordings.values()][0];
    const note = h.notes.get(NOTE_A);
    const noteRev = note.rev;
    const recordingRev = rec.revision;
    const beforeBody = note.body;
    await panel.locator("[data-meeting-adopt-append]").click();
    const first = await waitForAdoptionPreview(page, panel);
    rec.revision += 1;
    await first.sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    const stalePromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/adopt") && res.request().method() === "POST",
    );
    await first.sheet.locator("[data-meeting-adopt-confirm]").click();
    assert.equal((await stalePromise).status(), 409);
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.adoptStale }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "meeting_revision_conflict");
    assert.equal(h.notes.get(NOTE_A).body, beforeBody);
    assert.equal(h.requests.adoptionPreview.length, 1);
    assert.equal(h.requests.adoptionCommit.length, 1);
    await panel.locator("[data-meeting-adopt-append]").click();
    const second = await waitForAdoptionPreview(page, panel);
    assert.equal(h.requests.adoptionPreview.length, 2);
    assert.equal(h.requests.adoptionPreview[1].body.expected_note_revision, noteRev);
    assert.equal(
      h.requests.adoptionPreview[1].body.expected_recording_revision,
      recordingRev + 1,
    );
    await second.sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    const commitPromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/adopt") && res.request().method() === "POST",
    );
    await second.sheet.locator("[data-meeting-adopt-confirm]").click();
    assert.equal((await commitPromise).status(), 200);
    await panel
      .locator("[data-meeting-adopt-status]")
      .filter({ hasText: T.meeting.adoptedAppend })
      .waitFor();
    assert.equal(h.requests.adoptionCommit.length, 2);
    assert.equal(h.requests.adoptionCommit[1].body.expected_note_revision, noteRev);
    assert.equal(
      h.requests.adoptionCommit[1].body.expected_recording_revision,
      recordingRev + 1,
    );
    assert.equal(h.requests.adoptionCommit[1].body.proposal_digest, second.digest);
    assert.equal(h.notes.get(NOTE_A).rev, noteRev + 1);
  });

  await runAdoptionCase(browser, "adopt-403-clears-preview", {}, async ({ T, h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-title]").fill("Sensitive custom title");
    await panel.locator("[data-meeting-adopt-append]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    assert.equal(await sheet.locator("[data-meeting-adopt-markdown]").count(), 1);
    const note = h.notes.get(NOTE_A);
    const noteRev = note.rev;
    const beforeBody = note.body;
    h.adoptionCommitError = { status: 403, detail: "adoption_access_denied" };
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.adoptAccessDenied }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "adoption_access_denied");
    await assertPanelClearedAfterAdoptionLoss(page, panel, "access");
    assert.equal(
      normalizeText(await panel.innerText()).includes("Sensitive custom title"),
      false,
    );
    assert.equal(await panel.locator("[data-meeting-adopt-confirm]").count(), 0);
    assert.equal(h.requests.adoptionCommit.length, 1);
    await page.waitForTimeout(200);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.notes.get(NOTE_A).rev, noteRev);
    assert.equal(h.notes.get(NOTE_A).body, beforeBody);
  });

  await runAdoptionCase(browser, "adopt-403-preview-clears-panel", {}, async ({ T, h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-title]").fill("Sensitive preview title");
    h.adoptionPreviewError = { status: 403, detail: "adoption_access_denied" };
    await panel.locator("[data-meeting-adopt-create]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.adoptAccessDenied }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "adoption_access_denied");
    await assertPanelClearedAfterAdoptionLoss(page, panel, "access");
    assert.equal(
      normalizeText(await panel.innerText()).includes("Sensitive preview title"),
      false,
    );
    assert.equal(h.requests.adoptionCommit.length, 0);
  });

  await runAdoptionCase(browser, "adopt-404-missing-preview-clears-panel", {}, async ({ T, h, page, panel }) => {
    h.adoptionPreviewError = {
      status: 404,
      detail: "Meeting not found or outside permitted scope",
    };
    await panel.locator("[data-meeting-adopt-append]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.notFound }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "meeting_not_found");
    await assertPanelClearedAfterAdoptionLoss(page, panel, "missing");
    assert.equal(h.requests.adoptionCommit.length, 0);
  });

  await runAdoptionCase(browser, "adopt-404-missing-commit-clears-panel", {}, async ({ T, h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-title]").fill("Sensitive missing title");
    await panel.locator("[data-meeting-adopt-create]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    h.adoptionCommitError = {
      status: 404,
      detail: "Meeting not found or outside permitted scope",
    };
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.notFound }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "meeting_not_found");
    await assertPanelClearedAfterAdoptionLoss(page, panel, "missing");
    assert.equal(
      normalizeText(await panel.innerText()).includes("Sensitive missing title"),
      false,
    );
    assert.equal(h.requests.adoptionCommit.length, 1);
  });

  await runAdoptionCase(browser, "adopt-410-preview-clears-panel", {}, async ({ T, h, page, panel }) => {
    h.adoptionPreviewError = { status: 410, detail: "meeting_draft_expired" };
    await panel.locator("[data-meeting-adopt-append]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.adoptExpired }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "meeting_draft_expired");
    await assertPanelClearedAfterAdoptionLoss(page, panel, "expired");
    assert.equal(
      await panel.locator(".meeting-adopt").getAttribute("data-meeting-adopt-expired"),
      "true",
    );
    assert.equal(h.requests.adoptionCommit.length, 0);
  });

  await runAdoptionCase(browser, "adopt-initial-note-get-404-clears-panel", {}, async ({ T, h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-title]").fill("Sensitive initial title");
    h.nextNoteGetError = {
      noteId: NOTE_A,
      status: 404,
      detail: "Note not found or outside permitted scope",
    };
    await panel.locator("[data-meeting-adopt-append]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.noteUnavailable }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "note_unavailable");
    await assertPanelClearedAfterAdoptionLoss(page, panel, "missing");
    assert.equal(
      normalizeText(await panel.innerText()).includes("Sensitive initial title"),
      false,
    );
    assert.equal(h.requests.adoptionPreview.length, 0);
    assert.equal(h.requests.adoptionCommit.length, 0);
  });

  await runAdoptionCase(browser, "adopt-status-get-404-after-revision-409", {}, async ({ T, h, page, panel }) => {
    const rec = [...h.recordings.values()][0];
    const note = h.notes.get(NOTE_A);
    const noteRev = note.rev;
    const beforeBody = note.body;
    await panel.locator("[data-meeting-adopt-append]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    rec.revision += 1;
    h.nextMeetingStatusGetError = {
      status: 404,
      detail: "Meeting not found or outside permitted scope",
    };
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.notFound }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "meeting_not_found");
    await assertPanelClearedAfterAdoptionLoss(page, panel, "missing");
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
    assert.equal(h.notes.get(NOTE_A).rev, noteRev);
    assert.equal(h.notes.get(NOTE_A).body, beforeBody);
  });

  await runAdoptionCase(browser, "adopt-status-get-404-after-ack", {}, async ({ T, h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-create]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    h.adoptionCommitError = { status: 500, detail: "meeting_commit_uncertain" };
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    const uncertain = panel.locator('[data-meeting-adopt-uncertain="true"]');
    await uncertain.waitFor();
    assert.ok((await sessionStorageUncertaintyEntries(page)).length >= 1);
    h.nextMeetingStatusGetError = {
      status: 404,
      detail: "Meeting not found or outside permitted scope",
    };
    await uncertain.locator("[data-meeting-adopt-recheck]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.notFound }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "meeting_not_found");
    await assertPanelClearedAfterAdoptionLoss(page, panel, "missing");
    assert.equal((await sessionStorageUncertaintyEntries(page)).length, 0);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
  });

  for (const scenario of [
    {
      name: "adopt-post-append-refresh-403-preserves-success",
      status: 403,
      detail: "adoption_access_denied",
      loss: "access",
      code: "note_reload_forbidden",
    },
    {
      name: "adopt-post-append-refresh-404-preserves-success",
      status: 404,
      detail: "Note not found or outside permitted scope",
      loss: "missing",
      code: "note_reload_not_found",
    },
    {
      name: "adopt-post-append-refresh-410-preserves-success",
      status: 410,
      detail: "Note draft expired",
      loss: "expired",
      code: "note_reload_gone",
    },
  ]) {
    await runAdoptionCase(browser, scenario.name, {}, async ({ T, h, page, panel }) => {
      const note = h.notes.get(NOTE_A);
      const noteRev = note.rev;
      await panel.locator("[data-meeting-adopt-append]").click();
      const { sheet } = await waitForAdoptionPreview(page, panel);
      await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
      h.nextNoteGetError = {
        noteId: NOTE_A,
        status: scenario.status,
        detail: scenario.detail,
      };
      await sheet.locator("[data-meeting-adopt-confirm]").click();
      const error = panel.locator('[data-meeting-adopt-error="true"]');
      await error.filter({ hasText: T.meeting.adoptNoteReloadFailed }).waitFor();
      assert.equal(await error.getAttribute("data-meeting-adopt-code"), scenario.code);
      await assertPanelClearedAfterAdoptionLoss(page, panel, scenario.loss);
      const result = panel.locator('[data-meeting-adopt-result="true"]');
      await result.waitFor();
      assert.equal(await result.getAttribute("data-meeting-adopt-outcome"), "append");
      assert.ok(
        normalizeText(await result.innerText()).includes(normalizeText(T.meeting.adoptedAppend)),
      );
      assert.equal(await panel.locator("[data-meeting-adopt-refresh-warning]").count(), 0);
      const panelText = normalizeText(await panel.innerText());
      assert.ok(panelText.includes(normalizeText(T.meeting.adoptNoteReloadFailed)));
      assert.ok(panelText.includes(normalizeText(T.meeting.adoptedAppend)));
      assert.equal(panelText.includes(normalizeText(T.meeting.adoptAccessDenied)), false);
      assert.equal(panelText.includes(normalizeText(T.meeting.notFound)), false);
      assert.equal(panelText.includes(normalizeText(T.meeting.adoptExpired)), false);
      assert.equal(panelText.includes(normalizeText(T.meeting.adoptRecoveryRequired)), false);
      assert.equal(h.requests.adoptionCommit.length, 1);
      assert.equal(h.notes.get(NOTE_A).rev, noteRev + 1);
      assert.ok(h.notes.get(NOTE_A).body.includes("회의 시작하겠습니다."));
      assert.equal(h.requests.notePut.length + h.requests.notePost.length, 0);
    });
  }

  await runAdoptionCase(browser, "adopt-409-policy-changed", {}, async ({ T, h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-create]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    h.adoptionCommitError = { status: 409, detail: "Access changed; retry request" };
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    const uncertain = panel.locator('[data-meeting-adopt-uncertain="true"]');
    await uncertain.waitFor();
    const text = normalizeText(await uncertain.innerText());
    assert.ok(text.includes(normalizeText(T.meeting.adoptUncertainCreate)));
    assert.equal(text.includes(normalizeText(T.meeting.adoptPolicyChanged)), false);
    assert.equal(text.toLowerCase().includes("nothing was saved"), false);
    assert.equal(await uncertain.getAttribute("data-meeting-adopt-code"), "access_changed");
    assert.equal(await uncertain.getAttribute("data-meeting-adopt-uncertain-mode"), "create");
    assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), true);
    assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), true);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
    await page.waitForTimeout(300);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
    await panel.locator("[data-meeting-adopt-create]").dispatchEvent("click");
    await page.waitForTimeout(150);
    assert.equal(h.requests.adoptionPreview.length, 1);
    assert.equal(h.requests.adoptionCommit.length, 1);
    const markerEntries = await sessionStorageUncertaintyEntries(page);
    assert.equal(markerEntries.length, 1);
    assert.ok(markerEntries[0].key.includes(":create"));
    assert.ok(markerEntries[0].value.includes('"mode":"create"'));
    await uncertain.locator("[data-meeting-adopt-recheck]").click();
    await page.waitForFunction(
      () => !document.querySelector('[data-meeting-adopt-create]')?.disabled,
    );
    assert.equal((await sessionStorageUncertaintyEntries(page)).length, 0);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
  });

  await runAdoptionCase(browser, "adopt-409-precondition-stale-injected", {}, async ({ T, h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-append]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    h.adoptionCommitError = { status: 409, detail: "adoption_precondition_stale" };
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.adoptStale }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "adoption_precondition_stale");
    assert.equal(await panel.locator("[data-meeting-adopt-confirm-checkbox]").count(), 0);
  });

  await runAdoptionCase(browser, "adopt-500-commit-failed", {}, async ({ T, h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-append]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    h.adoptionCommitError = { status: 500, detail: "meeting_commit_failed" };
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.adoptCommitFailed }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "meeting_commit_failed");
    assert.equal(await panel.locator('[data-meeting-adopt-uncertain="true"]').count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
    assert.equal(h.requests.adoptionCommit.length, 1);
    await page.waitForTimeout(250);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), false);
    const previewPromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/adopt/preview") &&
        res.request().method() === "POST",
    );
    await panel.locator("[data-meeting-adopt-append]").click();
    assert.equal((await previewPromise).status(), 200);
    await waitForAdoptionPreview(page, panel);
    assert.equal(h.requests.adoptionPreview.length, 2);
    assert.equal(h.requests.adoptionCommit.length, 1);
  });

  await runAdoptionCase(browser, "adopt-500-commit-uncertain", {}, async ({ T, h, page, panel }) => {
    const note = h.notes.get(NOTE_A);
    const noteRev = note.rev;
    const recRev = [...h.recordings.values()][0].revision;
    await panel.locator("[data-meeting-adopt-append]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    h.adoptionCommitError = { status: 500, detail: "meeting_commit_uncertain" };
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    const uncertain = panel.locator('[data-meeting-adopt-uncertain="true"]');
    await uncertain.waitFor();
    const text = normalizeText(await uncertain.innerText());
    assert.ok(text.includes(normalizeText(T.meeting.adoptUncertainHeading)));
    assert.ok(text.includes(normalizeText(T.meeting.adoptUncertain)));
    assert.equal(await uncertain.getAttribute("data-meeting-adopt-code"), "meeting_commit_uncertain");
    assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-confirm-checkbox]").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-confirm]").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), true);
    assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), true);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
    await page.waitForTimeout(350);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
    assert.equal(h.notes.get(NOTE_A).rev, noteRev);
    await uncertain.locator("[data-meeting-adopt-recheck]").click();
    await panel.locator("[data-meeting-adopt-append]").waitFor({ state: "visible" });
    await page.waitForFunction(
      () => !document.querySelector('[data-meeting-adopt-append]')?.disabled,
    );
    await page.waitForTimeout(100);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
    await panel.locator("[data-meeting-adopt-append]").click();
    const second = await waitForAdoptionPreview(page, panel);
    assert.equal(h.requests.adoptionPreview.length, 2);
    await second.sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    const commitPromise = page.waitForResponse(
      (res) =>
        new URL(res.url()).pathname.endsWith("/adopt") && res.request().method() === "POST",
    );
    await second.sheet.locator("[data-meeting-adopt-confirm]").click();
    assert.equal((await commitPromise).status(), 200);
    await panel
      .locator("[data-meeting-adopt-status]")
      .filter({ hasText: T.meeting.adoptedAppend })
      .waitFor();
    assert.equal(h.requests.adoptionCommit.length, 2);
    assert.equal(h.requests.adoptionCommit[1].body.expected_recording_revision, recRev);
    assert.equal(h.requests.adoptionCommit[1].body.expected_note_revision, noteRev);
    assert.equal(h.notes.get(NOTE_A).rev, noteRev + 1);
  });

  await runAdoptionCase(browser, "adopt-commit-truncated-uncertain", {}, async ({ T, h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-create]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    h.adoptionCommitTruncated = true;
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    const uncertain = panel.locator('[data-meeting-adopt-uncertain="true"]');
    await uncertain.waitFor();
    const uncertainText = normalizeText(await uncertain.innerText());
    assert.ok(uncertainText.includes(normalizeText(T.meeting.adoptUncertainCreate)));
    assert.ok(uncertainText.includes("Refresh the workspace"));
    assert.ok(uncertainText.includes("new top-level restricted note by title"));
    assert.equal(uncertainText.includes("child note"), false);
    assert.equal(
      await uncertain.getAttribute("data-meeting-adopt-uncertain-mode"),
      "create",
    );
    assert.equal(await uncertain.getAttribute("data-meeting-adopt-code"), "meeting_commit_uncertain");
    assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), true);
    assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), true);
    assert.equal(h.requests.adoptionCommit.length, 1);
    const markerEntries = await sessionStorageUncertaintyEntries(page);
    assert.equal(markerEntries.length, 1);
    assert.ok(markerEntries[0].key.includes(":create"));
    const markerValue = JSON.parse(markerEntries[0].value);
    assert.deepEqual(markerValue, { v: 1, mode: "create", code: "meeting_commit_uncertain" });
    assert.equal(markerEntries[0].value.includes("회의 시작하겠습니다."), false);
    assert.equal(markerEntries[0].value.includes(T.meeting.newNoteTitle), false);
    await page.waitForTimeout(350);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
    assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), true);
    await page.locator('[data-audio-mode-tab="dictation"]').click();
    await page.locator(".meeting-recording").waitFor({ state: "hidden" });
    await page.locator('[data-audio-mode-tab="meeting"]').click();
    await page.locator(".meeting-recording").waitFor();
    const restored = page.locator('.meeting-recording [data-meeting-adopt-uncertain="true"]');
    await restored.waitFor();
    assert.ok(
      normalizeText(await restored.innerText()).includes(
        normalizeText(T.meeting.adoptUncertainCreate),
      ),
    );
    assert.equal(await restored.getAttribute("data-meeting-adopt-uncertain-mode"), "create");
    assert.equal(
      await page.locator('.meeting-recording [data-meeting-adopt-create]').isDisabled(),
      true,
    );
    assert.equal(
      await page.locator('.meeting-recording [data-meeting-adopt-append]').isDisabled(),
      true,
    );
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
    assert.equal((await sessionStorageUncertaintyEntries(page)).length, 1);
    await restored.locator("[data-meeting-adopt-recheck]").click();
    await page.waitForFunction(
      () => !document.querySelector('[data-meeting-adopt-create]')?.disabled,
    );
    assert.equal((await sessionStorageUncertaintyEntries(page)).length, 0);
    assert.equal(h.requests.adoptionCommit.length, 1);
  });

  await runAdoptionCase(browser, "adopt-410-expired", {}, async ({ T, h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-title]").fill("Sensitive expired title");
    await panel.locator("[data-meeting-adopt-append]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    h.adoptionCommitError = { status: 410, detail: "meeting_draft_expired" };
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    const error = panel.locator('[data-meeting-adopt-error="true"]');
    await error.filter({ hasText: T.meeting.adoptExpired }).waitFor();
    assert.equal(await error.getAttribute("data-meeting-adopt-code"), "meeting_draft_expired");
    await assertPanelClearedAfterAdoptionLoss(page, panel, "expired");
    assert.equal(
      await panel.locator(".meeting-adopt").getAttribute("data-meeting-adopt-expired"),
      "true",
    );
    assert.equal(
      normalizeText(await panel.innerText()).includes("Sensitive expired title"),
      false,
    );
    assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
    assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), true);
    assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), true);
    assert.equal(h.requests.adoptionCommit.length, 1);
    await page.waitForTimeout(250);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(h.requests.adoptionPreview.length, 1);
  });

  await runAdoptionCase(browser, "adopt-late-preview-note-switch", {}, async ({ h, page, panel }) => {
    const gate = makeGate();
    h.adoptionPreviewGate = gate;
    await panel.locator("[data-meeting-adopt-append]").click();
    for (let i = 0; i < 200 && !gate.arrived; i++) await page.waitForTimeout(20);
    assert.equal(gate.arrived, true);
    assert.equal(h.requests.adoptionPreview.length, 1);
    await triggerSidebarNote(page, 1440, "Synthetic page B");
    await page.waitForFunction(
      () => document.querySelector("#note-title")?.value === "Synthetic page B",
    );
    gate.release();
    await page.waitForTimeout(350);
    assert.equal(await page.locator("[data-meeting-adopt-sheet]").count(), 0);
    assert.equal(await page.locator("[data-meeting-adopt-markdown]").count(), 0);
    assert.equal(
      normalizeText(await page.locator("body").innerText()).includes("회의 시작하겠습니다."),
      false,
    );
    assert.equal(h.requests.adoptionCommit.length, 0);
  });

  await runAdoptionCase(browser, "adopt-late-commit-note-switch", {}, async ({ h, page, panel }) => {
    await panel.locator("[data-meeting-adopt-append]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    const gate = makeGate();
    h.adoptionCommitGate = gate;
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    for (let i = 0; i < 200 && !gate.arrived; i++) await page.waitForTimeout(20);
    assert.equal(gate.arrived, true);
    await triggerSidebarNote(page, 1440, "Synthetic page B");
    await page.waitForFunction(
      () => document.querySelector("#note-title")?.value === "Synthetic page B",
    );
    gate.release();
    await page.waitForTimeout(350);
    assert.equal(await page.locator("[data-meeting-adopt-sheet]").count(), 0);
    assert.equal(await page.locator("[data-meeting-adopt-markdown]").count(), 0);
    assert.equal(h.requests.adoptionCommit.length, 1);
    assert.equal(
      normalizeText(await page.locator("body").innerText()).includes(
        LOCALES.en.meeting.adoptedAppend,
      ),
      false,
    );
  });
}

async function runAdoptionUncertainCopy(browser) {
  for (const [lang, mode] of [
    ["en", "append"],
    ["en", "create"],
    ["ko", "append"],
    ["ko", "create"],
  ]) {
    await runAdoptionCase(
      browser,
      `adopt-uncertain-copy-${lang}-${mode}`,
      { lang },
      async ({ T, h, page, panel }) => {
        await panel.locator(`[data-meeting-adopt-${mode}]`).click();
        const { sheet } = await waitForAdoptionPreview(page, panel);
        h.adoptionCommitError = { status: 500, detail: "meeting_commit_uncertain" };
        await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
        await sheet.locator("[data-meeting-adopt-confirm]").click();
        const uncertain = panel.locator('[data-meeting-adopt-uncertain="true"]');
        await uncertain.waitFor();
        const expected = T.meeting[
          mode === "create" ? "adoptUncertainCreate" : "adoptUncertain"
        ];
        const other = T.meeting[
          mode === "create" ? "adoptUncertain" : "adoptUncertainCreate"
        ];
        const recheck = T.meeting[
          mode === "create" ? "adoptUncertainRecheckCreate" : "adoptUncertainRecheck"
        ];
        const text = normalizeText(await uncertain.innerText());
        assert.ok(text.includes(normalizeText(expected)));
        assert.equal(text.includes(normalizeText(other)), false);
        assert.ok(text.includes(normalizeText(recheck)));
        if (mode === "create") {
          if (lang === "en") {
            assert.ok(text.includes("Refresh the workspace"));
            assert.ok(text.includes("new top-level restricted note by title"));
            assert.equal(text.includes("child note"), false);
            assert.ok(text.includes(normalizeText(T.meeting.adoptUncertainRecheckCreate)));
            assert.ok(text.includes("I refreshed the workspace"));
          } else {
            assert.ok(text.includes("워크스페이스를 새로고침"));
            assert.ok(text.includes("새 최상위 제한 문서"));
            assert.equal(text.includes("하위 노트"), false);
            assert.equal(text.includes("하위 문서"), false);
            assert.ok(text.includes("워크스페이스를 새로고침하고 새 제한 문서를 확인했습니다"));
          }
        }
        assert.equal(
          await uncertain.getAttribute("data-meeting-adopt-uncertain-mode"),
          mode,
        );
        assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), true);
        assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), true);
        assert.equal(h.requests.adoptionCommit.length, 1);
        await page.waitForTimeout(200);
        assert.equal(h.requests.adoptionCommit.length, 1);
        await uncertain.locator("[data-meeting-adopt-recheck]").click();
        await page.waitForFunction(
          (selector) => !document.querySelector(selector)?.disabled,
          `[data-meeting-adopt-${mode}]`,
        );
        assert.equal((await sessionStorageUncertaintyEntries(page)).length, 0);
      },
    );
  }
}

async function runAdoptionUncertainMobileBounds(browser) {
  for (const lang of ["en", "ko"]) {
    await runAdoptionCase(
      browser,
      `adopt-uncertain-mobile-bounds-${lang}`,
      { lang, width: 390, height: 844 },
      async ({ T, h, page, panel }) => {
        await panel.locator("[data-meeting-adopt-create]").click();
        const { sheet } = await waitForAdoptionPreview(page, panel);
        h.adoptionCommitTruncated = true;
        await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
        await sheet.locator("[data-meeting-adopt-confirm]").click();
        const uncertain = panel.locator('[data-meeting-adopt-uncertain="true"]');
        await uncertain.waitFor();
        assert.equal(await uncertain.getAttribute("data-meeting-adopt-uncertain-mode"), "create");
        assert.ok(
          normalizeText(await uncertain.innerText()).includes(
            normalizeText(T.meeting.adoptUncertainCreate),
          ),
        );
        await assertUncertainButtonBounds(page, panel, `${lang} 390x844 uncertain`);
        await assertNoOverflow(page, `${lang} 390x844 uncertain`);
      },
    );
  }
}

async function runAdoptionUncertainClearedOnWorkspaceSwitch(browser) {
  await runAdoptionCase(
    browser,
    "adopt-uncertain-cleared-workspace-switch",
    {},
    async ({ h, page, panel }) => {
      await panel.locator("[data-meeting-adopt-append]").click();
      const { sheet } = await waitForAdoptionPreview(page, panel);
      h.adoptionCommitError = { status: 500, detail: "meeting_commit_uncertain" };
      await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
      await sheet.locator("[data-meeting-adopt-confirm]").click();
      await panel.locator('[data-meeting-adopt-uncertain="true"]').waitFor();
      assert.equal((await sessionStorageUncertaintyEntries(page)).length, 1);
      await switchWorkspace(page, "Beta workspace");
      await page.waitForTimeout(150);
      assert.equal((await sessionStorageUncertaintyEntries(page)).length, 0);
    },
  );
}

async function runAdoptionEditorGuards(browser) {
  await runAdoptionCase(
    browser,
    "adopt-dirty-editor-blocks-append",
    {},
    async ({ T, h, page, panel }) => {
      await toggleSource(page, T, true);
      const source = page.locator("#m3-source");
      await source.waitFor();
      const initial = await source.inputValue();
      await source.fill(`${initial}\nLocal unsaved edit`);
      await page.waitForFunction(
        () => document.querySelector("button.save")?.hasAttribute("data-dirty") === true,
      );
      assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), true);
      assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), false);
      const editorBlocked = panel.locator('[data-meeting-adopt-editor-blocked="true"]');
      await editorBlocked.waitFor();
      assert.ok(
        normalizeText(await editorBlocked.innerText()).includes(
          normalizeText(T.meeting.adoptBlockedDraft),
        ),
      );
      await panel.locator("[data-meeting-adopt-append]").evaluate((node) => node.click());
      await page.waitForTimeout(100);
      assert.equal(h.requests.adoptionPreview.length, 0);
      assert.equal(await panel.locator(".meeting-adopt-sheet").count(), 0);
      assert.ok((await source.inputValue()).includes("Local unsaved edit"));
      await assertNoOverflow(page, "adopt-dirty-editor-blocks-append");
    },
  );

  await runAdoptionCase(
    browser,
    "adopt-composing-editor-blocks-append",
    {},
    async ({ T, h, page, panel }) => {
      await page.evaluate(() => {
        document.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      });
      await page.waitForFunction(
        () => document.querySelector("[data-meeting-adopt-append]")?.disabled === true,
      );
      assert.equal(await panel.locator("[data-meeting-adopt-create]").isDisabled(), false);
      const editorBlocked = panel.locator('[data-meeting-adopt-editor-blocked="true"]');
      await editorBlocked.waitFor();
      assert.ok(
        normalizeText(await editorBlocked.innerText()).includes(
          normalizeText(T.meeting.adoptBlockedComposing),
        ),
      );
      await panel.locator("[data-meeting-adopt-append]").evaluate((node) => node.click());
      await page.waitForTimeout(100);
      assert.equal(h.requests.adoptionPreview.length, 0);
      await page.evaluate(() => {
        document.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      });
      await page.waitForFunction(
        () => document.querySelector("[data-meeting-adopt-append]")?.disabled === false,
      );
      assert.equal(await panel.locator('[data-meeting-adopt-editor-blocked="true"]').count(), 0);
    },
  );

  await runAdoptionCase(
    browser,
    "adopt-drifted-editor-blocks-preview",
    {},
    async ({ T, h, page, panel }) => {
      h.notes.get(NOTE_A).rev += 1;
      assert.equal(await panel.locator("[data-meeting-adopt-append]").isDisabled(), false);
      await panel.locator("[data-meeting-adopt-append]").click();
      const error = panel.locator('[data-meeting-adopt-error="true"]');
      await error.waitFor();
      assert.ok(
        normalizeText(await error.innerText()).includes(
          normalizeText(T.meeting.adoptBlockedRevision),
        ),
      );
      assert.equal(await error.getAttribute("data-meeting-adopt-code"), "meeting_revision_conflict");
      assert.equal(h.requests.adoptionPreview.length, 0);
      assert.equal(await panel.locator(".meeting-adopt-sheet").count(), 0);
      assert.equal(await panel.locator("[data-meeting-transcript]").count(), 1);
      assert.ok(
        normalizeText(await panel.locator("[data-meeting-transcript]").innerText()).includes(
          "회의 시작하겠습니다.",
        ),
      );
      await page.waitForTimeout(100);
      assert.equal(h.requests.adoptionCommit.length, 0);
    },
  );

  await runAdoptionCase(
    browser,
    "adopt-intervening-edits-preserved",
    {},
    async ({ T, h, page, panel }) => {
      await toggleSource(page, T, true);
      const source = page.locator("#m3-source");
      await source.waitFor();
      await panel.locator("[data-meeting-adopt-append]").click();
      const { sheet } = await waitForAdoptionPreview(page, panel);
      await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
      const gate = makeGate();
      h.adoptionCommitGate = gate;
      await sheet.locator("[data-meeting-adopt-confirm]").click();
      for (let i = 0; i < 200 && !gate.arrived; i++) await page.waitForTimeout(20);
      assert.equal(gate.arrived, true);
      const initial = await source.inputValue();
      await source.fill(`${initial}\nLocal edit during commit`);
      await page.waitForFunction(
        () => document.querySelector("button.save")?.hasAttribute("data-dirty") === true,
      );
      gate.release();
      await panel
        .locator("[data-meeting-adopt-refresh-warning]")
        .filter({ hasText: T.meeting.adoptRefreshReconcile })
        .waitFor();
      assert.ok((await source.inputValue()).includes("Local edit during commit"));
      assert.equal(
        (await source.inputValue()).includes("회의 시작하겠습니다."),
        false,
      );
      assert.equal(h.requests.notePut.length, 0);
      assert.ok(h.notes.get(NOTE_A).body.includes("회의 시작하겠습니다."));
      await assertNoOverflow(page, "adopt-intervening-edits-preserved");
    },
  );
}

async function runAdoptionReloadGuard(browser) {
  await runAdoptionCase(
    browser,
    "adopt-reload-disabled-held-preview",
    {},
    async ({ h, page, panel }) => {
      const gate = makeGate();
      h.adoptionPreviewGate = gate;
      await panel.locator("[data-meeting-adopt-append]").click();
      for (let i = 0; i < 200 && !gate.arrived; i++) await page.waitForTimeout(20);
      assert.equal(gate.arrived, true);
      assert.equal(await panel.locator("[data-meeting-reload-labels]").isDisabled(), true);
      assert.equal(await panel.locator("[data-meeting-save-labels]").isDisabled(), true);
      gate.release();
      await waitForAdoptionPreview(page, panel);
      assert.equal(await panel.locator("[data-meeting-reload-labels]").isDisabled(), false);
      assert.equal(await panel.locator("[data-meeting-save-labels]").isDisabled(), false);
      assert.equal(await panel.locator("[data-meeting-adopt-sheet]").count(), 1);
    },
  );

  await runAdoptionCase(
    browser,
    "adopt-reload-disabled-held-commit",
    {},
    async ({ T, h, page, panel }) => {
      await panel.locator("[data-meeting-adopt-append]").click();
      const { sheet } = await waitForAdoptionPreview(page, panel);
      await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
      const gate = makeGate();
      h.adoptionCommitGate = gate;
      await sheet.locator("[data-meeting-adopt-confirm]").click();
      for (let i = 0; i < 200 && !gate.arrived; i++) await page.waitForTimeout(20);
      assert.equal(gate.arrived, true);
      assert.equal(await panel.locator("[data-meeting-reload-labels]").isDisabled(), true);
      const statusGetsBefore = h.requests.meetingStatusGet.length;
      await panel.locator("[data-meeting-reload-labels]").dispatchEvent("click");
      await page.waitForTimeout(150);
      assert.equal(h.requests.meetingStatusGet.length, statusGetsBefore);
      assert.ok(
        normalizeText(await panel.innerText()).includes(normalizeText(T.meeting.adopting)),
      );
      assert.equal(h.requests.adoptionCommit.length, 1);
      gate.release();
      await panel
        .locator("[data-meeting-adopt-status]")
        .filter({ hasText: T.meeting.adoptedAppend })
        .waitFor();
      assert.equal(await panel.locator(".meeting-adopt-sheet").count(), 0);
      assert.equal(
        normalizeText(await panel.innerText()).includes(normalizeText(T.meeting.adopting)),
        false,
      );
      assert.equal(h.requests.adoptionCommit.length, 1);
      assert.ok(h.notes.get(NOTE_A).body.includes("회의 시작하겠습니다."));
    },
  );

  await runAdoptionCase(
    browser,
    "adopt-commit-interrupted-by-remount",
    {},
    async ({ T, h, page, panel }) => {
      await panel.locator("[data-meeting-adopt-append]").click();
      const { sheet } = await waitForAdoptionPreview(page, panel);
      await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
      const gate = makeGate();
      h.adoptionCommitGate = gate;
      await sheet.locator("[data-meeting-adopt-confirm]").click();
      for (let i = 0; i < 200 && !gate.arrived; i++) await page.waitForTimeout(20);
      assert.equal(gate.arrived, true);
      assert.equal(await panel.locator("[data-meeting-reload-labels]").isDisabled(), true);
      await page.locator('[data-audio-mode-tab="dictation"]').click();
      await page.locator(".meeting-recording").waitFor({ state: "hidden" });
      gate.release();
      await page.waitForTimeout(150);
      await page.locator('[data-audio-mode-tab="meeting"]').click();
      await page.locator(".meeting-recording").waitFor();
      const uncertain = page.locator(
        '.meeting-recording [data-meeting-adopt-uncertain="true"]',
      );
      await uncertain.waitFor();
      const text = normalizeText(await uncertain.innerText());
      assert.ok(text.includes(normalizeText(T.meeting.adoptUncertain)));
      assert.equal(text.includes(normalizeText(T.meeting.adopting)), false);
      assert.equal(
        await page.locator(".meeting-recording [data-meeting-adopt-append]").isDisabled(),
        true,
      );
      assert.equal(h.requests.adoptionCommit.length, 1);
      assert.equal(await page.locator(".meeting-adopt-sheet").count(), 0);
      assert.ok((await sessionStorageUncertaintyEntries(page)).length >= 1);
    },
  );
}

async function runAdoptionTeardownMarkers(browser) {
  async function holdCreateCommit({ h, page, panel }) {
    await panel.locator("[data-meeting-adopt-create]").click();
    const { sheet } = await waitForAdoptionPreview(page, panel);
    await sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
    const gate = makeGate();
    h.adoptionCommitGate = gate;
    await sheet.locator("[data-meeting-adopt-confirm]").click();
    for (let i = 0; i < 200 && !gate.arrived; i++) await page.waitForTimeout(20);
    assert.equal(gate.arrived, true);
    assert.equal((await sessionStorageUncertaintyEntries(page)).length, 0);
    return gate;
  }

  await runAdoptionCase(
    browser,
    "adopt-held-create-tab-switch-keeps-guard",
    {},
    async ({ T, h, page, panel }) => {
      const gate = await holdCreateCommit({ h, page, panel });
      await page.locator('[data-audio-mode-tab="dictation"]').click();
      await page.locator(".meeting-recording").waitFor({ state: "hidden" });
      gate.release();
      await page.waitForTimeout(150);
      await page.locator('[data-audio-mode-tab="meeting"]').click();
      await page.locator(".meeting-recording").waitFor();
      const uncertain = page.locator(
        '.meeting-recording [data-meeting-adopt-uncertain="true"]',
      );
      await uncertain.waitFor();
      assert.ok(
        normalizeText(await uncertain.innerText()).includes(
          normalizeText(T.meeting.adoptUncertainCreate),
        ),
      );
      assert.equal(
        await page.locator(".meeting-recording [data-meeting-adopt-create]").isDisabled(),
        true,
      );
      const entries = await sessionStorageUncertaintyEntries(page);
      assert.equal(entries.length, 1);
      assert.ok(entries[0].key.includes(":create"));
      assert.ok(entries[0].value.includes('"mode":"create"'));
      assert.equal(h.requests.adoptionCommit.length, 1);
      assert.equal(await page.locator(".meeting-adopt-sheet").count(), 0);
    },
  );

  await runAdoptionCase(
    browser,
    "adopt-held-create-workspace-switch-clears-marker",
    {},
    async ({ h, page, panel }) => {
      const gate = await holdCreateCommit({ h, page, panel });
      await switchWorkspace(page, "Beta workspace");
      gate.release();
      await page.waitForTimeout(250);
      assert.equal((await sessionStorageUncertaintyEntries(page)).length, 0);
      assert.equal(await page.locator('[data-meeting-adopt-uncertain="true"]').count(), 0);
      assert.equal(h.requests.adoptionCommit.length, 1);
    },
  );

  await runAdoptionCase(
    browser,
    "adopt-held-create-logout-clears-marker",
    {},
    async ({ T, h, page, panel }) => {
      const gate = await holdCreateCommit({ h, page, panel });
      await page.locator(".account:visible").first().click();
      const menu = page.locator(".pop.account-menu");
      await menu.waitFor();
      const logoutPromise = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/logout" && res.request().method() === "POST",
      );
      await menu
        .locator('[role="menuitem"]')
        .filter({ hasText: T.common.signOut })
        .click();
      assert.equal((await logoutPromise).status(), 200);
      await page.waitForFunction(() => !document.querySelector(".meeting-recording"));
      gate.release();
      await page.waitForTimeout(250);
      assert.equal((await sessionStorageUncertaintyEntries(page)).length, 0);
      assert.equal(await page.locator('[data-meeting-adopt-uncertain="true"]').count(), 0);
      assert.equal(h.requests.adoptionCommit.length, 1);
    },
  );

  await runAdoptionCase(
    browser,
    "adopt-held-create-401-clears-marker",
    {},
    async ({ h, page, panel }) => {
      const gate = await holdCreateCommit({ h, page, panel });
      h.nextNotesGetError = { status: 401, detail: "session_expired" };
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
      await page.waitForFunction(() => !document.querySelector(".meeting-recording"));
      gate.release();
      await page.waitForTimeout(250);
      assert.equal((await sessionStorageUncertaintyEntries(page)).length, 0);
      assert.equal(await page.locator('[data-meeting-adopt-uncertain="true"]').count(), 0);
      assert.equal(h.requests.adoptionCommit.length, 1);
    },
  );
}

async function runAdoptionResponsive(browser, config) {
  const { width, height, theme, lang, mode } = config;
  await runAdoptionCase(
    browser,
    `adopt-responsive-${width}-${theme}-${lang}-${mode}`,
    { width, height, theme, lang },
    async ({ T, h, page, panel }) => {
      await assertNoOverflow(page, `${lang} adoption default ${width}`);
      assert.ok(
        normalizeText(await panel.locator("[data-meeting-adopt-status]").innerText()).includes(
          normalizeText(T.meeting.adoptIntroStatus),
        ),
      );
      const rec = [...h.recordings.values()][0];
      const recordingRevision = rec.revision;
      const noteRev = h.notes.get(NOTE_A).rev;
      const modeButton = panel.locator(`[data-meeting-adopt-${mode}]`);
      await modeButton.click();
      const first = await waitForAdoptionPreview(page, panel);
      await assertNoOverflow(page, `${lang} adoption preview ${width}`);
      assert.equal(await panel.locator("[data-meeting-adopt-audience]").count(), 1);
      await page.keyboard.press("Escape");
      await panel.locator(".meeting-adopt-sheet").waitFor({ state: "hidden" });
      await page.waitForFunction(
        (selector) => document.activeElement?.getAttribute(selector) === "true",
        `data-meeting-adopt-${mode}`,
      );
      assert.equal(await panel.locator("[data-meeting-adopt-markdown]").count(), 0);
      assert.equal(h.requests.adoptionCommit.length, 0);
      await modeButton.click();
      const second = await waitForAdoptionPreview(page, panel);
      assert.equal(second.digest, first.digest);
      await second.sheet.locator("[data-meeting-adopt-confirm-checkbox]").check();
      const commitPromise = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname.endsWith("/adopt") &&
          res.request().method() === "POST",
      );
      await second.sheet.locator("[data-meeting-adopt-confirm]").click();
      assert.equal((await commitPromise).status(), 200);
      await panel
        .locator("[data-meeting-adopt-status]")
        .filter({
          hasText: mode === "append" ? T.meeting.adoptedAppend : T.meeting.adoptedCreate,
        })
        .waitFor();
      assert.equal(h.requests.adoptionCommit.length, 1);
      const commitReq = h.requests.adoptionCommit[0];
      assert.equal(commitReq.body.mode, mode);
      assert.equal(commitReq.body.expected_recording_revision, recordingRevision);
      assert.equal(commitReq.body.proposal_digest, second.digest);
      assert.equal(commitReq.body.human_confirmed, true);
      if (mode === "append") {
        assert.equal(commitReq.body.expected_note_revision, noteRev);
        assert.equal(commitReq.body.target_note_id, NOTE_A);
        assert.equal(Object.hasOwn(commitReq.body, "title"), false);
      } else {
        assert.equal(commitReq.body.title, T.meeting.newNoteTitle);
        assert.equal(Object.hasOwn(commitReq.body, "target_note_id"), false);
        assert.equal(Object.hasOwn(commitReq.body, "expected_note_revision"), false);
      }
      await assertNoOverflow(page, `${lang} adoption committed ${width}`);
    },
  );
}

async function runAdoptionGuards(browser) {
  await runAdoptionAppendSuccess(browser);
  await runAdoptionCreateSuccess(browser);
  await runAdoptionAudienceWarnings(browser);
  await runAdoptionContradictoryFlags(browser);
  await runAdoptionResponseMismatch(browser);
  await runAdoptionFailClosed(browser);
  await runAdoptionUncertainCopy(browser);
  await runAdoptionUncertainMobileBounds(browser);
  await runAdoptionUncertainClearedOnWorkspaceSwitch(browser);
  await runAdoptionEditorGuards(browser);
  await runAdoptionReloadGuard(browser);
  await runAdoptionTeardownMarkers(browser);
  for (const config of [
    { width: 1440, height: 900, theme: "light", lang: "en", mode: "append" },
    { width: 1440, height: 900, theme: "dark", lang: "ko", mode: "create" },
    { width: 390, height: 844, theme: "light", lang: "ko", mode: "create" },
    { width: 390, height: 844, theme: "dark", lang: "en", mode: "append" },
  ]) {
    await runAdoptionResponsive(browser, config);
  }
}

async function runReceiptAndAccessGuards(browser) {
  const T = LOCALES.en;
  for (const scenario of [
    "create-truncated",
    "create-empty",
    "create-scope",
    "part-truncated",
    "part-sha",
    "part-bytes",
    "part-ordinal",
    "finalize-state",
    "transcribe-truncated",
    "transcribe-scope",
    "poll-scope",
    "label-scope",
    "delete-404",
    "delete-invalid",
    "delete-audio-scope",
    "cancel-503",
    "ready-expired",
    "duration-over",
    "long-mp4",
    "long-webm",
    "long-ogg",
    "revoke-live",
    "revoke-create",
    "ended-create",
    "retry-tail",
    "reload-sealed",
    "reload-ready",
  ]) {
    const h = createHarness({ meetingReady: true });
    const overLimit = scenario === "duration-over" || scenario.startsWith("long-");
    if (overLimit) {
      h.csp = execFileSync(
        process.env.PYTHON || "python3.12",
        [
          "-c",
          `
from pathlib import Path
source = Path("app/main.py").read_text()
exec(source[source.index("def _security_headers"):source.index("@app.middleware",source.index("def _security_headers"))])
print(_security_headers("c3ludGhldGlj", "(self)")["Content-Security-Policy"])
`,
        ],
        { cwd: root, encoding: "utf8" },
      ).trim();
    }
    const { page, context } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    page.setDefaultTimeout(8000);
    if (h.csp)
      await page.addInitScript(() => {
        window.__violations = [];
        document.addEventListener("securitypolicyviolation", (e) =>
          window.__violations.push(e.violatedDirective),
        );
      });
    try {
      await openNoteUrl(page, h, NOTE_A);
      const { panel } = await openMeetingMode(page, T);
      await panel.locator("[data-meeting-participant-consent]").check();
      if (
        scenario.startsWith("revoke-") ||
        scenario === "ended-create" ||
        scenario === "retry-tail"
      ) {
        const gate = makeGate();
        if (scenario.endsWith("-create")) h.createGate = gate;
        if (scenario === "retry-tail") {
          h.partFailures = [{ ordinal: 0, status: 409, times: 1 }];
          await page.evaluate(() => {
            window.__meetingProbe.mode = "stub";
            window.MediaRecorder = class {
              static isTypeSupported() {
                return true;
              }
              start() {
                this.state = "recording";
                setTimeout(
                  () => this.ondataavailable({ data: new Blob([new Uint8Array(1048579)]) }),
                  30,
                );
              }
              stop() {
                this.state = "inactive";
                setTimeout(() => {
                  this.ondataavailable?.({ data: new Blob(["tail"]) });
                  this.onstop?.();
                }, 20);
              }
            };
          });
        }
        await panel.locator("[data-meeting-start]").click();
        if (scenario === "retry-tail") {
          await panel.locator("[data-meeting-retry-upload]").click();
          await panel.locator("[data-meeting-provider-consent]").waitFor();
          assert.deepEqual(
            h.requests.partPut.map((p) => p.bytes),
            [1048576, 1048576, 7],
          );
          assert.equal(h.requests.finalize.length, 1);
        } else {
          if (scenario.endsWith("-create")) {
            for (let i = 0; i < 200 && !gate.arrived; i++) await page.waitForTimeout(20);
            assert.ok(gate.arrived);
          } else await panel.locator("[data-meeting-stop]").waitFor();
          if (scenario === "ended-create") {
            await page.evaluate(() =>
              window.__meetingProbe.stream.getTracks()[0].dispatchEvent(new Event("ended")),
            );
          } else {
            h.noteWrite.set(NOTE_A, false);
            await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          }
          await page.waitForFunction(() => window.__meetingProbe.activeTracks === 0);
          gate.release();
          if (scenario.endsWith("-create")) {
            for (let i = 0; i < 200 && !h.requests.deleteMeeting.length; i++)
              await page.waitForTimeout(20);
            assert.equal(h.requests.deleteMeeting.length, 1);
          }
          assert.equal(h.requests.partPut.length, 0);
        }
        assert.equal(await page.evaluate(() => window.__meetingProbe.activeTracks), 0);
      } else {
        if (scenario === "create-truncated") h.createTruncated = true;
        if (scenario === "create-empty") h.createFault = { id: "" };
        if (scenario === "create-scope") h.createFault = { note_id: NOTE_B };
        if (scenario === "part-truncated") h.partTruncatedOrdinal = 0;
        if (scenario === "part-sha") h.partFault = { sha256: "0".repeat(64) };
        if (scenario === "part-bytes") h.partFault = { bytes: 1 };
        if (scenario === "part-ordinal") h.partFault = { ordinal: 1 };
        if (scenario === "finalize-state") {
          h.finalizeFault = { state: "ready" };
          h.statusFault = { workspace_id: WID2 };
        }
        if (scenario === "duration-over") {
          const rate = 4000;
          const size = 7201 * rate;
          const wav = Buffer.alloc(size + 44, 128);
          wav.write("RIFF");
          wav.writeUInt32LE(size + 36, 4);
          wav.write("WAVEfmt ", 8);
          wav.writeUInt32LE(16, 16);
          wav.writeUInt16LE(1, 20);
          wav.writeUInt16LE(1, 22);
          wav.writeUInt32LE(rate, 24);
          wav.writeUInt32LE(rate, 28);
          wav.writeUInt16LE(1, 32);
          wav.writeUInt16LE(8, 34);
          wav.write("data", 36);
          wav.writeUInt32LE(size, 40);
          await uploadMeetingFile(page, panel, {
            name: "long.wav",
            mimeType: "audio/wav",
            buffer: wav,
          });
        } else if (scenario === "long-mp4") {
          const mp4 = Buffer.from(
            "0000000866747970000000246d6f6f760000001c6d766864" + "00".repeat(20),
            "hex",
          );
          mp4.writeUInt32BE(1000, 36);
          mp4.writeUInt32BE(7201000, 40);
          await uploadMeetingFile(page, panel, {
            name: "long.mp4",
            mimeType: "audio/mp4",
            buffer: mp4,
          });
        } else if (scenario === "long-webm") {
          const webm = Buffer.from("1a45dfa38018538067ff1549a9668b448988" + "00".repeat(8), "hex");
          webm.writeDoubleBE(7201000, 18);
          await uploadMeetingFile(page, panel, {
            name: "long.webm",
            mimeType: "audio/webm",
            buffer: webm,
          });
        } else if (scenario === "long-ogg") {
          const ogg = Buffer.alloc(76);
          ogg.write("OggS");
          ogg[5] = 2;
          ogg[26] = 1;
          ogg[27] = 19;
          ogg.write("OpusHead", 28);
          ogg.write("OggS", 47);
          ogg[52] = 4;
          ogg.writeBigUInt64LE(7201n * 48000n, 53);
          ogg[73] = 1;
          ogg[74] = 1;
          await uploadMeetingFile(page, panel, {
            name: "long.ogg",
            mimeType: "audio/ogg",
            buffer: ogg,
          });
        } else {
          await uploadMeetingFile(page, panel, {
            name: "probe.webm",
            mimeType: "audio/webm",
            buffer: audioBuffer(1024),
          });
        }
        if (scenario.startsWith("create-") || overLimit) {
          await panel
            .locator(
              overLimit
                ? '[data-meeting-error-code="meeting_duration_too_long"]'
                : '[data-meeting-error-code="meeting_uncertain"]',
            )
            .waitFor();
          if (h.csp) assert.deepEqual(await page.evaluate(() => window.__violations), []);
          assert.equal(h.requests.createMeeting.length, overLimit ? 0 : 1);
          assert.equal(h.requests.partPut.length, 0);
        } else if (scenario.startsWith("part-") || scenario === "finalize-state") {
          await panel.locator("[data-meeting-upload-error]").waitFor();
          assert.equal(h.requests.partPut.length, 1);
          assert.equal(h.requests.finalize.length, Number(scenario === "finalize-state"));
          assert.equal(await panel.locator("[data-meeting-provider-consent]").count(), 0);
        } else {
          await panel.locator("[data-meeting-provider-consent]").waitFor();
          const id = await panel.getAttribute("data-meeting-id");
          assert.deepEqual(
            await page.evaluate(() =>
              Object.entries(sessionStorage)
                .filter(([key]) => key.startsWith("meeting:"))
                .map(([, value]) => value),
            ),
            [id],
          );
          if (scenario.startsWith("delete-") || scenario === "cancel-503") {
            if (scenario === "delete-404") h.audioDisabled = true;
            if (scenario === "delete-audio-scope") h.audioFault = { workspace_id: WID2 };
            if (scenario === "delete-invalid") {
              h.deleteFault = { ok: true, id: WID2 };
              h.statusFault = { acknowledged_parts: null };
            }
            if (scenario === "cancel-503") h.deleteFailure = true;
            await panel
              .locator(
                scenario === "cancel-503" ? "[data-meeting-cancel]" : "[data-meeting-delete-now]",
              )
              .click();
            await panel.locator('[data-meeting-error-code="meeting_delete_uncertain"]').waitFor();
            assert.equal(await panel.getAttribute("data-meeting-id"), id);
            assert.ok(h.recordings.has(id));
            assert.equal(await panel.locator("[data-meeting-notice]").count(), 0);
            if (scenario === "delete-invalid") {
              await panel.locator("[data-meeting-refresh]").click();
              await panel.locator('[data-meeting-error-code="meeting_status_uncertain"]').waitFor();
            }
          } else {
            if (scenario !== "reload-sealed") {
              if (scenario === "transcribe-truncated") h.transcribeTruncated = true;
              if (scenario === "transcribe-scope") {
                h.transcribeFault = { note_id: NOTE_B };
                h.statusFault = { note_id: NOTE_B };
              }
              if (scenario === "poll-scope") h.statusFault = { id: WID2 };
              if (scenario === "ready-expired") h.statusFault = { transcript: null };
              await panel.locator("[data-meeting-provider-consent]").check();
              await panel.locator("[data-meeting-transcribe]").click();
              if (scenario === "transcribe-scope" || scenario === "poll-scope") {
                await panel
                  .locator(
                    scenario === "poll-scope" ? "[data-meeting-error]" : "[data-meeting-warning]",
                  )
                  .waitFor();
                assert.equal(await panel.locator("[data-meeting-transcript]").count(), 0);
              } else {
                await page.locator('[data-meeting-phase="ready"]').waitFor();
                if (scenario === "ready-expired") {
                  assert.equal(await panel.locator("[data-meeting-transcript]").count(), 0);
                  await panel.locator("[data-meeting-delete-now]").click();
                  await panel.locator("[data-meeting-notice]").waitFor();
                }
                if (scenario === "label-scope") {
                  h.labelFault = { workspace_id: WID2 };
                  await panel.locator("[data-meeting-label-input]").first().fill("Local");
                  await panel.locator("[data-meeting-save-labels]").click();
                  await panel.locator("[data-meeting-label-error]").waitFor();
                  assert.equal(await panel.locator(".meeting-success").count(), 0);
                }
              }
              assert.equal(h.requests.transcribe.length, 1);
            }
            if (scenario.startsWith("reload-")) {
              await page.reload();
              await openMeetingMode(page, T);
              await page.locator(`[data-meeting-phase="${scenario.slice(7)}"]`).waitFor();
              assert.equal(await panel.getAttribute("data-meeting-id"), id);
              assert.equal(await page.evaluate(() => window.__meetingProbe.getUserMediaCalls), 0);
              assert.equal(h.requests.createMeeting.length, 1);
            }
          }
        }
      }
      console.log("PASS", scenario);
    } catch (error) {
      console.error(
        "FAIL",
        scenario,
        await page.locator(".meeting-recording").getAttribute("data-meeting-phase"),
      );
      throw error;
    } finally {
      await context.close();
    }
  }
}

async function runRecoveryRegressions(browser) {
  for (const scenario of [
    "lost-delete",
    "scope-404",
    "recovered-progress",
    "unknown-state",
    "overflow-tail",
  ]) {
    const h = createHarness({ meetingReady: true, pollStates: ["outcome_unknown"] });
    const { page, context } = await openPage(browser, {
      width: 1440,
      height: 900,
      theme: "light",
      lang: "en",
      harness: h,
    });
    page.setDefaultTimeout(8000);
    try {
      await openNoteUrl(page, h, NOTE_A);
      const { panel } = await openMeetingMode(page, en);
      await panel.locator("[data-meeting-participant-consent]").check();
      if (scenario === "overflow-tail") {
        await page.evaluate(() => {
          window.__meetingProbe.mode = "stub";
          window.MediaRecorder = class {
            static isTypeSupported() {
              return true;
            }
            start() {
              this.state = "recording";
            }
            stop() {
              this.state = "inactive";
              this.ondataavailable?.({ data: new Blob([new Uint8Array(40 * 1024 * 1024 + 1)]) });
              this.onstop?.();
            }
          };
        });
        await panel.locator("[data-meeting-start]").click();
        await panel.locator("[data-meeting-stop]").click();
        await panel.locator('[data-meeting-error-code="meeting_capture_incomplete"]').waitFor();
        assert.equal(h.requests.partPut.length + h.requests.finalize.length, 0);
        assert.equal(await page.evaluate(() => window.__meetingProbe.activeTracks), 0);
      } else if (scenario === "recovered-progress") {
        h.finalizeError = { status: 503, detail: "meeting_storage_failed" };
        await uploadMeetingFile(page, panel, {
          name: "tiny.webm",
          mimeType: "audio/webm",
          buffer: audioBuffer(512),
        });
        await panel.locator("[data-meeting-upload-error]").waitFor();
        await page.reload();
        await openMeetingMode(page, en);
        await panel.locator("[data-meeting-finalize-recovery]").waitFor();
        assert.match(await panel.innerText(), /Uploaded 512 \/ 512 bytes/);
      } else {
        await startTinyUploadAndSeal(page, h, en, panel);
        assert.ok((await panel.innerText()).includes(en.meeting.durationUnknown));
        if (scenario === "unknown-state") {
          await panel.locator("[data-meeting-provider-consent]").check();
          await panel.locator("[data-meeting-transcribe]").click();
          await panel.locator("[data-meeting-outcome-unknown]").waitFor();
          h.audioDisabled = true;
          await panel.locator("[data-meeting-delete-now]").click();
          await panel.locator('[data-meeting-error-code="meeting_delete_uncertain"]').waitFor();
          assert.ok((await panel.innerText()).includes(en.meeting.stateOutcomeUnknown));
          assert.doesNotMatch(await panel.innerText(), /meeting\.state/);
        } else {
          const id = await panel.getAttribute("data-meeting-id");
          if (scenario === "lost-delete") {
            h.lostDeleteReceipt = true;
            await panel.locator("[data-meeting-delete-now]").click();
            await panel.locator('[data-meeting-error-code="meeting_delete_uncertain"]').waitFor();
            assert.equal(h.recordings.has(id), false);
          } else {
            await page.route("**/api/meetings/" + id, (route) =>
              route.fulfill({
                status: 404,
                json: { detail: "Meeting not found or outside permitted scope" },
              }),
            );
          }
          await page.evaluate(() =>
            sessionStorage.setItem('meeting:["other","other","other"]', "unrelated"),
          );
          await page.reload();
          await openMeetingMode(page, en);
          await panel.locator("[data-meeting-dismiss]").waitFor();
          await panel.locator("[data-meeting-refresh]").click();
          await panel.locator("[data-meeting-dismiss]").waitFor();
          assert.ok((await panel.innerText()).includes(en.meeting.dismissWarning));
          assert.equal((await panel.innerText()).includes(en.meeting.deleted), false);
          await panel.locator("[data-meeting-dismiss]").click();
          await panel.locator("[data-meeting-participant-consent]").check();
          assert.equal(await panel.locator("[data-meeting-start]").isEnabled(), true);
          assert.deepEqual(
            await page.evaluate(() =>
              Object.entries(sessionStorage)
                .filter(([key]) => key.startsWith("meeting:"))
                .map(([, value]) => value),
            ),
            ["unrelated"],
          );
          assert.equal(h.requests.deleteMeeting.length, Number(scenario === "lost-delete"));
          assert.equal(h.requests.deleteAudio.length, Number(scenario === "lost-delete"));
          assert.equal(h.recordings.has(id), scenario === "scope-404");
          assert.equal(await panel.locator("[data-meeting-notice]").count(), 0);
        }
      }
      console.log("PASS", scenario);
    } finally {
      await context.close();
    }
  }
}

const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"],
});
try {
  await runRecoveryRegressions(browser);
  await runReceiptAndAccessGuards(browser);
  const quick = process.env.MEETING_TEST_QUICK === "1";
  const combos = quick
    ? [[1440, 900, "light", "en"]]
    : [
        [1440, 900, "light", "en"],
        [1440, 900, "light", "ko"],
        [1440, 900, "dark", "en"],
        [1440, 900, "dark", "ko"],
        [390, 844, "light", "en"],
        [390, 844, "light", "ko"],
        [390, 844, "dark", "en"],
        [390, 844, "dark", "ko"],
      ];
  for (const [width, height, theme, lang] of combos) {
    await runMainCombo(browser, { width, height, theme, lang });
  }
  if (process.env.MEETING_TEST_MAIN_ONLY !== "1") {
    await runSettingsEdge(browser);
    await runPreflightDisclosures(browser);
    await runMicConsentAndRecovery(browser);
    await runRetryCapsAndDelete(browser);
    await runPollingStates(browser);
    await runLabelsConflictAndXss(browser);
    await runAdoptionGuards(browser);
  }
} finally {
  await browser.close();
}
