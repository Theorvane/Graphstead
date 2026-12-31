# Collections / Views API contract

Backend Batch 1 contract for the Collections redesign. All routes live under `/api`,
use the active workspace from the authenticated session and `X-Workspace-ID`, and
forbid storage. `GET` routes use the `current` dependency; every `POST`, `PUT` and
`DELETE` (including read-only query POSTs) uses `write_guard` (Origin + CSRF).
Unknown top-level JSON keys, NUL/control characters and malformed request shapes
are `400`; canonical title validation is `422` on linked rename; invalid canonical
titles on create are `400` except request-shape validation. Protected resources
are never identified on `403`/`404`.

The legacy `/api/databases` prefix and all legacy database/row routes are removed
and return `404`. No aliases or dual writes exist.

## Wire models

### Collection
```json
{
  "id": "uuid",
  "workspace_id": "uuid",
  "name": "string",
  "icon": "string",
  "description": "string",
  "properties": [{"id": "status", "name": "Status", "type": "select", "options": [{"value": "A", "color": "gray"}]}],
  "views": [{"id": "view-table", "name": "표", "kind": "table",
             "visible_properties": ["status"], "widths": {}, "filters": [],
             "filter_match": "and", "sorts": [], "group_by": null,
             "date_property_id": null}],
  "default_view_id": "view-table",
  "default_view_kind": "table",
  "rev": 1,
  "content_rev": 1,
  "created": "iso",
  "updated": "iso",
  "item_count": 0,
  "document_count": 0
}
```
- `properties` is the collection's ordered field list; `type` and `options` are
  overlaid canonically from workspace definitions, local labels stay local.
- `views`/`default_view_id` are embedded shared saved views under `rev`.
  Empty stored views derive four localized virtual presets in memory with stable
  IDs `view-table`, `view-board`, `view-gallery`, `view-list`; they are never
  written on GET. Request view IDs must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`
  and `legacy-*` IDs are rejected. A saved calendar default returns
  `default_view_kind: "calendar"` and mirrors `table` in the internal fallback
  column. `fallback_view_kind` is never serialized.
- `item_count` counts all visible items; `document_count` counts visible linked
  items only. Both are visibility-scoped before filters.
- `POST /api/collections` and `PUT /api/collections/{id}` return the Collection
  object directly (not wrapped). `GET /api/collections/{id}` returns
  `{"collection": Collection}`.

### Item
```json
{
  "id": "uuid",
  "collection_id": "uuid",
  "note_id": "uuid | null",
  "title": "string",
  "icon": "string",
  "cover": "string",
  "values": {"status": "A"},
  "position": 0,
  "rev": 1,
  "created": "iso",
  "updated": "iso",
  "note_rev": 1,
  "properties_rev": 1
}
```
- `values` contains only declared collection fields projected from the live
  workspace note's `note_properties` map (or `{}`) for linked items, and from
  stored `collection_items.values` for standalone items.
- `note_id: null` means standalone. `note_rev` and `properties_rev` are present
  for linked visible items only (`properties_rev` is `0` when no global map row
  exists). Missing, inaccessible or cleared linked documents never fall back to
  physical cells.
- `position` is the dense, zero-based position among currently visible items.

### Definition
```json
{"id": "status", "name": "Status", "type": "select",
 "options": [{"value": "A", "color": "gray"}], "rev": 1}
```
`options` is always an array (`[]` for non-select types). Collection fields use
`{id, name, type, options?}` with canonical type/options.

### Membership (in note properties response)
```json
{"id": "collection uuid", "name": "Roadmap", "icon": "i:table",
 "collection_rev": 1, "content_rev": 1,
 "item_id": "uuid", "item_rev": 1,
 "properties": [/* canonical collection fields */]}
