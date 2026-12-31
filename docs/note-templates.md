# Workspace note templates

Shared workspace note templates let any workspace member browse a template and
create a complete saved page from it in one atomic action. Editing a template
never changes existing pages. Templates preserve exact Markdown bytes,
including a UTF-8 BOM, CRLF line endings and decomposed Unicode. There is no
generic template engine: patterns support only three case-sensitive tokens.

The server is canonical for template state, validation, rendering instant and
atomic page creation. HTTP and approved agent writes share the same SQL store.

## Contract

All endpoints require an authenticated workspace session (cookie plus
`X-Workspace-ID` selection); mutations use the existing Origin/CSRF write guard.
Token principals are rejected. Responses are `Cache-Control: no-store` through
the existing security middleware and `PolicyBoundary`.

### Wire fields

The eight template fields are:

| Field | Type | Limits |
|---|---|---|
| `name` | string | NFC/trimmed single line, 1–100 characters |
| `description` | string | optional plain text, up to 500 characters; line breaks/tabs allowed |
| `title_pattern` | string | single line, up to 512 characters; grammar below |
| `body` | string | exact Markdown UTF-8, up to 262144 bytes (256 KiB), no NUL/controls except Markdown line/tab marks |
| `icon` | string | literal string up to 16 characters, no controls |
| `cover` | string | empty or one of the eleven preset IDs; photo handles (`cover:<32hex>`) are rejected with `template_photo_unsupported` before any asset lookup |
| `properties` | object | at most 30 keys and 64 KiB serialized default values, keyed by stable global `property_definitions.id`; strict current definition type/options, no null defaults, `false`/`0` preserved |
| `collection_ids` | array | at most 20 unique canonical lowercase UUIDs, sorted by ID, resolved in the active workspace |

Create defaults missing optional fields to empty strings, `{}`, and `[]`.
Explicit `null` is rejected except `parent_id` on apply. PUT requires all eight
fields plus `request_id` and `expected_rev` (and optional
`remove_unavailable: false`).

Summary **S**: `{id, rev, name, description, icon, updated}`.
Detail **D**: all eight fields plus `{id, rev, created, updated, issues}` where
`issues` contains `properties_invalid` (missing definition or stale/invalid
default) and/or `collections_unavailable` (linked collection no longer
visible; hidden IDs/names are never returned). Timestamps are ISO-8601 UTC.

| Endpoint | Request | Success |
|---|---|---|
| `GET /api/note-templates` | none (max 100, updated DESC then id) | 200 `{templates:[S], can_manage, can_create_root}` |
| `GET /api/note-templates/{id}` | none | 200 `{template:D}` |
| `POST /api/note-templates` | eight fields + `request_id` | 201 `{id, rev:1}` |
| `PUT /api/note-templates/{id}` | eight fields + `request_id`, `expected_rev`, optional `remove_unavailable` | 200 `{id, rev}` |
| `DELETE /api/note-templates/{id}` | `{expected_rev, request_id}` | 200 `{id, deleted:true}` |
| `POST /api/note-templates/{id}/duplicate` | `{expected_rev, request_id, name}` | 201 `{id, rev:1}` |
| `POST /api/note-templates/{id}/apply` | `{expected_rev, request_id, parent_id?, title?, timezone?}` | 201 `{note_id, rev:1}` |

`can_manage` and `can_create_root` come from live workspace membership (owner
or editor) and never from the read result. Viewer members can list/get and
preview, but cannot mutate or create pages; a note-specific write share does
not grant workspace create permission. `parent_id` must be a live same-workspace
non-deleted page where the caller has write access, or `null` for a root page.

### Title pattern grammar

A single left-to-right, case-sensitive scanner:

- `{{date}}` → local `YYYY-MM-DD`
- `{{time}}` → local 24-hour `HH:mm`
- `{{title}}` → trimmed title input, replaced as opaque text
- `{{{{` emits literal `{{`; `}}}}` emits literal `}}`
- single braces are literal
- unknown tokens or unmatched paired braces are rejected with
  `template_pattern_invalid` at save time and application

Replacement text is never rescanned, evaluated as HTML, interpolated or used as
a regex replacement. Blank/missing title input and an empty trimmed expansion
fall back to `Untitled`; the same fallback applies to the future client preview.
The final expanded title must pass `domain.titles.title_ok` (NFC, trimmed,
1–180 code points, no leading dot, slash, backslash, controls or double wiki
brackets). Title input is limited to 180 code points. Save-as escapes literal
`{{`/`}}` pairs in source titles with `{{{{`/`}}}}`.

