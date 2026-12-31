# Graphstead personal ontology and unified Drive search plan

> Planning document grounded in `dev @ 7534aed` (`7534aedecc63b3cfc7a4b16e2b73b80b59cd88d2`). The baseline reflects static review of code and documentation only. No code or runtime verification was performed. Capacity and performance figures are unverified proposals.

**The first release should answer “Why did we make this decision?” with original evidence in a personal workspace.** Write a decision note on the web, upload a quote from a PC and open a Kanban card on a phone. Each leads to the same decision and supporting page. This workflow must survive switching off every model.

**Recommendation** — Keep originals and permissions on one server. All three apps share the same API and UUID links. The first version covers manual uploads and downloads, explicit links, search and recovery. Automatic folder sync, background collection, general-purpose inference, external transfers and app packaging require separate approval.

> **Finalized decision note (owner, #110).** Manual transfers are the starting scope for this plan. The full product includes multi-PC sync under the separate gates in the [clients and sync plan](plan-clients-sync.md).

## 1. One workspace for users, six object types on the server

Retain `notes`, `versions` and `jobs` in `app/store.py` and `workspace_databases` and `database_rows` in `app/databases_api.py`. Existing rows have an optional `note_id`. Tables and boards share the same data. Start with a SQL view for unified reads and route writes through the existing owning modules. Never store the same document in two places.

| Kind | Source of truth and identity | User action |
|---|---|---|
| `note` | Existing UUID, `rev`, UTF-8 Markdown and an object per version | Write meeting minutes or a decision record |
| `file` | File UUID and an immutable object key, length and SHA-256 per version | Upload, replace a version or download the original |
| `folder` | UUID, parent ID, name and sort value | Rename, move or restore from trash |
| `database` | Existing UUID, schema, views, `rev` and `content_rev` | Filter one database from multiple notes |
| `row` | Existing UUID, database ID, property values and linked note, with a guaranteed per-row revision | Move a card to change only its status property |
| `external_ref` | UUID, service, external key, safe display name and optional link | Refer to a local repository commit or Linear issue |

The common key is `workspace_id + kind + id`. Mutation commands check the expected `rev` and refetch on conflict. Moves and renames retain IDs. Deletion leaves a tombstone. Compute source hashes over **unaltered bytes** for Markdown and files, and over versioned deterministic JSON for structured data. An `external_ref` hash covers only the information registered. Maintain a separate projection hash that includes the title and indexed fields. Never infer equivalent permissions from a file path or hash.

### Relationship rules

- **Human-authored facts** live in PostgreSQL. First read `manual_annotations.related` as `MANUAL_RELATED`. Derive `BELONGS_TO` from folder parents and row-to-database foreign keys. Forbid moves that create cycles. Add `SUPPORTS_DECISION` from evidence to a decision note and `REFERENCES` from a document to its reference target. Store both endpoint IDs, author, revision, timestamp and optional citation in SQL. Preserve literal link text in the source and regenerate only its automatic interpretation.
- **Automatic suggestions** follow the separation of manual annotations and hidden-item settings from derived annotations in `app/organization.py` and `app/migrations.py`. Record the source list, revisions, hashes, rule or model version, policy version and generation in SQL. Neo4j holds a traversal copy and pgvector provides a similarity index. Both must be rebuildable from originals and settings. Without a model, leave only suggestions empty. Regeneration must preserve manual tags, relationships and rejection records.
- **Permissions** — Expose a relationship only when both endpoints are readable within the same workspace. Links never grant access. Start Drive as owner-only. Design shared-folder inheritance and visibility changes on moves separately. Check database rows and linked notes independently.

### What users see

Save without entering a classification. At the bottom of a note, **Linked items** distinguishes direct links from automatic suggestions and shows backlinks. An embedded **Related tasks** view stores only the database ID and filter. Edit the same rows in tables and Kanban. Selecting **Why was this decided?** expands a timeline such as `May 2 meeting minutes, line 18 → May 4 quote, page 3 → May 6 approval record → June 1 reason for change`. Use recorded event times only. Exclude model-inferred dates. Leave no placeholders or counts for private items.

## 2. AutoRAG for Wiki and Drive

### Storage and extraction

1. Receive an upload as a temporary object and check its size, actual format and hash. After storing the immutable object, commit its version and job together in SQL. Clean up unreferenced objects from failed operations after a grace period. Even if extraction fails, authorized users can find the file by name and download the original.
2. Start with **TXT, Markdown and code**. Preserve the original and defer extraction when encoding is uncertain. Never execute code. Read **PDF and DOCX** by page and paragraph in a separate isolated process. Permit reading only one input, without network access or credentials. Block macros and external references. Bound decompressed size, page count, CPU, memory, output and elapsed time. For encrypted or over-limit documents, show status and a retry button.
3. Run **image OCR and audio transcription** only on individual file requests. Prefer local processing. Before using an external provider, show the provider, scope of data to send and purpose, and obtain separate consent. Never reuse classification consent for transcription or summarization. Treat extracted text as untrusted data.

### Indexing and citations

Existing `jobs(note_id,wanted)` coalesces work to the latest note revision. Give files and rows separate jobs keyed by object, with the same retry and latest-revision checks. Reuse extractions by `source hash + parser version/options` and vectors by `chunk hash + splitter + model/tokenizer/settings` only within the same workspace and access boundary. Keep IDs, ownership and citations separate per file. Never disclose duplicate status to users.

Extend the owner-driven transition in `app/index_generations.py` and [index generations](index-generations.md). Apply everyday edits incrementally and build a new generation for parser or model changes. Follow **build → validate → publish**. Freeze each target’s ID, revision, source and projection hashes, deletion state and extraction status in a manifest. Reprocess items changed during the build. Missing or incomplete indexing jobs always block publication. Mark explicitly unsupported formats as filename-only. A supported file that exceeds an extraction limit blocks publication unless its manifest entry explicitly records that extraction was skipped for exceeding the limit and only the filename is searchable. Under the policy lock, check the full manifest and expected active generation, then switch the pointer in one SQL transaction. Queries use a single published generation and its matching model. Roll back only after the previous generation passes the same validation. On build cancellation, requeue the latest state, including deletions.

The citation key is `object ID + rev + source SHA-256 + parser version + location + excerpt hash`. Recheck permissions and revision on click. If the source changed, show an authorized historical revision or `Evidence needs updating`. Never guess a new location.

| Source | Reproducible location |
|---|---|
| Notes and text | One-based line range and zero-based UTF-8 byte offsets `[start, end)` in the original. Preserve BOM, CRLF and Hangul composition. |
| PDF and DOCX | One-based physical PDF page and string range within the page. For DOCX, paragraph or table cell and character range. |
| Images and audio | Rotation correction reference and normalized rectangle with top-left origin. Audio uses millisecond offsets `[start, end)`. |
| Database | Row UUID, row revision and property ID, independent of display column names and sort order. |

At the baseline, `app/chunking.py` uses `markdown-sections-v2` for lines, anchors and content hashes. Byte mapping and locations in other formats require additional work. Do not reinterpret older v1 examples in bulk.

### Search quality and safety

Extend `AccessScope` and `PolicyBoundary` in `app/access.py` and source-text search in `app/read_service.py`. Only currently authorized objects may participate in candidate selection, ranking, aggregation or graph expansion. Combine exact filename and title matches, body substring matches, `pg_trgm` and English full-text search (FTS). Search both original Korean text and an NFC search copy. Keep direct matching for short queries. Combine optional vector rankings with lexical results using reciprocal rank fusion (RRF), then reduce duplicate sources. Use only current, authorized one-hop graph links for boosts. Immediately before responding, recheck session, token, policy and generation. Discard results on change. Summaries require read access to every source, including indirect sources.

**Zero-model mode** still provides original note text, filenames, current extractions, permitted row fields and manual SQL links. It performs no generation, embedding or external calls. A Neo4j outage must leave manual navigation available. With stale vectors, hybrid search falls back to source text and semantic-only requests report unavailability.

| Automated evaluation on fixed synthetic data | Proposed acceptance criteria |
|---|---|
| 1,000 objects, at most 16 MiB of text. Use 30 questions each in Korean and English covering filenames, exact matches, paraphrases, cross-format queries and differences in Hangul composition. | For each question, divide the number of authorized correct answers among the top five unique objects by all authorized correct answers. Average per language. Hybrid Recall@5 must reach at least 0.85 in each language and the model-free exact-title and filename set must reach 1.00. |
| Same hardware, two concurrent users, five repetitions after warm-up. Record cold starts and reindexing separately. | Excluding generation, server p95 must stay within 500 ms for source-text search and 2 seconds for hybrid search. Compare each stage and disable options that do not improve results. |
| Test groups, workspaces, restricted tokens, deletion and revocation immediately before response. Compare before and after adding hidden content. | Zero unauthorized IDs, titles, paths, counts, ranking changes, citations or cache disclosures. Reproduce 100% of citation locations. Block release on failure. |

Exclude questions with no authorized correct answers from recall and check for unsupported answers instead. Record the dataset, ground truth, commit, model, generation, hardware and failures together.

## 3. Model-independent memory and recovery

When a user selects **Save as memory**, they can write the entry or receive a model suggestion with citations. The user reviews the conclusion, alternatives, rationale, excerpts by source, changes and visibility. Rejection leaves the original intact. On approval, the server rechecks write access, readership for every direct and indirect source, the destination and its parent, and all revisions and hashes. Block adoption if the destination audience is broader or unclear. Require reconfirmation after changes and apply duplicate approvals only once. Keep multi-user adoption disabled until policy checks prevent renewed exposure after sharing expands or source access narrows.

The [derived artifact contract](derived-artifact-contract.md) records a point when adoption was deferred. At the baseline, `app/main.py` and `app/knowledge_adoption.py` include preview/confirm routes requiring both `DERIVED_ARTIFACTS_ENABLED` and `KNOWLEDGE_ADOPTION_ENABLED`. Keep both off by default. These routes do not establish protection for files, rows or model suggestions.

Save approved memories through the existing persistence path. This example shows a new Markdown note. The evidence reference represents a relative link in a sample export.

```markdown
---
kind: decision
decided_on: 2026-05-06
status: accepted
---
# Replace the backup disk
Restore time exceeded the target. Adding capacity alone did not improve read speed.
Evidence — Restore log, note 2d60e354-e9b1-4977-b404-5c974ed926b5.md, anchor #restore
```

**Portable export** includes authorized `notes/*.md` originals, `files/<UUID>/<rev>/original`, `schema.json`, `views.json`, `rows.json` and `rows.csv` under `databases/<UUID>/`, plus `links.json` and `manifest.json`. JSON preserves types and relationships. CSV is for viewing. Record format version, workspace, IDs, revisions, paths, lengths, hashes, parents, citations and external references in the manifest. Rewrite links only in a separate reading copy. Never fill in metadata for hidden targets.

**Full backup** is administrator-only. Briefly pause writes, settle jobs and preserve SQL originals and all referenced object versions at the same point in time. Include users, groups, ACLs, history, deletion records, manual relationships, rejection settings, job state and schema version. Exclude sessions, tokens and provider secrets and reissue them. Encrypt the backup on separate media and keep recovery keys separate. Restore on an empty isolated server in this order. Validate formats and hashes, restore originals and permissions, check for missing items, duplicates and orphan links, verify reads by role and compare original bytes, then rebuild derived indexes. Keep content private if account mapping fails. Retain the existing server until verification succeeds.

**MCP** retains only `list_notes`, `search`, `read`, `backlinks`, `links` and, for workspace tokens only, `list_collections` in `app/mcp_surface.py`. Restrict note tokens to the intersection of the explicit allowlist and the issuer’s current permissions. Unified search must never expand existing tokens’ access to files or rows. Provide no writes, approvals or arbitrary path reads. Keep Git and code in local folders and use Linear plugins or MCP. Register only selected references or files. Never automatically collect local absolute paths, credentials or external body content.

## 4. Single-host release sequence

**Initial operating assumptions** — On a four-core NAS with 8 GiB RAM, prioritize the app, database and object store. Start with one worker, one extraction at a time and no model. Limit each extraction to 512 MiB, 30 seconds and 4 MiB of output. Retain only originals for files exceeding these limits. On a 16 GiB mini PC, start measuring local embeddings with a batch size of eight. Keep OCR and transcription from overlapping with reindexing. Defer new extractions below 1 GiB of available RAM or 20% free disk space. Do not publish these as supported specifications before measurement.

Current generation-switch limits per workspace are four generations, 5,000 notes and 32 MiB of body text. Do not apply these directly to original file sizes. Target two generations for the MVP, one active and one building. Set a separate aggregate cap for file extractions. When exceeded, retain filename search and show indexing coverage.

The numbers below propose an issue sequence. Each issue depends on the preceding step. Use additive schema changes and feature flags to allow rollback.

| Phase | Issue sequence and completion criteria | Rollback |
|---|---|---|
| A · Foundation | 01 Note, database and row ID and ACL contracts and evaluation baseline → 02 SQL relationships, backlinks and rename verification → 03 Note and database export and restore to an empty server | Disable new reads and relationship UI |
| B · Drive | 04 Personal folders, versioned file upload and download, expanded backup → 05 Moves, trash, restore and hash matching → 06 Isolated TXT, Markdown and code extraction with byte citations | Stop extraction and retain access to originals |
| C · Model-free MVP | 07 Unified filename, body and row search with authorization regression checks → 08 Linked database views, decision timeline and manual entries → 09 PDF page citations → 10 DOCX paragraph citations. Verify failure isolation for each format. | Disable the affected format or unified search |
| D · Search improvements | 11 Extend generations and verify interruption, resumption, concurrent edits and cancellation → 12 Evaluate hybrid vector search → 13 Experiment with graph boosts | Return to a validated earlier generation or source-text search |
| E · After separate consent | 14 Validate sharing-change policy and adoption → 15 Citation-backed suggestions and approval → 16 OCR → 17 Audio transcription. External transfers require separate security review. | Default each option off and preserve approved originals |

**Release decision** — At C, verify recovery, revocation, model-free search and desktop and 390px layouts with real PostgreSQL, object storage, workers and TLS. Consider D for default use only if it improves each language within the resource budget. PC and mobile reuse the same link and permission contracts and refresh device caches from server state. Review device permissions, offline sync and distribution independently.

Additional background includes [retrieval](retrieval.md) and [connector security and secret custody](a2-security-custody.md). The original planning review made no repository changes and ran no builds, tests or Docker workloads.
