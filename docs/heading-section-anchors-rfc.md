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