```

### Ack
```json
{"item": Item, "collection_rev": 1, "content_rev": 2}
```
Returned by item create, item update (including valid linked no-ops) and item
duplicate. `collection_rev`/`content_rev` are the committed counters.

### Strict revision tokens
- `S` `expected_collection_rev`, `B` `expected_content_rev`,
  `T` `expected_item_rev`, `N` `expected_note_rev`, `P`
  `expected_properties_rev`, `D` `expected_rev` (definition).
- Tokens must be JSON integers (booleans, floats, strings, negatives and
  overflow are rejected). `S/T/N/D` are `1..9223372036854775807`; `P` allows
  `0` (absent state). Bounds: safe JSON integer `<= 9007199254740991` for agent
  payloads; HTTP accepts full signed bigint but never rounds.

## Endpoints

### 1. `GET /api/collections`
Query: `limit` (`1..100`, default 100), `offset` (`0..1000000`, default 0),
`lang` (`ko|en`). Gate: active workspace member `M`. Ordered `updated DESC,
name, id`. A non-member discovery call receives an empty envelope.
Response: `{"collections": [Collection], "has_more": bool, "next_offset": int|null}`.
No `X-*` pagination headers are emitted. One `REPEATABLE READ` snapshot.

### 2. `POST /api/collections`
Gate: `E` (enabled owner/editor, non-token).
Body: `{name, icon?, description?, template?, properties?, views?,
default_view_id?, seed_samples?, create_documents?, lang?}`.
- Defaults: `template="blank"`, `seed_samples=false`, `create_documents=true`.
  Templates: `blank|tasks|wiki_hub`. Seeding is atomic.
- `seed_samples=true` creates template sample items; `create_documents=false`
  creates them as standalone items.
- `views` validates saved views; `default_view_id` must reference a supplied view
  and chooses the default/fallback. Without views, the template fallback preset
  is used.
- Errors: `400` invalid shape/values, `409` catalog conflicts
  (`property_id_in_use`, `option_catalog_mismatch`, `option_limit_exceeded`),
  `503` storage/upload failure.
Response: Collection with effective views and counts.

### 3. `GET /api/collections/{collection_id}`
Gate: `M`. `lang` query optional. `REPEATABLE READ`. Returns
`{"collection": Collection}` only (no implicit item page; use query). `404`
unavailable.

### 4. `PUT /api/collections/{collection_id}`
Gate: `E`.
Body: `{expected_collection_rev (S), name?, icon?, description?, properties?,
expected_properties?, option_remaps?, views?, default_view_id?, lang?,
expected_content_rev?}`.
- `S` required. Any supplied `B` is validated and compared.
- **Any field schema edit** (`properties` present) requires both
  `expected_content_rev (B)` and canonical `expected_properties` equal to the
  current canonical collection properties.
- Type/ID changes against immutable definitions return `409 property_id_in_use`;
  ordering/recoloring existing global options returns `409 option_catalog_mismatch`;
  option overflow returns `409 option_limit_exceeded`; removing a used field value
  or missing remap eligibility returns `409 option_remap_required`; type changes
  with stored values return `409 type_change_requires_remap`; more than 500
  combined rewrites return `409 schema_rewrite_too_large`; removing a calendar
  date dependency returns `409 view_dependency`.
- Stale tokens: `collection_changed`, `content_changed`, `properties_changed`.
- Schema rewrites advance collection `content_rev` once, affected standalone
  item revs, affected linked item revs and changed note-property revs, and each
  distinct peer collection `content_rev` once.
- `default_view_id` request value must be in stored views, or a derived preset
  ID (`view-table|view-board|view-gallery|view-list`) which materializes the
  presets with those stable IDs. `legacy-*` and `default_view` are rejected.
Response: updated Collection directly after catalog merge/reconciliation.

### 5. `DELETE /api/collections/{collection_id}`
Gate: `E`. Body: `{expected_collection_rev (S), expected_content_rev (B)}` both
required. Deletes memberships and views; standalone items are permanently deleted;
linked documents/global definitions/properties remain. Stale codes:
`collection_changed`, `content_changed`. Response: `{"ok": true}`.

### 6. `POST /api/collections/{collection_id}/query`
Gate: `M` (write_guard for Origin/CSRF).
Body keys: `view_id?, q?, filters?, filter_match?, sorts?, group_by?,
group_key?, date_property_id?, date_from?, date_to?, undated_only?, page?,
limit?, lang?, expected_collection_rev?, expected_content_rev?`.
- `page` >= 1 default 1; `limit` `1..500` default 50.
- `S`+`B` must be supplied together if either is supplied. They are optional on
  a first, ungrouped, non-calendar page and **required** for continuation
  (`page > 1`), grouped subqueries (`group_by` or selected grouped view),
  `group_key`, date-range/undated queries, and calendar views.
- One `REPEATABLE READ` snapshot covers identity, bounds, counts, groups and page.
- `filters` is an array of up to 12 `{field, op, value}` clauses (or
  `{match, clauses}`); explicit `filters: []` / `sorts: []` override saved view
  defaults. Filter ops: `contains`, `equals`, `not_equals`, `gt`, `gte`, `lt`,
  `lte`, `between`, `in`, `any`, `all`, `is_empty`, `is_not_empty`.
  Fields: `{kind:"property",id}` or `{kind:"builtin",name}` with
  `title|created|updated|position`; string shortcuts are accepted for fields.
- `sorts`: up to 3 `{field, direction:asc|desc}` with deterministic
  `position,created,id` tie breaks, `COLLATE "C"` for text, `NULLS LAST`.
- `group_by` only select/checkbox. `group_key` present may be `null` (ungrouped).
- `group_totals`: `[{key, count}]` after filters/date, before selected group.
  `matched_count`: after selected group. `item_count`/`document_count`: visible
  totals before filters.
- Errors: `400` invalid clause/bounds, `409 collection_changed`/`content_changed`.
Response:
```json
{"collection": Collection, "items": [Item], "page": 1, "page_size": 50,
 "item_count": 0, "document_count": 0, "matched_count": 0,
 "has_more": false, "group_totals": [], "rev": 1, "content_rev": 1}