### Time and frozen instant

The server captures one aware UTC instant per apply operation. The optional
`timezone` is a supplied IANA name up to 64 characters (default `UTC`); invalid
names return `template_timezone_invalid`. Conversion uses Python `zoneinfo`;
deployments must provide IANA tzdata (the local Python environment has system
tzdata; `requirements.txt` is unchanged). The browser preview is illustrative
and uses `Intl.DateTimeFormat` in the supplied zone. For approved agent
proposals the server freezes one render instant inside sealed internal args so
preview and approval cannot render different titles.

### Errors

`{"detail":"<code>"}` with closed codes: 400 `template_invalid`,
`template_pattern_invalid`, `template_timezone_invalid`,
`template_photo_unsupported`, `template_property_invalid`; 413
`template_too_large`; 422 `template_title_invalid`; 403 `template_forbidden`;
404 `template_not_found`, `template_parent_unavailable`,
`template_collection_unavailable`; 409 `template_changed`,
`template_dependencies_changed`, `template_limit`, `template_request_reused`;
429 `template_rate_limited` with `Retry-After`; 503 `template_unavailable`.
Guarded lookups run before revision comparisons. Existing session, CSRF,
Origin and `PolicyBoundary` errors are preserved. No hidden names, raw SQL,
provider or validation text is echoed. The raw JSON body cap is 2 MiB including
escaping, enforced while streaming before decode.

### Receipts, limits and concurrency

Each request uses a client UUID `request_id`. Under the policy lock the store
purges workspace receipts older than 24 hours, looks up `(workspace, actor,
request_id)` after live permission checks, then compares a SHA-256 fingerprint
of normalized method/path/target and canonical JSON excluding `request_id`
(stable key order, exact scalar values). Same tuple and fingerprint replays the
original minimal status/receipt even after edits; a different fingerprint is
409 `template_request_reused`. Deleted template receipts never recreate content.
Apply replay requires live access to the created page and never creates a second
page. New intent must use a fresh UUID.

Limits: at most 100 templates per workspace (create/duplicate serialized under
the policy lock); 60 successful writes per rolling minute per workspace and 20
per actor counted from receipts (return `Retry-After: 60`). Failed requests rely
on existing ingress protections and body caps.

### Atomic apply

Preflight in a short repeatable-read snapshot checks permissions, receipt,
expected template revision, dependencies, parent path/title and resolves
collection schema revisions and validated values. The file is uploaded to a
unique immutable object key outside any lock. The commit transaction takes the
policy lock, re-authenticates and checks permissions/receipt/rate/CAS, locks
template/parent/definitions/collections in stable ID order, recomputes with the
same instant and aborts on any changed input. It then commits the note/version/
job via `commit_uploaded_note`, applies strict icon/preset metadata, writes
global property defaults once, attaches the page to each locked collection with
the extracted transaction-local `attach_notes_in_tx`, writes the receipt and
stamps the scope before commit. Definitive precommit failures roll back and clean
the uploaded object; uncertain commits log `policy_lock_template_apply` and
preserve the object for receipt retry. No photo asset lookup, promotion, lease
or quota is touched by template defaults.

## Roles and visibility

| Actor | Browse/preview | Create/update/delete/duplicate/apply |
|---|---|---|
| Workspace owner | yes | yes |
| Workspace editor | yes | yes |
| Workspace viewer | yes | no (403) |
| Viewer with note-level editor share | yes | no (403; workspace create policy is independent) |
| Non-member / share-only / token principal | no (403) | no (403) |
| Foreign workspace resource | indistinguishable 404 | indistinguishable 404 |

All templates are shared workspace data; no per-template ACL is added. Missing
or stale global definitions make detail repairable with `properties_invalid`
and block apply/duplicate until an editor replaces/removes defaults explicitly.
An existing unavailable collection link is redacted to
`collections_unavailable` and blocks apply, duplicate and ordinary PUT without
`remove_unavailable:true` plus `expected_rev`. Deleting a collection invalidates
linked templates once via `EXISTS` before the FK cascades the join row; a fresh
template revision is required to apply/edit afterwards. Creator deletion keeps
shared templates (`created_by` becomes null); workspace deletion cascades.

## Agent and MCP surface (Batch 1)

