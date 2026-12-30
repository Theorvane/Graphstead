/** Synthetic isolated browser checks for explicit adoption declassification UI. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(new URL("../frontend/package.json", import.meta.url));
const { build } = require("esbuild");
const { chromium } = process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE
  ? await import(process.env.GRAPHSTEAD_PLAYWRIGHT_MODULE)
  : createRequire(import.meta.url)("playwright-core");

const WID = "00000000-0000-4000-8000-0000000000a1";
const WID2 = "00000000-0000-4000-8000-0000000000a2";
const NOTE_A = "00000000-0000-4000-8000-0000000000b1";
const NOTE_B = "00000000-0000-4000-8000-0000000000b2";
const ARTIFACT_A = "00000000-0000-4000-8000-0000000000c1";
const ARTIFACT_B = "00000000-0000-4000-8000-0000000000c2";

const componentSource = readFileSync(
  new URL("../frontend/presentation/knowledge-adoption-preview.tsx", import.meta.url),
  "utf8",
);
assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(componentSource), false, "adoption preview uses design tokens");
assert.equal(componentSource.includes("dangerouslySetInnerHTML"), false, "server text uses React text");
const cssSource = readFileSync(
  new URL("../app/static/workspace-shell.css", import.meta.url),
  "utf8",
);
const adoptionCss = cssSource.slice(cssSource.indexOf("/* Derived adoption preview:"));
assert.ok(adoptionCss.length > 0);
assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(adoptionCss), false, "adoption CSS uses design tokens");

const bundle = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL("../frontend/", import.meta.url)),
    loader: "tsx",
    contents: `import React from "react";
import {createRoot} from "react-dom/client";
import {I18nextProvider} from "react-i18next";
import {i18n} from "./presentation/i18n";
import {App} from "./presentation/workspace";
import {createHttpClient} from "./adapters/web/http-client";
const createClient=(callbacks)=>createHttpClient({fetch:window.fetch.bind(window),...callbacks});
createRoot(document.getElementById("root")).render(<I18nextProvider i18n={i18n}><App createClient={createClient}/></I18nextProvider>);
`,
  },
  bundle: true,
  write: false,
  format: "esm",
  outdir: "/bundle",
  entryNames: "editor",
  loader: { ".woff2": "dataurl", ".woff": "dataurl", ".ttf": "dataurl" },
});
const bundleJs = bundle.outputFiles[0].contents;

const assets = new Map();
for (const name of [
  "tokens.css",
  "themes.css",
  "components.css",
  "workspace.css",
  "editor.css",
  "integration.css",
  "workspace-shell.css",
  "workspace-calm.css",
  "workspace-patterns.css",
  "design-system.css",
  "vendor/theorvane/src/styles.css",
  "vendor/theorvane/tokens/tokens.css",
  "vendor/theorvane/themes/theorvane.css",
  "brand-mark-light.svg",
  "brand-mark-dark.svg",
]) {
  const file = join(root, "app/static", name);
  if (existsSync(file)) assets.set(name, readFileSync(file));
}
const iconsJs = readFileSync(join(root, "app/static/design-icons.js"));

function sha(value) {
  return createHash("sha256").update(String(value)).digest("hex");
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

function artifactRecord(id, version, kind, title, markdown) {
  return {
    id,
    version,
    kind,
    status: "current",
    rule_version: "local-excerpts-signals-v1",
    schema_version: "derived-artifact-v1",
    payload_sha256: sha(`payload:${id}:${version}`),
    payload: {
      title,
      markdown,
      signals: [],
      interpretation: "Markdown excerpts/signals only; no entity/fact extraction",
      untrusted_data: true,
    },
    untrusted_data: true,
    dependency_graph: [{ id, version, dependencies: [] }],
    sources: [
      {
        note_id: NOTE_A,
        revision: 2,
        content_sha256: sha("# Alpha\n\nBody"),
        projection_sha256: sha("projection"),
        sections: [],
      },
    ],
  };
}

function createGate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release: () => release(), arrived: false };
}

function createState(config = {}) {
  const noteA = {
    id: NOTE_A,
    workspace_id: WID,
    title: "Alpha target",
    body: "# Alpha\n\nBody",
    rev: 2,
    indexed: 2,
    updated: "2026-01-01T00:00:00Z",
  };
  const noteB = {
    id: NOTE_B,
    workspace_id: WID,
    title: "Beta target",
    body: "# Beta\n\nBody",
    rev: 3,
    indexed: 3,
    updated: "2026-01-02T00:00:00Z",
  };
  return {
    session: {
      csrf: "synthetic-csrf",
      workspace_id: WID,
      role: "owner",
      user: { id: "user-owner", username: "owner@example.invalid", display_name: "Owner", is_admin: true },
    },
    workspaces: [
      { id: WID, name: "Alpha workspace", role: "owner" },
      { id: WID2, name: "Beta workspace", role: "owner" },
    ],
    notesByWorkspace: new Map([
      [WID, [noteSummary(noteA), noteSummary(noteB)]],
      [WID2, []],
    ]),
    noteDetails: new Map([
      [NOTE_A, { ...noteA }],
      [NOTE_B, { ...noteB }],
    ]),
    artifacts: [
      artifactRecord(ARTIFACT_A, 2, "wiki", "Alpha summary artifact", "# Derived alpha"),
      artifactRecord(ARTIFACT_B, 3, "summary", "Beta summary artifact", "# Derived beta"),
    ],
    jobs: [{ note_id: NOTE_A, wanted: 2, attempts: 0, error: null, next_try: "2026-01-01T00:00:00Z" }],
    statusIndexed: 2,
    requests: [],
    previewProfile: config.previewProfile || "narrow",
    searchMode: config.searchMode || "ok",
    searchGate: null,
    previewGate: null,
    confirmGate: null,
    noteGate: null,
    writePermission: new Map(),
    failures: {},
    confirmReceiptOverride: undefined,
    confirmError: config.confirmError || null,
    previewError: config.previewError || null,
    currentProposal: null,
    commits: [],
  };
}

function narrowAudience() {
  return {
    source_common_readers: 2,
    target_readers: 2,
    added_readers: 0,
    added_editors: 0,
    added_link_scopes: [],
    public_read: false,
  };
}

function broadAudience() {
  return {
    source_common_readers: 1,
    target_readers: 4,
    added_readers: 3,
    added_editors: 2,
    added_link_scopes: [
      {
        kind: "share_link",
        scope_type: "note",
        access_mode: "public_read",
        role: "viewer",
        expires: null,
      },
      {
        kind: "share_link",
        scope_type: "workspace",
        access_mode: "invite",
        role: "editor",
        expires: "2027-01-01T00:00:00+00:00",
      },
      {
        kind: "mcp_delegation",
        scope_type: "workspace",
        role: "viewer",
        scopes: ["read", "search"],
        expires: null,
      },
    ],
    public_read: true,
  };
}

function proposalFor(state, requestBody) {
  const target = state.noteDetails.get(requestBody.canonical_target_note_id);
  if (!target) return null;
  const profile = state.previewProfile;
  const broad = profile === "broad";
  const diff = broad ? broadAudience() : narrowAudience();
  const identity = `${requestBody.derived_artifact_id}:${requestBody.derived_artifact_version}:${requestBody.canonical_target_note_id}:${target.rev}:${requestBody.mode}:${broad ? "broad" : "narrow"}`;
  const proposal = {
    workspace_id: state.session.workspace_id,
    derived_artifact_id: requestBody.derived_artifact_id,
    derived_artifact_version: requestBody.derived_artifact_version,
    derived_payload_sha256: sha(`payload:${requestBody.derived_artifact_id}:${requestBody.derived_artifact_version}`),
    generator_version: "derived-artifact-v1",
    rule_version: "local-excerpts-signals-v1",
    schema_version: "derived-artifact-v1",
    canonical_target_note_id: requestBody.canonical_target_note_id,
    expected_target_revision: target.rev,
    expected_revision: target.rev,
    expected_target_body_sha256: sha(target.body),
    expected_manual_annotations_rev: 0,
    mode: requestBody.mode,
    proposed_body_sha256: sha(`proposed:${target.id}:${requestBody.mode}`),
    unified_diff: `--- canonical/${target.id}@r${target.rev}\n+++ proposed/${target.id}@after-r${target.rev}\n@@ -1,2 +1,3 @@\n # Alpha\n-Body\n+Derived proposal line\n Body`,
    diff_sha256: sha(`diff:${target.id}:${requestBody.mode}`),
    preserves_bom: false,
    line_ending: "lf",
    ends_with_newline: true,
    source_preconditions: [
      { note_id: NOTE_A, revision: 2, body_sha256: sha("# Alpha\n\nBody") },
    ],
    required_access_version: 9,
    manual_annotations_untouched: true,
    requires_human_confirmation: true,
    automatic_write_allowed: false,
    sharing_policy_gate_pending: false,
    execution_status: "confirmation_gated",
    proposal_digest: sha(`proposal:${identity}`),
    confirmation_digest: sha(`confirmation:${identity}`),
    audience_diff_digest: sha(`audience:${identity}`),
    declassification_required: broad,
    audience_diff: diff,
  };
  if (typeof profile === "function") {
    return profile(structuredClone(proposal), requestBody, state);
  }
  return proposal;
}

const PREVIEW_KEYS = [
  "derived_artifact_id",
  "derived_artifact_version",
  "canonical_target_note_id",
  "expected_revision",
  "mode",
];
const CONFIRM_KEYS = [
  "derived_artifact_id",
  "derived_artifact_version",
  "canonical_target_note_id",
  "expected_revision",
  "confirmation_digest",
  "audience_diff_digest",
  "mode",
  "human_confirmed",
  "auto_apply",
  "modify_manual_annotations",
  "declassification_confirmed",
];

function exactKeys(body, keys) {
  return (
    body &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    Object.keys(body).sort().join("|") === [...keys].sort().join("|")
  );
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

let state = createState();

async function waitUntil(predicate, label, timeout = 4000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function workspaceFor(req) {
  const header = req.headers["x-workspace-id"];
  return typeof header === "string" && header ? header : state.session.workspace_id;
}

function recordRequest(req, url, body) {
  const entry = {
    method: req.method,
    path: url.pathname,
    search: url.search,
    headers: req.headers,
    body,
  };
  state.requests.push(entry);
  return entry;
}

async function handleApi(req, res, url) {
  const body = req.method === "GET" || req.method === "HEAD" ? undefined : await readJson(req);
  const entry = recordRequest(req, url, body);
  const path = url.pathname.replace(/^\/api/, "") || "/";
  const workspaceId = workspaceFor(req);
  const notes = state.notesByWorkspace.get(workspaceId) || [];
  const failure = state.failures[path];
  if (failure && (failure.method || req.method) === req.method) {
    return sendJson(res, failure.status, {
      code: failure.code || "synthetic_failure",
      detail: failure.detail || "Synthetic failure",
    });
  }

  if (path === "/session" && req.method === "GET") return sendJson(res, 200, state.session);
  if (path === "/logout" && req.method === "POST") return sendJson(res, 200, { ok: true });
  if (path === "/login" && req.method === "POST") {
    state.session = { ...state.session, csrf: "synthetic-csrf-2" };
    return sendJson(res, 200, {
      csrf: state.session.csrf,
      user: state.session.user,
      workspace_id: state.session.workspace_id,
      role: state.session.role,
    });
  }
  if (path === "/setup/status") return sendJson(res, 200, { enabled: false, signup_enabled: false });
  if (path === "/workspaces") return sendJson(res, 200, state.workspaces);
  if (path === "/shared-notes") return sendJson(res, 200, []);
  if (path === "/plugins/installed") return sendJson(res, 200, []);
  if (path === "/organization/settings") return sendJson(res, 200, { enabled: false, rev: 1 });
  if (path === "/jev/settings") {
    return sendJson(res, 200, { enabled: false, configured: false, sources: [] });
  }
  if (path === "/workspace/me/navigation") {
    return sendJson(res, 200, {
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
  if (path === "/agent/settings") {
    return sendJson(res, 200, {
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
  if (path === "/agent/models") return sendJson(res, 200, { config_id: null, groups: [] });
  if (path === "/agent/desktop-status") {
    return sendJson(res, 200, { running: true, connected: false, pending: false });
  }
  if (path === "/settings/awareness" && req.method === "GET") {
    return sendJson(res, 200, { opt_out: false, deployment_enabled: false, scope: "editors_only" });
  }
  if (path === "/status") {
    return sendJson(res, 200, {
      total: 2,
      indexed: state.statusIndexed,
      jobs: state.jobs,
      embedding: state.embedding ?? "Local MiniLM",
      revision: "test-rev",
    });
  }
  if (path === "/graph") {
    return sendJson(res, 200, {
      nodes: notes.map((note) => ({ id: note.id, title: note.title })),
      edges: [],
    });
  }
  if (path === "/databases") return sendJson(res, 200, []);
  if (path === "/preview-blocks") return sendJson(res, 200, { html: ["<p>Synthetic body</p>"] });
  if (path === "/notes" && req.method === "GET") return sendJson(res, 200, notes);
  if (path.startsWith("/backlinks/")) return sendJson(res, 200, []);

  const noteMatch = path.match(/^\/notes\/([^/]+)(\/[a-z]+)?$/);
  if (noteMatch && req.method === "GET") {
    const noteId = decodeURIComponent(noteMatch[1]);
    const suffix = noteMatch[2] || "";
    const note = state.noteDetails.get(noteId);
    if (!note) return sendJson(res, 404, { detail: "Note not found" });
    if (suffix === "") {
      if (state.noteGate && state.noteGate.noteId === noteId) {
        const gate = state.noteGate;
        state.noteGate = null;
        gate.arrived = true;
        await gate.promise;
      }
      const freshNote = state.noteDetails.get(noteId);
      if (!freshNote) return sendJson(res, 404, { detail: "Note not found" });
      return sendJson(res, 200, freshNote);
    }
    if (suffix === "/permissions") {
      return sendJson(res, 200, {
        id: noteId,
        read: true,
        write: state.writePermission.get(noteId) ?? true,
        admin: true,
        parent_id: null,
        restricted: false,
        grants: [],
      });
    }
    if (suffix === "/annotations") {
      return sendJson(res, 200, {
        manual: { rev: 0, tags: [], categories: [], related: [], suppressions: {} },
        related: [],
        derived: null,
      });
    }
  }
  const versionsMatch = path.match(/^\/notes\/([^/]+)\/versions$/);
  if (versionsMatch && req.method === "GET") {
    const noteId = decodeURIComponent(versionsMatch[1]);
    const note = state.noteDetails.get(noteId);
    if (!note) return sendJson(res, 404, { detail: "Note not found" });
    return sendJson(res, 200, {
      id: noteId,
      current_rev: note.rev,
      items: [],
      next_before_rev: null,
      collaborative: false,
    });
  }

  if (path === "/knowledge/artifacts" && req.method === "GET") {
    if (state.searchMode === "404") return sendJson(res, 404, { detail: "Not found" });
    if (state.searchMode === "error") return sendJson(res, 500, { detail: "Search failed" });
    const query = url.searchParams.get("q") || "";
    const needle = query.toLowerCase();
    const matches = state.artifacts.filter((artifact) => {
      if (!needle) return true;
      return `${artifact.payload.title}\n${artifact.payload.markdown}`.toLowerCase().includes(needle);
    });
    if (state.searchGate) {
      const gate = state.searchGate;
      state.searchGate = null;
      gate.arrived = true;
      await gate.promise;
    }
    return sendJson(res, 200, matches);
  }

  if (path === "/knowledge/adoptions/preview" && req.method === "POST") {
    if (!exactKeys(body, PREVIEW_KEYS)) {
      return sendJson(res, 400, {
        code: "invalid_adoption_request",
        detail: "Exact adoption request fields required",
      });
    }
    if (state.previewError) {
      const failure = state.previewError;
      state.previewError = null;
      return sendJson(res, failure.status, {
        code: failure.code || "preview_failed",
        detail: failure.detail || "Preview failed",
      });
    }
    const target = state.noteDetails.get(body.canonical_target_note_id);
    if (!target) {
      return sendJson(res, 403, {
        code: "write_denied",
        detail: "Live write permission on target note is required",
      });
    }
    if (target.rev !== body.expected_revision) {
      return sendJson(res, 409, {
        code: "precondition_stale",
        detail: "Target canonical revision changed; renewed preview required",
      });
    }
    const proposal = proposalFor(state, body);
    if (!proposal) {
      return sendJson(res, 400, {
        code: "invalid_adoption_request",
        detail: "Invalid adoption preview",
      });
    }
    if (state.previewGate) {
      const gate = state.previewGate;
      state.previewGate = null;
      gate.arrived = true;
      await gate.promise;
    }
    state.currentProposal = proposal;
    return sendJson(res, 200, { proposal });
  }

  if (path === "/knowledge/adoptions/confirm" && req.method === "POST") {
    if (!exactKeys(body, CONFIRM_KEYS)) {
      return sendJson(res, 400, {
        code: "invalid_adoption_request",
        detail: "Exact adoption confirmation fields required",
      });
    }
    if (body.human_confirmed !== true) {
      return sendJson(res, 409, {
        code: "human_confirmation_required",
        detail: "Explicit human confirmation is required",
      });
    }
    if (body.auto_apply !== false) {
      return sendJson(res, 409, {
        code: "automatic_write_forbidden",
        detail: "Automatic canonical writes are strictly forbidden",
      });
    }
    if (body.modify_manual_annotations !== false) {
      return sendJson(res, 409, {
        code: "manual_annotations_protected",
        detail: "Derived adoption cannot modify manual annotations",
      });
    }
    if (typeof body.declassification_confirmed !== "boolean") {
      return sendJson(res, 400, {
        code: "invalid_adoption_request",
        detail: "Invalid declassification_confirmed",
      });
    }
    if (state.confirmError) {
      const failure = state.confirmError;
      state.confirmError = null;
      return sendJson(res, failure.status, {
        code: failure.code,
        detail: failure.detail,
      });
    }
    const proposal = state.currentProposal;
    if (
      !proposal ||
      proposal.confirmation_digest !== body.confirmation_digest ||
      proposal.audience_diff_digest !== body.audience_diff_digest
    ) {
      return sendJson(res, 409, {
        code: "confirmation_digest_mismatch",
        detail: "Confirmation digest does not match reviewed proposal",
      });
    }
    if (proposal.declassification_required && body.declassification_confirmed !== true) {
      return sendJson(res, 409, {
        code: "human_confirmation_required",
        detail: "Explicit declassification confirmation is required",
      });
    }
    if (!proposal.declassification_required && body.declassification_confirmed !== false) {
      return sendJson(res, 409, {
        code: "confirmation_digest_mismatch",
        detail: "Declassification confirmation does not match the reviewed audience",
      });
    }
    if (state.confirmReceiptOverride !== undefined) {
      const override = state.confirmReceiptOverride;
      state.confirmReceiptOverride = undefined;
      return sendJson(
        res,
        200,
        typeof override === "function" ? override({ request: body, proposal }) : override,
      );
    }
    if (state.confirmGate) {
      const gate = state.confirmGate;
      state.confirmGate = null;
      gate.arrived = true;
      await gate.promise;
    }
    const target = state.noteDetails.get(body.canonical_target_note_id);
    if (!target) {
      return sendJson(res, 409, {
        code: "precondition_stale",
        detail: "Target canonical revision changed; renewed preview required",
      });
    }
    const newRevision = target.rev + 1;
    target.rev = newRevision;
    target.body = target.body + "\n\nDerived proposal line";
    target.indexed = newRevision;
    target.updated = "2026-01-03T00:00:00Z";
    const list = state.notesByWorkspace.get(target.workspace_id) || [];
    const summary = list.find((item) => item.id === target.id);
    if (summary) {
      summary.rev = newRevision;
      summary.indexed = newRevision;
      summary.updated = target.updated;
    }
    state.jobs = [];
    state.statusIndexed = newRevision;
    const result = {
      status: "committed",
      execution_status: "committed",
      proposal_digest: proposal.proposal_digest,
      confirmation_digest: proposal.confirmation_digest,
      audience_diff_digest: proposal.audience_diff_digest,
      declassification_required: proposal.declassification_required,
      declassification_confirmed: body.declassification_confirmed,
      target_note_id: target.id,
      derived_artifact_id: proposal.derived_artifact_id,
      derived_artifact_version: proposal.derived_artifact_version,
      mode: proposal.mode,
      expected_revision: proposal.expected_revision,
      revision: newRevision,
    };
    state.commits.push({ request: body, result });
    if (state.rawReceipt !== undefined) {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(typeof state.rawReceipt === "function" ? state.rawReceipt(result) : state.rawReceipt);
    }
    return sendJson(res, 200, result);
  }

  if (req.method === "GET") return sendJson(res, 200, []);
  return sendJson(res, 200, {});
}

const htmlCssFiles = [
  "tokens.css",
  "themes.css",
  "components.css",
  "workspace.css",
  "editor.css",
  "integration.css",
  "workspace-shell.css",
  "workspace-calm.css",
  "workspace-patterns.css",
  "design-system.css",
].filter((name) => assets.has(name));
const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="style-nonce" content="test-nonce"><title>Graphstead test</title>${htmlCssFiles
  .map((name) => `<link rel="stylesheet" href="/static/${name}">`)
  .join("")}<style>html,body{margin:0;background:var(--ground);color:var(--ink);font-family:var(--font)}#root{max-width:100%;}</style></head><body><div id="root"></div><script src="/static/design-icons.js"></script><script type="module" src="/static/editor.js"></script></body></html>`;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://127.0.0.1");
    const path = url.pathname;
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }
    if (path === "/static/editor.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(bundleJs);
      return;
    }
    if (path === "/static/design-icons.js") {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
      res.end(iconsJs);
      return;
    }
    if (path === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (path.startsWith("/static/")) {
      const name = path.slice("/static/".length);
      const data = assets.get(name);
      if (data) {
        res.writeHead(200, {
          "content-type": extname(name) === ".css" ? "text/css; charset=utf-8" : "text/plain",
        });
        res.end(data);
        return;
      }
    }
    if (path.startsWith("/api/")) {
      await handleApi(req, res, url);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain" });
    res.end("not found");
  } catch (error) {
    if (!res.writableEnded) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: String(error) }));
    }
  }
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: "chrome", headless: true });
let failures = 0;

async function newPage({
  width = 1440,
  height = 900,
  theme = "light",
  lang = "en",
  allowHttpConsoleErrors = false,
} = {}) {
  const page = await browser.newPage({
    locale: lang === "ko" ? "ko-KR" : "en-US",
    viewport: { width, height },
    colorScheme: theme,
  });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const text = message.text();
    if (allowHttpConsoleErrors && text.startsWith("Failed to load resource:")) return;
    errors.push(`console: ${text}`);
  });
  await page.addInitScript(
    ({ theme, lang }) => {
      localStorage.setItem("wiki-theme", theme);
      localStorage.setItem("graphstead-lang", lang);
    },
    { theme, lang },
  );
  page.__errors = errors;
  return page;
}

async function gotoApp(page, { workspace = WID, note = NOTE_A } = {}) {
  await page.goto(`${origin}/?workspace=${workspace}&note=${note}`);
  await page.locator("#note-title").waitFor();
}

async function openAdoptionPanel(page, width = 1440) {
  const toggle = page.locator('[data-context-toggle="true"]');
  if (width <= 699) {
    const sheetVisible = await page.locator(".sheet").isVisible().catch(() => false);
    if (!sheetVisible) {
      if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
      await page.locator(".sheet").waitFor();
    }
  } else if ((await toggle.getAttribute("aria-expanded")) !== "true") {
    await toggle.click();
  }
  const scope = width <= 699 ? page.locator(".sheet") : page.locator("#context");
  await scope.locator('[role="tab"]').filter({ hasText: "RAG" }).first().click();
  const picker = scope.locator(".adoption-picker");
  await picker.waitFor();
  return { scope, picker };
}

async function waitPreviewSettled(page) {
  await page.waitForFunction(() => {
    const picker = document.querySelector("[data-adoption-picker]");
    if (!picker) return false;
    if (picker.getAttribute("data-adoption-preview-busy") !== "false") return false;
    if (document.querySelector("[data-adoption-preview-error]")) return true;
    const preview = document.querySelector(".adoption-preview");
    return Boolean(preview);
  });
}

async function preparePreview(
  page,
  width = 1440,
  { artifactId = ARTIFACT_A, target = NOTE_A, mode = "append", query = "", checkboxes = false } = {},
) {
  const { picker } = await openAdoptionPanel(page, width);
  await picker.locator('[data-adoption-query="true"]').fill(query);
  await picker.locator('[data-adoption-search="true"]').click();
  await page.waitForFunction(
    () =>
      document.querySelector("[data-adoption-picker]")?.getAttribute("data-adoption-search-state") ===
      "ready",
  );
  await picker.locator('[data-adoption-artifact="true"]').selectOption(artifactId);
  await picker.locator('[data-adoption-target="true"]').selectOption(target);
  await picker.locator('[data-adoption-mode="true"]').selectOption(mode);
  await picker.locator('[data-adoption-load-preview="true"]').click();
  await waitPreviewSettled(page);
  if (checkboxes) {
    await page.locator('.adoption-preview [data-adoption-checkbox="human"]').check();
    const declassification = page.locator(
      '.adoption-preview [data-adoption-checkbox="declassification"]',
    );
    if ((await declassification.count()) > 0) await declassification.check();
  }
  return { picker };
}

function previewRequests() {
  return state.requests.filter((request) => request.path === "/api/knowledge/adoptions/preview");
}
function confirmRequests() {
  return state.requests.filter((request) => request.path === "/api/knowledge/adoptions/confirm");
}
function searchRequests() {
  return state.requests.filter((request) => request.path === "/api/knowledge/artifacts");
}
async function pickerDisabledCount(page) {
  return page.locator('[data-adoption-picker-disabled="true"]').count();
}
async function switchContextTab(page, width, label) {
  const scope = width <= 699 ? page.locator(".sheet") : page.locator("#context");
  await scope.locator('[role="tab"]').filter({ hasText: label }).first().click();
}

async function runScenario(name, fn) {
  try {
    await fn();
    console.log("PASS", name);
  } catch (error) {
    failures++;
    console.error("FAIL", name, error.stack || error);
  }
}

let activePage = null;

try {
  await runScenario("default-off 404 disabled state", async () => {
    state = createState({ searchMode: "404" });
    const page = (activePage = await newPage({ allowHttpConsoleErrors: true }));
    try {
      await gotoApp(page);
      const { picker } = await openAdoptionPanel(page);
      await picker.locator('[data-adoption-search="true"]').click();
      await page.waitForFunction(
        () =>
          document.querySelector("[data-adoption-picker]")?.getAttribute("data-adoption-search-state") ===
          "disabled",
      );
      assert.equal(await picker.locator('[data-adoption-picker-disabled="true"]').count(), 1);
      assert.equal(await picker.locator('[data-adoption-search="true"]').count(), 0);
      const preview = page.locator(".adoption-preview");
      await preview.waitFor();
      assert.equal(await preview.getAttribute("data-adoption-state"), "disabled");
      assert.ok((await preview.innerText()).includes("Derived adoption is off"));
      assert.equal(await page.locator(".adoption-submit").count(), 0);
      await page.waitForTimeout(60);
      assert.equal(previewRequests().length, 0);
      assert.equal(confirmRequests().length, 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("preview 404 disables default-off adoption", async () => {
    state = createState();
    state.previewError = { status: 404, detail: "Adoption unavailable" };
    const page = (activePage = await newPage({ allowHttpConsoleErrors: true }));
    try {
      await gotoApp(page);
      await preparePreview(page);
      const preview = page.locator(".adoption-preview");
      assert.equal(await preview.getAttribute("data-adoption-state"), "disabled");
      assert.equal(await preview.getAttribute("data-adoption-unavailable"), "true");
      assert.ok((await preview.innerText()).includes("Derived adoption is off"));
      assert.equal(await pickerDisabledCount(page), 1);
      assert.equal(previewRequests().length, 1);
      assert.equal(confirmRequests().length, 0);
    } finally {
      await page.close();
    }
  });

  await runScenario("artifact search narrow preview and confirm", async () => {
    state = createState();
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      const { picker } = await openAdoptionPanel(page);
      assert.equal(searchRequests().length, 0);
      await picker.locator('[data-adoption-query="true"]').fill("Alpha");
      await picker.locator('[data-adoption-search="true"]').click();
      await page.waitForFunction(
        () =>
          document.querySelector("[data-adoption-picker]")?.getAttribute("data-adoption-search-state") ===
          "ready",
      );
      assert.equal(searchRequests().length, 1);
      assert.equal(searchRequests()[0].search, "?q=Alpha");
      assert.equal(searchRequests()[0].headers["x-workspace-id"], WID);
      assert.equal(await picker.locator('[data-adoption-artifact="true"] option').count(), 2);
      await picker.locator('[data-adoption-artifact="true"]').selectOption(ARTIFACT_A);
      assert.equal(await picker.locator('[data-adoption-artifact-version="true"]').inputValue(), "2");
      await picker.locator('[data-adoption-target="true"]').selectOption(NOTE_A);
      await picker.locator('[data-adoption-mode="true"]').selectOption("append");
      await picker.locator('[data-adoption-load-preview="true"]').click();
      await waitPreviewSettled(page);
      const preview = page.locator(".adoption-preview");
      await preview.waitFor();
      assert.equal(await preview.getAttribute("data-adoption-state"), "ready");
      assert.equal(previewRequests().length, 1);
      assert.deepEqual(previewRequests()[0].body, {
        derived_artifact_id: ARTIFACT_A,
        derived_artifact_version: 2,
        canonical_target_note_id: NOTE_A,
        expected_revision: 2,
        mode: "append",
      });
      assert.equal(previewRequests()[0].headers["x-csrf"], "synthetic-csrf");
      assert.equal(previewRequests()[0].headers["x-workspace-id"], WID);
      assert.equal(
        await preview.getAttribute("data-adoption-declassification-required"),
        "false",
      );
      assert.equal(
        await preview.locator('[data-adoption-checkbox="declassification"]').count(),
        0,
      );
      assert.equal(
        await preview.locator('[data-audience-count="source_common_readers"]').innerText(),
        "2",
      );
      assert.equal(await preview.locator('[data-audience-count="target_readers"]').innerText(), "2");
      assert.equal(await preview.locator('[data-audience-count="added_readers"]').innerText(), "0");
      assert.equal(await preview.locator('[data-audience-count="added_editors"]').innerText(), "0");
      assert.equal(await preview.locator('[data-adoption-public-read="false"]').count(), 1);
      assert.ok((await preview.innerText()).includes("No declassification confirmation is required"));
      const human = preview.locator('[data-adoption-checkbox="human"]');
      const submit = preview.locator(".adoption-submit");
      assert.equal(await human.isChecked(), false);
      assert.equal(await submit.isDisabled(), true);
      await human.check();
      assert.equal(await submit.isDisabled(), false);
      const confirmIndex = state.requests.length;
      await submit.click();
      await preview.locator(".adoption-success").waitFor();
      assert.equal(confirmRequests().length, 1);
      assert.deepEqual(confirmRequests()[0].body, {
        derived_artifact_id: ARTIFACT_A,
        derived_artifact_version: 2,
        canonical_target_note_id: NOTE_A,
        expected_revision: 2,
        confirmation_digest: state.currentProposal.confirmation_digest,
        audience_diff_digest: state.currentProposal.audience_diff_digest,
        mode: "append",
        human_confirmed: true,
        auto_apply: false,
        modify_manual_annotations: false,
        declassification_confirmed: false,
      });
      assert.equal(confirmRequests()[0].headers["x-csrf"], "synthetic-csrf");
      assert.equal(confirmRequests()[0].headers["x-workspace-id"], WID);
      await waitUntil(
        () => {
          const after = state.requests.slice(confirmIndex);
          return (
            after.some((request) => request.method === "GET" && request.path === "/api/status") &&
            after.some((request) => request.method === "GET" && request.path === `/api/notes/${NOTE_A}`) &&
            after.some(
              (request) =>
                request.method === "GET" && request.path === `/api/notes/${NOTE_A}/versions`,
            )
          );
        },
        "post-confirm refresh requests",
      );
      await page.waitForFunction(
        () =>
          document.querySelector(".status")?.textContent?.includes("Revision 3") &&
          document.querySelector(".status")?.textContent?.includes("Index up to date"),
      );
      assert.equal(await preview.getAttribute("data-adoption-stale"), "false");
      assert.equal(await preview.locator(".adoption-banner.is-stale").count(), 0);
      assert.equal(await human.isChecked(), false);
      assert.equal(await submit.isDisabled(), true);
      await page.waitForTimeout(80);
      assert.equal(confirmRequests().length, 1);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("replace_body preview request", async () => {
    state = createState();
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, {
        artifactId: ARTIFACT_B,
        target: NOTE_B,
        mode: "replace_body",
      });
      assert.deepEqual(previewRequests()[0].body, {
        derived_artifact_id: ARTIFACT_B,
        derived_artifact_version: 3,
        canonical_target_note_id: NOTE_B,
        expected_revision: 3,
        mode: "replace_body",
      });
      const preview = page.locator(".adoption-preview");
      assert.ok((await preview.innerText()).includes("mode replace_body"));
      assert.ok((await preview.innerText()).includes("Beta target"));
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("broader audience declassification checkbox gates confirm", async () => {
    state = createState({ previewProfile: "broad" });
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440);
      const preview = page.locator(".adoption-preview");
      assert.equal(await preview.getAttribute("data-adoption-state"), "ready");
      assert.equal(await preview.getAttribute("data-adoption-declassification-required"), "true");
      const human = preview.locator('[data-adoption-checkbox="human"]');
      const declassification = preview.locator(
        '[data-adoption-checkbox="declassification"]',
      );
      const submit = preview.locator(".adoption-submit");
      assert.equal(await declassification.count(), 1);
      assert.equal(await declassification.isChecked(), false);
      assert.equal(await human.isChecked(), false);
      assert.equal(await submit.isDisabled(), true);
      const text = await preview.innerText();
      assert.ok(text.includes("Additional sharing requires explicit confirmation"));
      assert.ok(
        text.includes(
          "I authorize sharing this content with the additional readers, editors, share links, and MCP delegations shown above",
        ),
      );
      assert.equal(
        await preview.locator('[data-audience-count="source_common_readers"]').innerText(),
        "1",
      );
      assert.equal(await preview.locator('[data-audience-count="target_readers"]').innerText(), "4");
      assert.equal(await preview.locator('[data-audience-count="added_readers"]').innerText(), "3");
      assert.equal(await preview.locator('[data-audience-count="added_editors"]').innerText(), "2");
      assert.equal(
        await preview.locator('[data-adoption-public-read="true"]').count(),
        1,
      );
      const scopes = preview.locator("[data-adoption-scope-kind]");
      assert.equal(await scopes.count(), 3);
      assert.equal(await scopes.nth(0).getAttribute("data-adoption-scope-kind"), "share_link");
      const scope0 = await scopes.nth(0).innerText();
      assert.ok(scope0.includes("Share link"));
      assert.ok(scope0.includes("This page"));
      assert.ok(scope0.includes("Viewer"));
      assert.ok(scope0.includes("Public read"));
      assert.ok(scope0.includes("No expiry"));
      const scope1 = await scopes.nth(1).innerText();
      assert.ok(scope1.includes("Entire workspace"));
      assert.ok(scope1.includes("Editor"));
      assert.ok(scope1.includes("Invite"));
      assert.ok(scope1.includes("Expires"));
      assert.equal(await scopes.nth(2).getAttribute("data-adoption-scope-kind"), "mcp_delegation");
      const scope2 = await scopes.nth(2).innerText();
      assert.ok(scope2.includes("MCP delegation"));
      assert.ok(scope2.includes("read, search"));
      await human.check();
      assert.equal(await submit.isDisabled(), true);
      await preview.locator("form").evaluate((form) => form.requestSubmit());
      await page.waitForTimeout(50);
      assert.equal(confirmRequests().length, 0);
      await human.uncheck();
      await declassification.check();
      assert.equal(await submit.isDisabled(), true);
      await declassification.uncheck();
      await human.check();
      await declassification.check();
      assert.equal(await submit.isDisabled(), false);
      await submit.click();
      await preview.locator(".adoption-success").waitFor();
      assert.equal(confirmRequests().length, 1);
      assert.deepEqual(confirmRequests()[0].body, {
        derived_artifact_id: ARTIFACT_A,
        derived_artifact_version: 2,
        canonical_target_note_id: NOTE_A,
        expected_revision: 2,
        confirmation_digest: state.currentProposal.confirmation_digest,
        audience_diff_digest: state.currentProposal.audience_diff_digest,
        mode: "append",
        human_confirmed: true,
        auto_apply: false,
        modify_manual_annotations: false,
        declassification_confirmed: true,
      });
      assert.equal(await human.isChecked(), false);
      assert.equal(await declassification.isChecked(), false);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("malformed preview policy fields fail closed", async () => {
    state = createState();
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      const { picker } = await openAdoptionPanel(page);
      await picker.locator('[data-adoption-query="true"]').fill("");
      await picker.locator('[data-adoption-search="true"]').click();
      await page.waitForFunction(
        () =>
          document.querySelector("[data-adoption-picker]")?.getAttribute("data-adoption-search-state") ===
          "ready",
      );
      await picker.locator('[data-adoption-artifact="true"]').selectOption(ARTIFACT_A);
      await picker.locator('[data-adoption-target="true"]').selectOption(NOTE_A);
      const variants = [
        ["gate pending", (p) => { p.sharing_policy_gate_pending = true; }],
        ["missing audience digest", (p) => { delete p.audience_diff_digest; }],
        ["bad declassification type", (p) => { p.declassification_required = "true"; }],
        ["bad audience diff", (p) => { p.audience_diff.added_link_scopes = null; }],
        ["inconsistent declassification", (p) => { p.declassification_required = true; }],
        ["negative count", (p) => { p.audience_diff.added_readers = -1; }],
        ["bad digest format", (p) => { p.audience_diff_digest = "not-a-digest"; }],
        ["wrong execution status", (p) => { p.execution_status = "preview_only_disabled"; }],
        ["missing audience diff", (p) => { delete p.audience_diff; }],
        ["malformed source preconditions", (p) => { p.source_preconditions = [{ note_id: NOTE_A }]; }],
        [
          "contradictory common readers",
          (p) => {
            p.declassification_required = false;
            p.audience_diff = {
              source_common_readers: 2,
              target_readers: 5,
              added_readers: 0,
              added_editors: 0,
              added_link_scopes: [],
              public_read: false,
            };
          },
        ],
        [
          "added public link with public_read false",
          (p) => {
            p.declassification_required = true;
            p.audience_diff = {
              source_common_readers: 2,
              target_readers: 3,
              added_readers: 1,
              added_editors: 0,
              added_link_scopes: [
                {
                  kind: "share_link",
                  scope_type: "note",
                  access_mode: "public_read",
                  role: "viewer",
                  expires: null,
                },
              ],
              public_read: false,
            };
          },
        ],
        [
          "declassification false with additions",
          (p) => {
            p.declassification_required = false;
            p.audience_diff = {
              source_common_readers: 2,
              target_readers: 4,
              added_readers: 1,
              added_editors: 0,
              added_link_scopes: [],
              public_read: false,
            };
          },
        ],
      ];
      for (const [label, mutate] of variants) {
        state.previewProfile = (base) => {
          const copy = structuredClone(base);
          mutate(copy);
          return copy;
        };
        await picker.locator('[data-adoption-load-preview="true"]').click();
        await waitPreviewSettled(page);
        const preview = page.locator(".adoption-preview");
        await preview.waitFor();
        assert.equal(await preview.getAttribute("data-adoption-state"), "invalid", label);
        assert.equal(await preview.getAttribute("data-adoption-invalid"), "true", label);
        assert.equal(await preview.locator(".adoption-submit").count(), 0, label);
        assert.equal(await preview.locator('input[type="checkbox"]').count(), 0, label);
        const text = await preview.innerText();
        assert.ok(text.includes("Preview cannot be confirmed"), label);
        assert.ok(text.includes("malformed policy data"), label);
        await page.waitForTimeout(30);
        assert.equal(confirmRequests().length, 0, label);
      }
      assert.equal(previewRequests().length, variants.length);
      assert.equal(confirmRequests().length, 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("reset checked proposal on artifact version target mode and note changes", async () => {
    state = createState({ previewProfile: "broad" });
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      let preview = page.locator(".adoption-preview");
      assert.equal(await preview.locator('[data-adoption-checkbox="human"]').isChecked(), true);
      assert.equal(
        await preview.locator('[data-adoption-checkbox="declassification"]').isChecked(),
        true,
      );
      let picker = page.locator("#context .adoption-picker");
      await picker.locator('[data-adoption-artifact="true"]').selectOption(ARTIFACT_B);
      await page.waitForFunction(() => !document.querySelector(".adoption-preview"));
      assert.equal(await picker.locator('[data-adoption-artifact-version="true"]').inputValue(), "3");
      assert.equal(await picker.locator('[data-adoption-preview-error]').count(), 0);

      await preparePreview(page, 1440, { checkboxes: true });
      picker = page.locator("#context .adoption-picker");
      await picker.locator('[data-adoption-artifact-version="true"]').fill("3");
      await page.waitForFunction(() => !document.querySelector(".adoption-preview"));
      await picker.locator('[data-adoption-artifact="true"]').selectOption(ARTIFACT_A);
      assert.equal(await picker.locator('[data-adoption-artifact-version="true"]').inputValue(), "2");
      assert.equal(await page.locator(".adoption-preview").count(), 0);

      await preparePreview(page, 1440, { checkboxes: true });
      picker = page.locator("#context .adoption-picker");
      await picker.locator('[data-adoption-target="true"]').selectOption(NOTE_B);
      await page.waitForFunction(() => !document.querySelector(".adoption-preview"));
      assert.equal(await picker.locator('[data-adoption-preview-error]').count(), 0);

      await preparePreview(page, 1440, { checkboxes: true });
      picker = page.locator("#context .adoption-picker");
      await picker.locator('[data-adoption-mode="true"]').selectOption("replace_body");
      await page.waitForFunction(() => !document.querySelector(".adoption-preview"));
      assert.equal(await picker.locator('[data-adoption-preview-error]').count(), 0);

      await preparePreview(page, 1440, { checkboxes: true });
      await page.locator(`[role="treeitem"][data-note-id="${NOTE_B}"]`).click();
      await page.waitForFunction(
        () => document.querySelector("#note-title")?.value === "Beta target",
      );
      await openAdoptionPanel(page);
      picker = page.locator("#context .adoption-picker");
      assert.equal(await picker.locator('[data-adoption-artifact="true"]').inputValue(), "");
      assert.equal(await picker.locator('[data-adoption-artifact-version="true"]').inputValue(), "");
      assert.equal(await picker.locator('[data-adoption-target="true"]').inputValue(), "");
      assert.equal(
        await picker.getAttribute("data-adoption-search-state"),
        "idle",
      );
      assert.equal(await page.locator(".adoption-preview").count(), 0);
      assert.equal(await picker.locator('[data-adoption-preview-error]').count(), 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("reset checked proposal on workspace and session change", async () => {
    state = createState({ previewProfile: "broad" });
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      await page.locator(".ws-trigger").click();
      await page.locator(".ws-menu .ws-item").filter({ hasText: "Beta workspace" }).click();
      await page.waitForFunction(
        () => document.querySelector(".ws-trigger-name")?.textContent === "Beta workspace",
      );
      await openAdoptionPanel(page);
      let picker = page.locator("#context .adoption-picker");
      assert.equal(await picker.locator('[data-adoption-artifact="true"]').inputValue(), "");
      assert.equal(await picker.locator('[data-adoption-target="true"]').inputValue(), "");
      assert.equal(await picker.getAttribute("data-adoption-search-state"), "idle");
      assert.equal(await page.locator(".adoption-preview").count(), 0);
      await page.locator(".ws-trigger").click();
      await page.locator(".ws-menu .ws-item").filter({ hasText: "Alpha workspace" }).click();
      await page.waitForFunction(
        () => document.querySelector(".ws-trigger-name")?.textContent === "Alpha workspace",
      );
      await page.locator(`[role="treeitem"][data-note-id="${NOTE_A}"]`).click();
      await page.locator("#note-title").waitFor();
      await preparePreview(page, 1440, { checkboxes: true });
      await page.locator(".account").click();
      await page
        .locator(".account-menu [role='menuitem']")
        .filter({ hasText: "Sign out" })
        .click();
      await page.locator(".login-pane").waitFor();
      await page.locator('input[name="username"]').fill("owner@example.invalid");
      await page.locator('input[name="password"]').fill("synthetic-password-123");
      await page.locator('button[type="submit"]').click();
      await page.locator("#side").waitFor();
      await page.waitForFunction(() => !document.querySelector(".login-pane"));
      await openAdoptionPanel(page);
      picker = page.locator("#context .adoption-picker");
      assert.equal(await picker.locator('[data-adoption-artifact="true"]').inputValue(), "");
      assert.equal(await picker.locator('[data-adoption-target="true"]').inputValue(), "");
      assert.equal(await picker.getAttribute("data-adoption-search-state"), "idle");
      assert.equal(await page.locator(".adoption-preview").count(), 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("403 409 400 confirm errors are sanitized with zero auto-retry", async () => {
    const cases = [
      {
        name: "409 stale",
        error: { status: 409, code: "precondition_stale", detail: "SECRET_DETAIL_STALE" },
        expected: "The target revision or proposal digest changed. Refresh the preview before confirming.",
        state: "stale",
      },
      {
        name: "409 conflict",
        error: { status: 409, code: "confirmation_digest_mismatch", detail: "SECRET_DETAIL_CONFLICT" },
        expected: "The proposal could not be confirmed because its preconditions changed. Refresh the preview and try again.",
        state: "stale",
      },
      {
        name: "403 forbidden",
        error: { status: 403, code: "write_denied", detail: "SECRET_DETAIL_FORBIDDEN" },
        expected: "You no longer have permission to confirm this proposal.",
        state: "forbidden",
      },
      {
        name: "400 invalid",
        error: { status: 400, code: "invalid_adoption_request", detail: "SECRET_DETAIL_INVALID" },
        expected: "The confirmation request was rejected as invalid. Refresh the preview and try again.",
        state: "invalid",
      },
    ];
    for (const item of cases) {
      state = createState({ previewProfile: "broad" });
      const page = (activePage = await newPage({ allowHttpConsoleErrors: true }));
      try {
        await gotoApp(page);
        await preparePreview(page, 1440, { checkboxes: true });
        state.confirmError = { ...item.error };
        const preview = page.locator(".adoption-preview");
        const submit = preview.locator(".adoption-submit");
        const human = preview.locator('[data-adoption-checkbox="human"]');
        const declassification = preview.locator(
          '[data-adoption-checkbox="declassification"]',
        );
        await submit.click();
        await preview.locator(".adoption-error").waitFor();
        assert.equal(confirmRequests().length, 1, item.name);
        assert.equal(await preview.getAttribute("data-adoption-state"), item.state, item.name);
        assert.equal(await preview.locator(".adoption-error").innerText(), item.expected, item.name);
        assert.equal((await preview.innerText()).includes("SECRET_DETAIL"), false, item.name);
        assert.equal(await human.isChecked(), false, item.name);
        assert.equal(await declassification.isChecked(), false, item.name);
        assert.equal(await submit.isDisabled(), true, item.name);
        await page.waitForTimeout(120);
        assert.equal(confirmRequests().length, 1, item.name);
        assert.deepEqual(page.__errors, [], item.name);
      } finally {
        await page.close();
      }
    }
  });

  await runScenario("stale preview response ignored after selection change", async () => {
    state = createState();
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      const { picker } = await openAdoptionPanel(page);
      await picker.locator('[data-adoption-search="true"]').click();
      await page.waitForFunction(
        () =>
          document.querySelector("[data-adoption-picker]")?.getAttribute("data-adoption-search-state") ===
          "ready",
      );
      await picker.locator('[data-adoption-artifact="true"]').selectOption(ARTIFACT_A);
      await picker.locator('[data-adoption-target="true"]').selectOption(NOTE_A);
      const gate = createGate();
      state.previewGate = gate;
      await picker.locator('[data-adoption-load-preview="true"]').click();
      await waitUntil(() => gate.arrived, "held preview arrival");
      await picker.locator('[data-adoption-artifact="true"]').selectOption(ARTIFACT_B);
      assert.equal(await page.locator(".adoption-preview").count(), 0);
      await picker.locator('[data-adoption-load-preview="true"]').click();
      await waitPreviewSettled(page);
      const preview = page.locator(".adoption-preview");
      const freshDigest = await preview.locator("[data-adoption-digest]").getAttribute("data-adoption-digest");
      assert.ok(freshDigest);
      assert.equal(previewRequests().length, 2);
      gate.release();
      await page.waitForTimeout(120);
      assert.equal(
        await preview.locator("[data-adoption-digest]").getAttribute("data-adoption-digest"),
        freshDigest,
      );
      assert.equal(await preview.getAttribute("data-adoption-state"), "ready");
      assert.equal(await preview.locator('[data-adoption-checkbox="human"]').isChecked(), false);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("stale search response ignored after workspace switch", async () => {
    state = createState();
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      let { picker } = await openAdoptionPanel(page);
      const gate = createGate();
      state.searchGate = gate;
      await picker.locator('[data-adoption-search="true"]').click();
      await waitUntil(() => gate.arrived, "held search arrival");
      await page.locator(".ws-trigger").click();
      await page.locator(".ws-menu .ws-item").filter({ hasText: "Beta workspace" }).click();
      await page.waitForFunction(
        () => document.querySelector(".ws-trigger-name")?.textContent === "Beta workspace",
      );
      await openAdoptionPanel(page);
      picker = page.locator("#context .adoption-picker");
      gate.release();
      await page.waitForTimeout(120);
      assert.equal(await picker.getAttribute("data-adoption-search-state"), "idle");
      assert.equal(await picker.locator('[data-adoption-artifact="true"] option').count(), 1);
      assert.equal(await page.locator(".adoption-preview").count(), 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("stale confirm response ignored after note context switch", async () => {
    state = createState({ previewProfile: "broad" });
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      const preview = page.locator(".adoption-preview");
      const gate = createGate();
      state.confirmGate = gate;
      await preview.locator(".adoption-submit").click();
      await waitUntil(() => gate.arrived, "held confirm arrival");
      await page.locator(`[role="treeitem"][data-note-id="${NOTE_B}"]`).click();
      await page.waitForFunction(
        () => document.querySelector("#note-title")?.value === "Beta target",
      );
      const statusBefore = state.requests.filter(
        (request) => request.method === "GET" && request.path === "/api/status",
      ).length;
      const versionsBefore = state.requests.filter(
        (request) => request.method === "GET" && request.path === `/api/notes/${NOTE_A}/versions`,
      ).length;
      gate.release();
      await page.waitForTimeout(150);
      assert.equal(confirmRequests().length, 1);
      assert.equal(
        state.requests.filter((request) => request.method === "GET" && request.path === "/api/status")
          .length,
        statusBefore,
      );
      assert.equal(
        state.requests.filter(
          (request) =>
            request.method === "GET" && request.path === `/api/notes/${NOTE_A}/versions`,
        ).length,
        versionsBefore,
      );
      assert.equal(await page.locator(".adoption-preview .adoption-success").count(), 0);
      assert.equal(await page.locator(".adoption-preview").count(), 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("local edits block confirm dispatch before submit", async () => {
    state = createState({ previewProfile: "broad" });
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      const preview = page.locator(".adoption-preview");
      const title = page.locator("#note-title");
      await title.fill("Unsaved local title");
      await preview.locator(".adoption-submit").click();
      await preview.locator(".adoption-error").waitFor();
      assert.equal(confirmRequests().length, 0);
      assert.equal(await title.inputValue(), "Unsaved local title");
      assert.equal(
        await preview.locator(".adoption-error").innerText(),
        "This note has unsaved local edits, an active composition, or a pending save. Save or discard your draft before confirming adoption, then load a new preview.",
      );
      assert.equal(await preview.getAttribute("data-adoption-retired"), "true");
      assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);
      assert.equal(
        await preview.locator('[data-adoption-checkbox="human"]').isChecked(),
        false,
      );
      await page.waitForTimeout(80);
      assert.equal(confirmRequests().length, 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("active composition blocks confirm dispatch", async () => {
    state = createState({ previewProfile: "narrow" });
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      const preview = page.locator(".adoption-preview");
      await page.evaluate(() => document.dispatchEvent(new Event("compositionstart")));
      await preview.locator(".adoption-submit").click();
      await preview.locator(".adoption-error").waitFor();
      assert.equal(confirmRequests().length, 0);
      assert.ok((await preview.locator(".adoption-error").innerText()).includes("active composition"));
      await page.evaluate(() => document.dispatchEvent(new Event("compositionend")));
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("local edits made during held post-confirm refresh are preserved", async () => {
    state = createState({ previewProfile: "broad" });
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      const preview = page.locator(".adoption-preview");
      const gate = { ...createGate(), noteId: NOTE_A };
      state.noteGate = gate;
      await preview.locator(".adoption-submit").click();
      await waitUntil(() => gate.arrived, "held note refresh arrival");
      assert.equal(confirmRequests().length, 1);
      const title = page.locator("#note-title");
      await title.fill("Edited during refresh");
      gate.release();
      await preview.locator(".adoption-success").waitFor();
      await preview.locator(".adoption-warning").waitFor();
      assert.equal(
        await preview.locator(".adoption-warning").first().innerText(),
        "The adoption was committed on the server, but local edits or a newer revision were detected. Your local draft was preserved and was not overwritten.",
      );
      assert.equal(await title.inputValue(), "Edited during refresh");
      assert.equal(await preview.getAttribute("data-adoption-stale"), "false");
      assert.equal(await preview.locator(".adoption-banner.is-stale").count(), 0);
      assert.equal(confirmRequests().length, 1);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("newer revision during held post-confirm refresh is not overwritten", async () => {
    state = createState({ previewProfile: "narrow" });
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      const preview = page.locator(".adoption-preview");
      const gate = { ...createGate(), noteId: NOTE_A };
      state.noteGate = gate;
      await preview.locator(".adoption-submit").click();
      await waitUntil(() => gate.arrived, "held note refresh arrival");
      const fresher = state.noteDetails.get(NOTE_A);
      fresher.rev = 4;
      fresher.body = "# Alpha\n\nNewer server body";
      gate.release();
      await preview.locator(".adoption-success").waitFor();
      await preview.locator(".adoption-warning").waitFor();
      assert.ok(
        (await preview.locator(".adoption-warning").first().innerText()).includes(
          "local draft was preserved and was not overwritten",
        ),
      );
      assert.equal(await page.locator("#note-title").inputValue(), "Alpha target");
      assert.ok((await page.locator(".status").innerText()).includes("Revision 2"));
      assert.equal(await preview.locator(".adoption-banner.is-stale").count(), 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("binding mismatch preview fails closed", async () => {
    state = createState();
    state.previewProfile = (base) => ({ ...base, canonical_target_note_id: NOTE_B });
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      const { picker } = await openAdoptionPanel(page);
      await picker.locator('[data-adoption-search="true"]').click();
      await page.waitForFunction(
        () =>
          document.querySelector("[data-adoption-picker]")?.getAttribute("data-adoption-search-state") ===
          "ready",
      );
      await picker.locator('[data-adoption-artifact="true"]').selectOption(ARTIFACT_A);
      await picker.locator('[data-adoption-target="true"]').selectOption(NOTE_A);
      await picker.locator('[data-adoption-load-preview="true"]').click();
      await waitPreviewSettled(page);
      assert.equal(await page.locator(".adoption-preview").count(), 0);
      assert.equal(
        await page.locator("[data-adoption-preview-error]").innerText(),
        "The preview response did not match the selected artifact, version, target, mode, and revision. Nothing can be confirmed.",
      );
      assert.equal(confirmRequests().length, 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("removed target clears preview after list refresh", async () => {
    state = createState();
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { target: NOTE_B });
      assert.equal(await page.locator(".adoption-preview").count(), 1);
      const list = state.notesByWorkspace.get(WID);
      state.notesByWorkspace.set(
        WID,
        list.filter((item) => item.id !== NOTE_B),
      );
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await page.waitForFunction(
        () =>
          document.querySelector('[data-adoption-target="true"]')?.value === "" &&
          !document.querySelector(".adoption-preview"),
      );
      const picker = page.locator("#context .adoption-picker");
      assert.equal(await picker.locator('[data-adoption-target="true"] option').count(), 2);
      assert.equal(
        await picker.locator(`[data-adoption-target="true"] option[value="${NOTE_B}"]`).count(),
        0,
      );
      assert.equal(await picker.locator('[data-adoption-load-preview="true"]').isDisabled(), true);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("search failure and overlapping search clear obsolete selections", async () => {
    state = createState();
    const page = (activePage = await newPage({ allowHttpConsoleErrors: true }));
    try {
      await gotoApp(page);
      const { picker } = await openAdoptionPanel(page);
      await picker.locator('[data-adoption-search="true"]').click();
      await page.waitForFunction(
        () =>
          document.querySelector("[data-adoption-picker]")?.getAttribute("data-adoption-search-state") ===
          "ready",
      );
      await picker.locator('[data-adoption-artifact="true"]').selectOption(ARTIFACT_A);
      await picker.locator('[data-adoption-target="true"]').selectOption(NOTE_A);
      await picker.locator('[data-adoption-load-preview="true"]').click();
      await waitPreviewSettled(page);
      assert.equal(previewRequests().length, 1);
      state.searchMode = "error";
      await picker.locator('[data-adoption-search="true"]').click();
      await page.waitForFunction(
        () =>
          document.querySelector("[data-adoption-picker]")?.getAttribute("data-adoption-search-state") ===
          "error",
      );
      assert.equal(await picker.locator('[data-adoption-artifact="true"]').inputValue(), "");
      assert.equal(await picker.locator('[data-adoption-artifact-version="true"]').inputValue(), "");
      assert.equal(await page.locator(".adoption-preview").count(), 0);
      assert.equal(await picker.locator('[data-adoption-load-preview="true"]').isDisabled(), true);
      await page.waitForTimeout(50);
      assert.equal(previewRequests().length, 1);

      state.searchMode = "ok";
      await picker.locator('[data-adoption-search="true"]').click();
      await page.waitForFunction(
        () =>
          document.querySelector("[data-adoption-picker]")?.getAttribute("data-adoption-search-state") ===
          "ready",
      );
      await picker.locator('[data-adoption-artifact="true"]').selectOption(ARTIFACT_A);
      const gate = createGate();
      state.searchGate = gate;
      await picker.locator('[data-adoption-query="true"]').fill("Alpha");
      await picker.locator('[data-adoption-search="true"]').click();
      await waitUntil(() => gate.arrived, "held overlapping search arrival");
      assert.equal(
        await picker.locator('[data-adoption-load-preview="true"]').isDisabled(),
        true,
      );
      await picker.locator('[data-adoption-artifact="true"]').selectOption(ARTIFACT_B);
      gate.release();
      await page.waitForFunction(
        () =>
          document.querySelector("[data-adoption-picker]")?.getAttribute("data-adoption-search-state") ===
            "ready" &&
          document.querySelector('[data-adoption-artifact="true"]')?.value === "",
      );
      assert.equal(await picker.locator('[data-adoption-artifact-version="true"]').inputValue(), "");
      assert.equal(await page.locator(".adoption-preview").count(), 0);
      assert.equal(await picker.locator('[data-adoption-load-preview="true"]').isDisabled(), true);
      await page.waitForTimeout(50);
      assert.equal(previewRequests().length, 1);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  for (const change of ["removed", "advanced"]) {
    await runScenario(`focus invalidates checked active target when ${change}`, async () => {
      state = createState();
      const page = (activePage = await newPage());
      try {
        await gotoApp(page);
        const { picker } = await preparePreview(page, 1440, { checkboxes: true });
        assert.equal(await page.locator(".adoption-submit").isEnabled(), true);
        const list = state.notesByWorkspace.get(WID);
        if (change === "removed") {
          state.notesByWorkspace.set(WID, list.filter((item) => item.id !== NOTE_A));
        } else {
          list.find((item) => item.id === NOTE_A).rev = 9;
        }
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.locator(".adoption-preview").waitFor({ state: "detached" });
        const option = picker.locator(`[data-adoption-target] option[value="${NOTE_A}"]`);
        assert.equal(await picker.locator("[data-adoption-target]").inputValue(), "");
        assert.equal(await picker.locator("[data-adoption-load-preview]").isDisabled(), true);
        if (change === "removed") {
          assert.equal(await option.count(), 0);
        } else {
          assert.match(await option.innerText(), /v9$/);
        }
        assert.equal(confirmRequests().length, 0);
        assert.deepEqual(page.__errors, []);
      } finally {
        await page.close();
      }
    });
  }

  await runScenario("known read-only active target is excluded", async () => {
    state = createState();
    state.writePermission.set(NOTE_A, false);
    state.notesByWorkspace.set(WID, state.notesByWorkspace.get(WID).filter((n) => n.id === NOTE_A));
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      const { picker } = await openAdoptionPanel(page);
      await picker.getByText("No saved writable pages are available.").waitFor();
      assert.equal(await picker.locator("[data-adoption-target] option").count(), 1);
      assert.equal(await picker.locator("[data-adoption-target]").isDisabled(), true);
      assert.equal(await picker.locator("[data-adoption-load-preview]").isDisabled(), true);
      assert.equal(previewRequests().length, 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("inactive read-only target is blocked by live permissions before preview", async () => {
    state = createState();
    state.writePermission.set(NOTE_B, false);
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      const { picker } = await preparePreview(page, 1440, { target: NOTE_B });
      const permissions = state.requests.filter((r) => r.path === `/api/notes/${NOTE_B}/permissions`);
      assert.equal(permissions.length, 1);
      assert.equal(permissions[0].method, "GET");
      assert.equal(permissions[0].headers["x-workspace-id"], WID);
      assert.match(await picker.locator("[data-adoption-preview-error]").innerText(), /Nothing was previewed/);
      assert.equal(previewRequests().length, 0);
      assert.equal(confirmRequests().length, 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("rejected proposal stays retired across RAG tab switches", async () => {
    state = createState({ previewProfile: "broad" });
    const page = (activePage = await newPage({ allowHttpConsoleErrors: true }));
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      let preview = page.locator(".adoption-preview");
      state.confirmError = {
        status: 403,
        code: "write_denied",
        detail: "SECRET_TAB_RETIRE",
      };
      await preview.locator(".adoption-submit").click();
      await preview.locator(".adoption-error").waitFor();
      assert.equal(confirmRequests().length, 1);
      await switchContextTab(page, 1440, "Connections");
      await page.locator(".adoption-preview").waitFor({ state: "detached" });
      await switchContextTab(page, 1440, "RAG");
      preview = page.locator(".adoption-preview");
      await preview.waitFor();
      assert.equal(await preview.getAttribute("data-adoption-retired"), "true");
      assert.equal(
        await preview.locator(".adoption-error").innerText(),
        "You no longer have permission to confirm this proposal.",
      );
      assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);
      assert.equal(
        await preview.locator('[data-adoption-checkbox="human"]').isDisabled(),
        true,
      );
      await preview.locator("form").evaluate((form) => form.requestSubmit());
      await page.waitForTimeout(80);
      assert.equal(confirmRequests().length, 1);
      assert.equal(previewRequests().length, 1);
      await page.locator("#context [data-adoption-load-preview]").click();
      await waitPreviewSettled(page);
      preview = page.locator(".adoption-preview");
      await preview.waitFor();
      assert.equal(previewRequests().length, 2);
      assert.equal(await preview.getAttribute("data-adoption-retired"), "false");
      assert.equal(await preview.getAttribute("data-adoption-state"), "ready");
      assert.equal(await preview.locator(".adoption-error").count(), 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("in-flight confirm survives RAG tab switch and completes refresh", async () => {
    state = createState({ previewProfile: "broad" });
    const page = (activePage = await newPage());
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      let preview = page.locator(".adoption-preview");
      const gate = createGate();
      state.confirmGate = gate;
      const confirmIndex = state.requests.length;
      await preview.locator(".adoption-submit").click();
      await waitUntil(() => gate.arrived, "held confirm arrival");
      await switchContextTab(page, 1440, "Connections");
      await page.locator(".adoption-preview").waitFor({ state: "detached" });
      await switchContextTab(page, 1440, "RAG");
      preview = page.locator(".adoption-preview");
      await preview.waitFor();
      assert.equal(await preview.getAttribute("data-adoption-pending"), "true");
      assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);
      assert.equal(
        await preview.locator('[data-adoption-checkbox="human"]').isDisabled(),
        true,
      );
      gate.release();
      await preview.locator(".adoption-success").waitFor();
      await waitUntil(
        () => {
          const after = state.requests.slice(confirmIndex);
          return (
            after.some((request) => request.method === "GET" && request.path === "/api/status") &&
            after.some((request) => request.method === "GET" && request.path === `/api/notes/${NOTE_A}`) &&
            after.some(
              (request) =>
                request.method === "GET" && request.path === `/api/notes/${NOTE_A}/versions`,
            )
          );
        },
        "post-confirm refresh after tab switch",
      );
      assert.equal(confirmRequests().length, 1);
      assert.equal(await preview.getAttribute("data-adoption-stale"), "false");
      assert.equal(await preview.locator(".adoption-banner.is-stale").count(), 0);
      assert.equal(await preview.locator(".adoption-warning").count(), 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("status 500 after confirm still refreshes note and warns safely", async () => {
    state = createState();
    const page = (activePage = await newPage({ allowHttpConsoleErrors: true }));
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      const preview = page.locator(".adoption-preview");
      const confirmIndex = state.requests.length;
      state.failures["/status"] = {
        status: 500,
        detail: "SECRET_STATUS_DETAIL_500",
      };
      await preview.locator(".adoption-submit").click();
      await preview.locator(".adoption-success").waitFor();
      await preview.locator(".adoption-warning").waitFor();
      assert.equal(
        await preview.locator(".adoption-warning").innerText(),
        "Adoption was confirmed, but some page data could not be refreshed. Reload to verify the latest note, history, and job state.",
      );
      assert.equal((await preview.innerText()).includes("SECRET_STATUS_DETAIL_500"), false);
      assert.equal((await page.locator("body").innerText()).includes("SECRET_STATUS_DETAIL_500"), false);
      assert.equal(confirmRequests().length, 1);
      assert.ok(
        (await page.locator(".status").innerText()).includes("Revision 3"),
      );
      assert.ok(
        state.requests
          .slice(confirmIndex)
          .some((request) => request.method === "GET" && request.path === `/api/notes/${NOTE_A}`),
      );
      assert.equal(await preview.locator(".adoption-banner.is-stale").count(), 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("versions 500 after confirm warns safely without hiding note reload", async () => {
    state = createState();
    const page = (activePage = await newPage({ allowHttpConsoleErrors: true }));
    try {
      await gotoApp(page);
      await preparePreview(page, 1440, { checkboxes: true });
      const preview = page.locator(".adoption-preview");
      state.failures[`/notes/${NOTE_A}/versions`] = {
        status: 500,
        detail: "SECRET_VERSIONS_DETAIL_500",
      };
      await preview.locator(".adoption-submit").click();
      await preview.locator(".adoption-success").waitFor();
      await preview.locator(".adoption-warning").waitFor();
      assert.equal(
        await preview.locator(".adoption-warning").innerText(),
        "Adoption was confirmed, but some page data could not be refreshed. Reload to verify the latest note, history, and job state.",
      );
      assert.equal((await page.locator("body").innerText()).includes("SECRET_VERSIONS_DETAIL_500"), false);
      assert.equal(confirmRequests().length, 1);
      assert.ok(
        (await page.locator(".status").innerText()).includes("Revision 3"),
      );
      assert.ok(
        state.requests.some(
          (request) =>
            request.method === "GET" && request.path === `/api/notes/${NOTE_A}/versions`,
        ),
      );
      assert.equal(await preview.locator(".adoption-banner.is-stale").count(), 0);
      assert.deepEqual(page.__errors, []);
    } finally {
      await page.close();
    }
  });

  await runScenario("held confirmation locks picker and ignores a late search", async () => {
    state = createState();
    const page = (activePage = await newPage());
    const search = createGate();
    const confirm = createGate();
    try {
      await gotoApp(page);
      const { picker } = await preparePreview(page, 1440, { checkboxes: true });
      state.searchGate = search;
      await picker.locator("[data-adoption-query]").fill("Beta");
      await picker.locator("[data-adoption-search]").click();
      await waitUntil(() => search.arrived, "held search");
      state.confirmGate = confirm;
      const start = state.requests.length;
      await page.locator(".adoption-submit").click();
      await waitUntil(() => confirm.arrived, "held confirm");
      for (const name of ["query", "search", "artifact", "artifact-version", "target", "mode", "load-preview"]) {
        assert.equal(await picker.locator(`[data-adoption-${name}]`).isDisabled(), true, name);
      }
      const mode = picker.locator("[data-adoption-mode]");
      await assert.rejects(mode.selectOption("replace_body", { timeout: 250 }), /Timeout/);
      const response = page.waitForResponse((r) => r.url().includes("/knowledge/artifacts?"));
      search.release();
      await (await response).finished();
      assert.equal(await mode.inputValue(), "append");
      confirm.release();
      await page.locator(".adoption-success").waitFor();
      assert.equal(await picker.locator("[data-adoption-artifact]").inputValue(), ARTIFACT_A);
      assert.match(await page.locator(".status").innerText(), /Revision 3/);
      assert.equal(confirmRequests().length, 1);
      assert.equal(state.commits.length, 1);
      for (const path of [`/api/notes/${NOTE_A}`, `/api/notes/${NOTE_A}/versions`]) {
        assert.equal(state.requests.slice(start).filter((r) => r.path === path).length, 1);
      }
      assert.deepEqual(page.__errors, []);
    } finally {
      search.release();
      confirm.release();
      await page.close();
    }
  });

  await runScenario("newer focus list and status win over held post-confirm reads", async () => {
    state = createState();
    const page = (activePage = await newPage());
    const gate = createGate();
    try {
      await gotoApp(page);
      const { picker } = await preparePreview(page, 1440, { checkboxes: true });
      const beta = picker.locator(`[data-adoption-target] option[value="${NOTE_B}"]`);
      assert.equal(await beta.count(), 1);
      // Hold the completed response outside Chromium's cache so focus can read the same URL.
      await page.route("**/api/notes", async (route) => {
        const response = await route.fetch();
        gate.arrived = true;
        await gate.promise;
        await route.fulfill({ response });
      }, { times: 1 });
      const status = page.waitForResponse((r) => r.url().endsWith("/api/status"));
      await page.locator(".adoption-submit").click();
      await waitUntil(() => gate.arrived, "post-confirm list");
      await (await status).finished();
      state.embedding = "Newer focus model";
      state.notesByWorkspace.set(WID, state.notesByWorkspace.get(WID).filter((n) => n.id !== NOTE_B));
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await beta.waitFor({ state: "detached" });
      await page.getByText("Newer focus model", { exact: false }).first().waitFor();
      gate.release();
      await page.locator(".adoption-success").waitFor();
      assert.equal(await beta.count(), 0);
      assert.match(await page.locator("#context").innerText(), /Newer focus model/);
      assert.match(await page.locator(".status").innerText(), /Revision 3/);
      assert.equal(confirmRequests().length, 1);
      assert.deepEqual(page.__errors, []);
    } finally {
      gate.release();
      await page.close();
    }
  });

  for (const [name, raw] of [
    ["zero bytes", ""],
    ["truncated JSON", '{"status":'],
    ["invalid JSON", "invalid"],
    ["mismatched receipt", (result) => JSON.stringify({ ...result, revision: 99 })],
    ["empty object"],
    ["empty object with status failure"],
    ["empty object with concurrent edit"],
  ]) {
    await runScenario(`uncertain HTTP 200 receipt reconciles once without replay: ${name}`, async () => {
      state = createState();
      if (raw === undefined) state.confirmReceiptOverride = {};
      else state.rawReceipt = raw;
      const statusFailure = name.endsWith("failure");
      const edit = name.endsWith("edit");
      const page = (activePage = await newPage({ allowHttpConsoleErrors: statusFailure }));
      const gate = { ...createGate(), noteId: NOTE_A };
      try {
        await gotoApp(page);
        await preparePreview(page, 1440, { checkboxes: true });
        const preview = page.locator(".adoption-preview");
        if (statusFailure) state.failures["/status"] = { status: 500, detail: "SECRET_DETAIL" };
        if (edit) state.noteGate = gate;
        const start = state.requests.length;
        await preview.locator(".adoption-submit").click();
        if (edit) {
          await waitUntil(() => gate.arrived, "held uncertain reconciliation");
          await page.locator("#note-title").fill("Concurrent draft");
          gate.release();
        }
        await preview.locator(".adoption-error").waitFor();
        assert.match(await preview.locator(".adoption-error").innerText(), /Adoption status is uncertain/);
        assert.doesNotMatch(await page.locator("body").innerText(), /was confirmed|committed on the server|Could not submit|SECRET_DETAIL/i);
        if (statusFailure) assert.match(await preview.innerText(), /could not be refreshed/);
        if (edit) assert.match(await preview.innerText(), /draft was preserved/);
        assert.equal(await preview.locator(".adoption-success").count(), 0);
        assert.equal(await preview.getAttribute("data-adoption-state"), "uncertain");
        assert.equal(await preview.getAttribute("data-adoption-retired"), "true");
        assert.equal(await preview.locator(".adoption-submit").isDisabled(), true);
        for (const path of ["/api/notes", "/api/status", `/api/notes/${NOTE_A}`, `/api/notes/${NOTE_A}/versions`]) {
          assert.equal(state.requests.slice(start).filter((r) => r.method === "GET" && r.path === path).length, 1, path);
        }
        assert.equal(confirmRequests().length, 1);
        assert.equal(await page.locator("#note-title").inputValue(), edit ? "Concurrent draft" : "Alpha target");
        assert.match(await page.locator(".status").innerText(), raw === undefined ? /Revision 2/ : /Revision 3/);
        assert.deepEqual(page.__errors, []);
      } finally {
        gate.release();
        await page.close();
      }
    });
  }

  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    for (const theme of ["light", "dark"]) {
      for (const lang of ["en", "ko"]) {
        await runScenario(`layout ${width}x${height} ${theme} ${lang}`, async () => {
          state = createState({ previewProfile: "broad" });
          const page = (activePage = await newPage({ width, height, theme, lang }));
          try {
            await gotoApp(page);
            await preparePreview(page, width);
            const preview = page.locator(".adoption-preview");
            await preview.waitFor();
            const declassification = preview.locator(
              '[data-adoption-checkbox="declassification"]',
            );
            const expectedDeclassification =
              lang === "ko"
                ? "위에 표시된 추가 읽기 권한자, 편집 권한자, 공유 링크 및 MCP 위임과 이 내용을 공유하는 것을 승인합니다"
                : "I authorize sharing this content with the additional readers, editors, share links, and MCP delegations shown above";
            assert.ok((await declassification.locator("xpath=..").innerText()).includes(expectedDeclassification));
            await declassification.check();
            await preview.locator('[data-adoption-checkbox="human"]').check();
            await page.evaluate(() =>
              Promise.all(
                document.getAnimations().map((animation) => animation.finished.catch(() => {})),
              ),
            );
            const scope = width <= 699 ? page.locator(".sheet") : page.locator("#context");
            const overflow = await page.evaluate(() => {
              const widthOk = (element) =>
                !element || element.scrollWidth <= element.clientWidth + 1;
              const picker = document.querySelector(".adoption-picker");
              const preview = document.querySelector(".adoption-preview");
              const scope = preview?.closest(".sheet, #context") || null;
              return {
                document: document.documentElement.scrollWidth <= window.innerWidth + 1,
                picker: widthOk(picker),
                preview: widthOk(preview),
                scope: widthOk(scope),
              };
            });
            assert.deepEqual(overflow, { document: true, picker: true, preview: true, scope: true });
            const withinViewport = await page.evaluate(() => {
              const viewport = window.innerWidth;
              const controls = [
                ...document.querySelectorAll(
                  ".adoption-picker input, .adoption-picker select, .adoption-picker button, .adoption-preview input, .adoption-preview button",
                ),
              ];
              return controls.every((element) => {
                const rect = element.getBoundingClientRect();
                return rect.left >= -1 && rect.right <= viewport + 1 && rect.width > 0;
              });
            });
            assert.equal(withinViewport, true);
            assert.equal(await scope.count(), 1);
            assert.deepEqual(page.__errors, []);
          } finally {
            await page.close();
          }
        });
      }
    }
  }
} finally {
  if (activePage) await activePage.close().catch(() => {});
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
if (failures === 0) console.log("knowledge-adoption-browser: all cases passed");
else process.exitCode = 1;