```

### 7. `POST /api/collections/{collection_id}/items`
Gate: `E`. Body: `{expected_collection_rev (S), title?, icon?, cover?, values?,
create_document?}`. `create_document` defaults `true`; explicit `false` creates a
standalone item. Linked creation writes a bounded summary document (`## name` +
declared visible properties, <= 256 KiB) through the durable note pipeline and
uploads outside locks. Errors: `400` invalid, `404`, `409 collection_changed`,
`503` upload. Response: Ack.

### 8. `PUT /api/collections/{collection_id}/items/{item_id}`
Gate: `E+V`; any linked content edit (`title/icon/cover/values`) additionally
requires `W` write access to the linked note.
Body: `{expected_collection_rev (S), expected_item_rev (T), title?, icon?,
cover?, values?, before_item_id?, expected_note_rev?, expected_properties_rev?,
expected_content_rev?, expected_icon?, expected_cover?}`.
Preconditions are gated on **key presence**, even for equal/empty/no-op edits:
- Linked `title` requires `N` and `B`.
- Linked `values` requires `P` (`P=0` is valid only when absent).
- Linked `icon`/`cover` require the normalized `expected_icon`/`expected_cover`
  for each supplied field, or `N` and `B` together.
- Any move (`before_item_id` present, `null` means append) requires `B`; a
  self-anchor is `400`, a hidden/missing anchor is `404 Item not found`.
- Every supplied precondition must match. Equal linked edits return an Ack with
  no revision changes. Standalone no-op still commits an Ack.
- Linked combined rename+appearance+values is one transaction, one peer bump per
  other collection, exact existing Markdown bytes/version/job/actor preserved;
  collaborative rename is `409 collaboration_required`.
Errors: `404 Item not found`, `409 collection_changed`, `content_changed`,
`item_changed`, `note_changed`, `properties_changed`, `collaboration_required`,
`422` invalid canonical linked title, `503` upload. Response: Ack.

### 9. `DELETE /api/collections/{collection_id}/items/{item_id}`
Gate: `E+V`. Body: `{expected_collection_rev (S), expected_item_rev (T)}`.
Detaches linked item (document/global properties remain) or permanently deletes
standalone item. Errors: `404 Item not found`, `409 collection_changed`,
`item_changed`. Response: `{"ok": true, "collection_rev": 1, "content_rev": 2}`.

### 10. `POST /api/collections/{collection_id}/items/{item_id}/duplicate`
Gate: `E+V`. Body: `{expected_collection_rev (S), expected_item_rev (T),
create_document?, expected_note_rev?, expected_properties_rev?}`.
`create_document` defaults `true`. A linked source additionally requires both
`expected_note_rev (N)` and `expected_properties_rev (P)`. Restricted source or
ancestor is rejected with `409 restricted_source` in both modes before copying
and again under lock. Only declared visible values are copied; a new document
gets a generated summary body (original body is never copied). Errors: `409
restricted_source`, `collection_changed`, `item_changed`, `note_changed`,
`properties_changed`, `503`. Response: Ack for the distinct copy.

### 11. `POST /api/collections/{collection_id}/items/{item_id}/open-document`
Gate: `M+V` for an existing readable link (returns current document without
writing); `E+V` for standalone promotion. Body: `{expected_collection_rev (S),
expected_item_rev (T)}`. Creates one document for a standalone item, copies only
declared visible values into global note properties, retains item ID/position/
physical values, and sets the link atomically. Errors: `404`, `409
collection_changed`, `item_changed` (including concurrent promotion), `503`.
Response: `{"note_id": "uuid", "item": Item, "collection_rev": 1,
"content_rev": 2}`.

### 12. `GET /api/collections/{collection_id}/attach-candidates`
Gate: `M + R` per result. Query: either `q?` (literal <= 240 chars), `cursor?`,
`limit?` (`1..100`, default 50), OR `ids` (1..100 comma-separated UUIDs; `ids`
cannot combine with `cursor`, ignores search, returns every eligible selected ID
in one page). Results sorted `title COLLATE "C", id`.
Response: `{"items": [{"id","title","icon","already_linked"}], "next_cursor":
str|null, "has_more": bool}`. `404 Collection not found`; `400` invalid cursor/
ids/bounds.

