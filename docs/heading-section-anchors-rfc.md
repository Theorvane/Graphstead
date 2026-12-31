# RFC: Durable heading and section links with grouped backlinks

Tracking [#129](https://github.com/Theorvane/Graphstead/issues/129) · Base `origin/dev` at `f101ba934dd403bcdcb7a4b95aefdb8035471bce`.

## Decision and scope

**Proposed, default off.** Let readers follow a section through proven edits and
see which readable notes point to it. Start with headings only. Defer paragraph
and block anchors until production evidence establishes heading continuity.
No row per paragraph, default insertion of proprietary IDs into Markdown,
replacement of revision-pinned citations, new MCP tool or rollout.

Clean-room boundary: SiYuan (`siyuan-note/siyuan`, AGPL-3.0) → Graphstead
(`Theorvane/Graphstead`, Apache-2.0). This design derives from Graphstead
contracts alone. Import no upstream code, snippets, schemas, assets or translations.

## Two kinds of reference

A live link names a server-minted PostgreSQL key
`(workspace_id, note_id, anchor_id)` with a random UUID. Resolve title and position
from the authorized current revision. Slugs, editor segments, DOM IDs, awareness
handles and Yjs item IDs have no identity authority.

An AutoRAG citation pins note, revision, source SHA-256, parser version, exact
half-open UTF-8 byte span and excerpt hash. Verify against those original bytes
and recheck access. A stale adoption preview requires fresh confirmation through
`app/knowledge_adoption.py`. Never follow a live anchor to replace evidence.
See [indexing and citations](plan-ontology-rag.md).

## Reconcile adjacent revisions

Parse supported ATX and Setext headings outside code with a versioned,
source-preserving Markdown parser. A section runs from its heading start to
the next heading of equal or lower numeric level, or EOF. Keep original byte
offsets including BOM and CRLF. Never normalize Unicode for matching.

Compare the last committed tree to its immediate successor. Accept a unique
one-to-one mapping only. First map unchanged heading ranges carried by an
unambiguous edit script between surviving boundaries. For a rename or move,
require a unique nonempty unchanged subtree body (hash then compare bytes),
unchanged child structure and no competing predecessor or successor. A
revision-bound editor operation may identify the ranges, but the server
must replay and validate the transformation. Reject conflicting evidence,
overlapping claims or equally valid alignments before assigning any IDs.

| Change | Result |
| --- | --- |
| Body edit under an unchanged heading | Keep the ID when its range maps uniquely. Recompute section end and child offsets. |
| Rename or reorder within one note | Carry proven matches, including independently proven descendants. Empty or rewritten subtrees without proof require repair. |
| Duplicate titles | Distinguish by proven ranges or unique subtrees. Neither title, ordinal nor distance breaks a tie. |
| Split or merge | Detect one-to-many or many-to-one content transfers before ordinary matches. Retire affected parents as ambiguous and mint fresh results. Never fan out or pick a winner. |
| Delete then retype | Tombstone a definitely removed ID. A later lookalike gets a fresh ID. |
| Trash and restore | Suppress both directions in Trash. Resume IDs only for the same note with an intact retained mapping and byte-identical restored content. Otherwise reconcile or require repair. |
| Version restore through `app/version_api.py` | Treat as a new revision against the current tree. No resurrection by historical title, no rewind of link edits. |
| Folder move | Keep note and anchor IDs within the workspace. Recompute access immediately. A cross-workspace transfer is a copy. |
| Duplicate or instantiate a #128 template | Parse the new note independently and mint fresh IDs. Copy no bindings, captions, cached titles or backlink data into the template, preview or instance. Offer a new authorized selection only after creation. |

Unmatched new headings get new IDs. Preserve unresolved old IDs as ambiguous
when removal cannot be proved. Show **Broken / ambiguous anchor — repair target**
only to authorized readers. Source writers may remove the binding or explicitly
choose a replacement. Never redirect sibling links or substitute nearest text.

## Persistence and commit order

Proposed additive tables below use W for workspace, N for note and A for anchor.
Require composite note references to a unique (W,N) key and enforce same-workspace
foreign keys at both ends. Keep tombstones until note purge, then cascade
dependent mappings and incident links under the existing deletion policy.

| Table | Keys and payload |
| --- | --- |
| `note_heading_anchors` | PK (W,N,A), creation revision, last evaluated revision, state (live, deleted, ambiguous), optional retirement revision |
| `note_heading_anchor_revisions` | PK (W,N,A,rev), FK to anchor, source hash, parser version, heading start/end, section end, level, parent A, subtree digest, match reason. Unique live heading start per note revision. |
| `note_section_links` | PK (W,link_id), source N, target (N,A), label mode, optional user caption, link version. Index (W,target N,A,source N,link_id) and (W,source N,link_id). |

Start with explicit note-level attachments rendered in Linked items. This
avoids fragile inline offsets and survives plain Markdown saves. Plain export
omits attachments. Do not auto-expand pasted URLs or write generated titles
into source text. Existing `app/store.py` function `links` delegates to
`app/markdown.py` function `targets` for document links. Preserve that path
and manual relationships. Neither a document pair nor a derived graph edge
can distinguish two sections or retain repair history. Query the reverse SQL
index directly. No second writable graph or asynchronous count cache.

The ledger in `app/migrations.py` ends at 40 on this base. Leave 41–43 to
#126, 44 to #128 and 45 onward to Saved Searches PR 2. Allocate the next
unused version **after its final migration**, checking merged dev again.
Backfill current revisions in bounded, resumable batches without guessing
historical mappings. Skip stale work and retry against the new head.

1. In every canonical save path, enqueue a durable unique (W,N,rev) reconciliation
   intent in the same transaction as the revision under exclusive `POLICY_LOCK`.
   Reuse the caller's connection and lock order (policy before note rows).
   No object reads or parsing added inside that lock. Rollback removes the intent.
2. Process per note in revision order using verified immutable versions outside
   the lock. In a short exclusive transaction lock the note, verify predecessor,
   revision hashes and job ownership, then publish mappings, states and completion
   atomically. Retries are idempotent. Never expose intermediate mappings as
   current. Missing history blocks continuity and requires a fresh baseline
   with old bindings unresolved. Return pending while behind, never stale labels.
3. Under exclusive `POLICY_LOCK`, load the existing binding by workspace,
   source and link ID for PATCH or DELETE. Derive the old target from that row.
   Lock all involved note rows in ID order. Recheck source read/write and read
   access to each applicable target note (old and new) before reporting conflicts.
   An inaccessible old target returns the same 404 as a missing binding, without
   labels, state or revision details. Compare every involved note's current
   revision and, for PATCH or DELETE, the binding's current link version against
   the supplied preconditions. Reject stale authorized requests with 409.
4. Only the destination of POST or PATCH must resolve to a live anchor at its
   current revision. A deleted or ambiguous old heading permits both PATCH and
   DELETE while its note remains readable. Atomically update and increment the
   selected binding's version or remove that binding alone. No note rewrite,
   sibling mutation or change to citation revisions.

### Collaborative editing

In `app/collaboration_store.py`, `append` materializes authoritative Yjs
updates and calls `save` on the same connection when title or body changes.
The intent commits with `collaboration_updates` and the document head.
A sequence-only advance produces no new mapping. Reconcile committed revisions,
never local keystrokes, checkpoint compaction or `RelativeAnchor` frames from
`app/collaboration_awareness.py`. Offline clients must refresh before attaching.

## Authorization before grouping

Use `AccessScope.ids` in `app/access.py` for both live endpoints within W.
Intersect readable source and target rows **before** resolving labels, producing
snippets, grouping, counting distinct source notes, ordering or pagination.
Apply the same rule to badges, previews, search and repair suggestions. Never
return hidden totals, empty hidden groups, inaccessible IDs or cached captions.
A source-only reader sees no attachment. An unauthorized lookup and an absent
resource have the same response. A standalone heading URL has only a target
and conveys no source context or grant.

- Membership follows `app/domain/access.py` function `permits`, including
  owner administration and intersecting restricted ancestors. A direct share
  independently grants its exact live note only. Viewer allows read, editor
  also allows write. Neither grants the other endpoint or the parent path.
- On membership loss discard inherited rights. Re-evaluate surviving direct
  grants separately. Enforce issuer, workspace, expiry, revocation, operation
  scope, note allowlist and adopted-target filtering. A token cannot widen access.
- Public workspace and note links get no section resolver, attachments,
  heading enrichment, backlink summaries or counts, even for public targets.
  Preserve ordinary authorized Markdown. Never infer grants from a public URL.
- Buffer under `PolicyBoundary`. Revalidate both endpoints and current revisions
  at the final shared `POLICY_LOCK` gate, including wall-clock expiry. Discard
  changed responses before sending bytes. Revocation serialized after delivery
  applies on the next read. Use private no-store responses and clear client
  state on account, workspace or permission changes.

## Proposed HTTP and interaction contract

All paths below are proposals relative to the authenticated note API. Bind W
from session context. Use existing write guards and CSRF protection.

| Request | Authorized result |
| --- | --- |
| GET `/{note}/headings` | Current revision and ordered IDs, titles, levels and positions. Return 202 while reconciliation is pending. |
| GET `/{note}/headings/{anchor}` | Current heading and section span, or 410 with deleted/ambiguous state for a known authorized tombstone. Otherwise 404 for unavailable resources. |
| GET `/{note}/section-backlinks` | Groups by target A in document order, distinct readable source count and source entries ordered by ID. Page within a group using a cursor bound to scope, policy version and revision. |
| POST `/{source}/section-links` | Supply source revision, live destination key and note revision, and label choice. Return the new link ID and version. |
| PATCH `/{source}/section-links/{link}` | Retarget using the same destination fields as POST, plus source revision, old target note revision and link version. Return the updated version. |
| DELETE `/{source}/section-links/{link}` | Supply source revision, old target note revision and link version. No destination or live heading required. |

**Copy heading link** copies an authenticated deep link containing opaque
note and anchor IDs only. Resolve against the loaded revision before scrolling
and focusing the heading. In #126's `frontend/presentation/document-link.ts`
keep `beginDocumentLink` and ordinary insertion intact. In the sibling
`document-link-dialog.tsx`, offer Whole document or Choose section after
document selection. The latter creates an attachment. Default to live title,
or accept a user-written static caption, never an automatic title snapshot.
Keep #128's embedded template picker document-only and isolate its focus stack.

Show incoming groups with expandable source rows. Put unresolved links in a
separate authorized repair sheet showing the old state. Let writers confirm
Remove link or preview and confirm a replacement for that link alone.
On desktop support arrows, Enter, Escape
one layer at a time and focus return to the invoking control or captured editor
selection via `onRestoreFocus`. At 390×844 use a single scrolling sheet,
44 CSS pixel minimum touch targets, visible selection and confirmation above
the keyboard. Announce pending, selected, broken and saved states in EN/KO.
No hover dependency or focus escape into a parent dialog.

## MCP prerequisite

At this base [docs/mcp.md](mcp.md), `app/mcp_surface.py` and
`tests/test_mcp_contract.py` agree on `list_databases`. At #126
`e8006afcfa7b6dd65a34c0c566f03a1787b4c266` the surface and tests use
`list_collections` while the guide still says `list_databases`. #128
`92f00eeed7bd3801e16a3ed7e24146c70e3df5b3` documents the newer name.
These are source comparisons, not a deployed-server probe.

Before saved-search filters, section reads or any new tool:

1. After merge verify discovery and publish the rename in `docs/mcp.md`,
   [ontology plan](plan-ontology-rag.md), `docs/capture-skill/README.md` and
   `docs/capture-skill/SKILL.md`. Keep six read-only tools, no hidden alias.
2. In `tests/test_mcp_contract.py` assert exact discovery, old-name absence,
   annotations, workspace-only collection results filtered by live access,
   empty results for note tokens and denial after revocation.
3. Validate `docs/capture-skill/templates/` Codex, Gemini and Claude settings
   against discovery. Keep their five-tool subset excluding both names and
   the Claude connection file free of grants. Test fresh and upgraded configs
   with synthetic tokens. Require passing contract and template checks first.

## Delivery and rollback

After #126 and #128 merge, sequence these independently reviewed PRs.
Estimates are engineer-days excluding review and production observation.

1. MCP reconciliation and fixture checks (1–2 days).
2. Pure parser and lineage fixtures (3–5 days), then additive migration,
   save intents and replay after Saved Searches PR 2 (5–8 days).
3. Dual-authorized API and reverse queries behind a default-off gate (4–6 days).
4. Web picker, grouping, repair and mobile accessibility (4–6 days).
5. Real-service acceptance, independent security review and owner-approved
   workspace pilot (2–4 days). Track only aggregate lag, ambiguity and repair
   rates. Any false retarget or unauthorized disclosure stops the pilot.

Disable UI and API first. Keep intent capture for catch-up, pause workers
if needed and retain tables. If reverting writers loses revision coverage,
require verified replay or a fresh baseline before re-enabling. No destructive
down migration. Paragraph support needs separate production review.

### Acceptance matrix for implementation

| Fixture or action | Required observation |
| --- | --- |
| Two workspaces, known foreign IDs, note token allowing only one end, viewer/editor shares, restricted parent | No cross-tenant joins or inferred access. Adding hidden sources leaves visible pages, counts and snippets identical. |
| Revoke membership, share or token during buffered read and test public workspace/note URLs | No stale bytes, badges or titles. Independent surviving grants work only for their own endpoints. |
| Rename, reorder, identical siblings, split, merge, delete/retype, Trash and history restore | Assert exact IDs and spans for proven matches, explicit repair otherwise. Old citations retain original hash and revision. |
| Deleted heading, two bindings to its tombstone, readable old note | On fresh fixtures, DELETE removes only the selected link and PATCH to a live heading changes only that link and its version. The sibling still points to the tombstone. |
| Ambiguous heading, two bindings, readable old note | Repeat DELETE and PATCH independently. Only the selected binding is removed or retargeted. The sibling remains ambiguous. Reject an ambiguous or deleted replacement. |
| Both states and both operations, stale note revision or link version, then revoked old-note read access | Vary each applicable revision and link version separately. Expect 409 while authorized, then indistinguishable 404 even with stale inputs after revocation. Disclose no old-target details and change neither binding. |
| Folder move, duplicate and #128 template preview/copy under a less privileged account | Same-note ID survives move. Copies have disjoint IDs, no private bindings, labels or counts. |
| Concurrent Yjs clients, replay, no-op update, rollback, worker crash and out-of-order delivery | One result per committed revision, no orphan intent, no stale resolution or double count. |
| BOM, CRLF, NFD, Korean, fenced pseudo-headings and unsupported syntax | Verify byte slices and untouched Markdown round trip. No normalized title collisions. |
| Desktop and 390×844, EN/KO, touch, keyboard and screen reader | Copy, pick, expand, repair, cancel nested picker and return focus. Verify announcements and unobscured controls. |