Workspace-scoped read tools: `list_note_templates(offset, limit)` and
`get_note_template(template_id, offset)` return summaries and bounded Markdown
excerpts with `next_offset`/`truncated` under the existing 12288-byte result
budget (65536 bytes per turn); template UUIDs are never added to note
`source_ids`. Membership is rechecked at result exposure and chat replay even
when a turn has no note sources. These tools are not available in note/graph/
chat scopes.

Editor/owner durable proposals: `create_note_template` (inline fields or a
mutually exclusive `source_template_id`/`source_note_id` reference with
`expected_rev` and new `name`), `update_note_template` (template id, expected
revision and full fields), `delete_note_template`, and
`create_page_from_template` (template id plus apply fields except request ID).
Properties are closed `{id, value}` cells with typed scalar/string-array
alternatives; duplicate IDs are rejected. Source-note save-as includes the
readable local note ID in `source_ids`, snapshots note revision, properties
revision, metadata and memberships, escapes the source title, excludes photo
handles and warns `workspace_visibility`/`excluded_photo`. Preview/guard digests
cover full body, metadata, before/after, template/collection/definition
revisions, linked IDs/labels, validated properties, rendered title and parent
path. Approval recomputes the plan under lock with the same frozen instant and
executes exactly once; rejection/expiry/tampering/access loss blocks execution.
All successful agent template mutations write one request receipt keyed by the
proposal UUID. The preview response uses `before` (source/template snapshot) and
`after` (new template/page snapshot), plus `template`, `collections`,
`to_path`, `warnings` and `kind` matching the four new tool names; template
fields and page bodies are included so Batch 2 can render review without a
second fetch.

`app/mcp_surface.py` is intentionally untouched: MCP discovery remains exactly
six read-only workspace/note tools (`list_notes`, `search`, `read`, `backlinks`,
`links`, `list_collections`); no template tool or widened note allowlist exists.

## Daily Notes retirement

The `obsidian-daily-notes` marketplace item (`dateFormat`, `prefix`,
aliases/capabilities, default enablement and bilingual description) is removed.
The ID stays reserved: custom manifests using it fail with the existing
invalid-manifest error, marketplace install returns 404, direct PUT returns 404,
and `_workspace_plugins` omits historical rows **after** normal initialization so
stale enabled/disabled rows cannot reseed defaults or reappear. Authorized
DELETE still cleans up old rows; historical migrations, initialization markers
and unrelated plugin settings remain untouched. Migration 44 does not delete
plugin rows. No note is ever matched or deleted by title/date/body. Frontend
Daily Notes UI/command/locale/runtime removal, save-as UI, manager, CSS and
browser/i18n/stream contracts land in Batch 2; until both batches ship together,
Batch 1's new preview `kind` values must fail closed on unknown frontend kinds.

## Batch 2 handoff notes

- Agent preview kinds and shapes: `create_note_template`,
  `update_note_template`, `delete_note_template`, `create_page_from_template`.
  Each `preview` has `kind`, `workspace`, `target_id`, `before`, `after`,
  `warnings`, `expected_rev`, `collections` (for template kinds) and `template`
  (for apply), with page `after` fields `{title, icon, cover, rev, parent_id,
  body, byte_count, properties, collection_ids, template_id, template_rev}`.
  Warning codes introduced here: `workspace_visibility`, `excluded_photo`,
  `existing_pages_unchanged`, `permanent_template_delete`, `inherits_access`.
- Update `chat_outbox.KNOWN_TOOL_NAMES`/step kinds and frontend
  `wiki.ts`/`agent-run-stream.ts`/`agent-panel.tsx` locale tool names for
  `list_note_templates`, `get_note_template`, `create_note_template`,
  `update_note_template`, `delete_note_template`,
  `create_page_from_template` (`list`, `read`, `propose` step kinds).
- HTTP duplicate request requires `name`; apply replay after page deletion
  returns 404 and never recreates. Client must preserve `request_id` on
  ambiguous retry; 409 `template_request_reused` means fresh intent/new UUID.
- PUT requires all eight fields; use `remove_unavailable:true` with
  `expected_rev` only after explicit repair warning.
- Template icons may carry note-style `i:` values; apply metadata normalizes
  through `apply_note_metadata` (note stores `i:pen`). Cover templates accept
  only `''` or the eleven presets; source-note photo handles become `''` plus
  `excluded_photo` warning in agent save-as and are omitted client-side.
- Deployments need IANA tzdata available to Python `zoneinfo`; system tzdata is
  present in this environment and `requirements.txt` was not changed.
