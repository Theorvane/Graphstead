# Graphstead — Find files from multiple PCs and your own documents in one place

> Planning document grounded in `dev @ 7534aed`. No code or runtime verification was performed.

**The original proposal leaves PC-to-PC sync to existing tools. Graphstead manages those same files on the web, links them to documents and tasks, and takes you from a search result to the original source.**

> **Finalized decision note (owner, #110).** The product target is Web + PC Desktop + Mobile on one canonical self-hosted Graphstead server. It combines Nextcloud-like file management and multi-PC sync, Notion-like documents, databases and Kanban, AutoRAG search, and LLM-independent personal memory and ontology. The external sync options and exclusions below describe the original starting point. For Graphstead-managed sync, the [clients and sync plan](plan-clients-sync.md) takes precedence. PostgreSQL and SeaweedFS (S3) form the single canonical store. Use a CouchDB-inspired monotonic `change_seq` cursor feed, `rev`, `sha256` and conflict copies. Do not deploy CouchDB unless offline writes across independent servers receive separate approval.

| Role | Responsibility and scope |
|---|---|
| Multi-PC sync | NFS and SMB on a NAS provide shared storage. For offline copies, use Syncthing between PCs and the NAS or choose the Nextcloud client. Keep the existing sync app for any cloud service already in use. |
| File management | Graphstead supports folder browsing, search, previews and downloads. Enable uploads, renaming and trash only for writable connections. Show file size, modification time and version. |
| Documents and tasks | Keep the existing Markdown editor, databases and Kanban. Link files as attachments in documents and view the same tasks in a table or on a board. Leave Git and Linear to existing development tools and plugins. |
| AutoRAG-style search | Search documents and files in one box. Select evidence to open the corresponding paragraph, line or PDF page. Summaries are optional. Keyword search works without a model. |

## Start with one storage location

**Start with one folder that already syncs.** When a PC edits a file, the existing tool updates the NAS or server. Graphstead rereads only the changed files without creating another copy. Connect the folder read-only to a personal workspace first.

- **Supported in this approach** — Open and link existing files and Graphstead documents in one view. For example, link a specification to meeting minutes and later search both together.
- **Conditional** — To propagate web edits to other PCs, save through the same synced folder or the service’s official API. Never write directly to Nextcloud’s internal data or managed buckets. External folders follow the source service’s version and trash behavior.
- **S3 only** — Use a dedicated prefix in the existing SeaweedFS or S3-compatible store. S3 alone does not sync PCs. Start with rclone for one-way copies. If two-way sync is essential, give one service such as Nextcloud control of writes.
- **Discouraged in the original proposal** — Running multiple sync apps on the same folder or building a sync engine in Graphstead. Keep separate backups because sync propagates deletions too.

## What to include and what to leave out

- **Essential** — Unified file and document search, stable internal links across moves, source version checks and results filtered by access rights. Hide previews and results for deleted files and files the user can no longer access.
- **Leave out initially** — Simultaneous support for every store, dedicated PC and mobile sync apps, Git repository clones, Linear issue copies and automatic AI document writing. Preserve Markdown and original files in formats readable outside the app.

> **Finalized decision note (owner, #110).** Default to local repository folders, Linear plugins or MCP, and Graphstead’s read-only MCP. Keep Git clones and Linear mirrors out of Graphstead. See the [ontology and retrieval plan](plan-ontology-rag.md) for references and access boundaries.

## Four phases and the first issues

| Phase | First issue and completion criteria |
|---|---|
| 0 · Documents | A page created from a database row appears immediately in the document list. Deleting the row leaves the linked document intact. |
| 1 · Files | Open one designated folder read-only on the web. A file saved on PC A appears on PC B and the web. Its download matches the original. |
| 2 · Search | Search TXT and Markdown files alongside the wiki and jump to the source line. Confirm that stale content disappears after edits and deletions before adding PDFs. |
| 3 · Writes | Allow uploads to one selected store. Report conflicts between two PCs without overwriting either change. Add renaming and recovery next. |

**Phase 2 is the first day-to-day use target.** Keep managing files in familiar folders while using Graphstead to write documents and search across both.