### 13. `POST /api/collections/{collection_id}/attach-notes`
Gate: `E + R` for every note. Body: `{expected_collection_rev (S),
note_ids: UUID[]}` with 1..100 entries before de-duplication. All-or-nothing;
unknown/unreadable/deleted/foreign note -> `404 Note not found`. Idempotent under
the partial unique link index; duplicates alone do not bump counters, any new
attachment bumps collection `content_rev` once. Response: `{"attached": [Item],
"already_attached": [uuid], "collection_rev": 1, "content_rev": 2}` in request
order. Stale: `409 collection_changed`.

### 14. `GET /api/properties`
Gate: `M`. Response: `[Definition]` ordered `name, id`.

### 15. `POST /api/properties`
Gate: `E`. Body: `{id, name, type, options?}`. Type and ID are immutable after
creation. First registration rejects a workspace-wide orphan key in any global
note-property map or any standalone item (including peer collections) with
`409 property_id_in_use`. Response: Definition.

### 16. `PUT /api/properties/{prop_id}`
Gate: `E`; owner `O` is authorized **before** probing values when removing an
option. Body: `{expected_rev (D), name?, options?}`. Type/ID immutable; `D`
required integer >= 1. Equal payload returns unchanged rev. Global option
removal in use anywhere (note maps or standalone items) -> `409
option_remap_required`. Stale -> `409 definition_changed`. Option changes advance
definition rev and invalidate every referencing collection's `rev`; name-only
changes advance definition rev without collection rev churn. Response: Definition.

### 17. `GET /api/notes/{note_id}/properties`
Gate: explicit `M + R`. `REPEATABLE READ`. Absent map returns rev `0` and `{}`.
Response:
```json
{"note_id": "uuid", "properties_rev": 0, "properties": {},
 "definitions": [Definition], "collections": [Membership]}
```
`404 Note not found` for missing/unreadable/deleted/foreign notes.

### 18. `PUT /api/notes/{note_id}/properties`
Gate: explicit `M` then `W` (a workspace editor with only a viewer note share
cannot edit; a member's authorized direct note edit grant works). Body:
`{expected_rev (P), properties: {[property_id]: value|null}}`; `P` required
integer >= 0. Null removes; omission preserves; false/0 are real values. Lock
includes the note even when no property row exists. Bumps each linked
collection's `content_rev` once only on an actual change. Errors: `404 Note not
found`, `409 properties_changed`. Response: `{"note_id", "properties_rev",
"properties", "changed"}`.

## Error detail codes

- `400`: malformed JSON/shape, unknown keys, invalid bounds/clauses/values,
  missing paired query tokens, invalid revision token, invalid view/title.
- `401`: expired/missing session.
- `403`: membership/role/write/owner or Origin/CSRF failure.
- `404`: missing, foreign, deleted, hidden or unauthorized resource; never
  leaks existence, values, counts, hidden positions or candidate gaps.
- `409` revision/semantic details:
  `collection_changed`, `content_changed`, `item_changed`, `note_changed`,
  `properties_changed`, `definition_changed`,
  `property_id_in_use`, `option_catalog_mismatch`, `option_limit_exceeded`,
  `option_remap_required`, `type_change_requires_remap`,
  `schema_rewrite_too_large`, `view_dependency`, `collaboration_required`,
  `restricted_source`.
- `422`: invalid canonical linked title on rename (and framework request
  validation on non-collection routes).
- `503`: temporary storage/upload/write failure.

## Agent tools and MCP

Renamed agent tools: `list_collections`, `get_collection_schema`,
`query_collection_items`, `create_collection`, `add_collection_property`,
`create_collection_item`, `update_collection_item`, `delete_collection_item`.
`get_workspace_info` returns `collection_count`. Step kind is `collection`;
proposal preview key is `collection`; counts are `item_count` and
`collection_count`; item fields use `item_id`/`item_stamp`; linked item actions
require `expected_note_rev`/`expected_properties_rev` on duplicate and expose
`create_document` (default true, explicit false preserved).
Agent preview warnings: `creates_linked_document`, `updates_linked_document`,
`removes_from_collection`, `linked_document_unchanged`,
`permanent_item_delete`.

MCP exposes exactly six read-only tools: `list_notes`, `search`, `read`,
`backlinks`, `links`, `list_collections`. `list_collections` returns canonical
schema summaries, default view ID/kind, visibility-scoped `item_count` and
`document_count`, and revisions for workspace-scoped read tokens only; note
tokens receive `[]`. All tools keep the untrusted-data envelope, no-store, live
issuer/workspace/allowlist checks, revocation, and final `PolicyBoundary`
recheck.
