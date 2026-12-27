# M3 command search and knowledge inspector

Issue [#43](https://github.com/Theorvane/Graphstead/issues/43), first focused M3 slice from roadmap #22. Base: fetched dev `ea579f26f2da23ccce1c85ea8ca8954c704d5d48` with approved M2 merged.

## Scope and ownership

This slice improves command search and TOC/backlink/outgoing inspection using existing scoped read APIs. Workspace/member/access/MCP administration and shortcuts/auth polish follow separately; no full M3 completion is claimed. Revision history has no current read API and requires a backend capability decision rather than a fake control.

M3 owns `frontend/presentation/workspace.tsx`, new search/inspector presentation components, shell/inspector CSS and focused UI tests. The composition entry `frontend/workspace.tsx` needs no change. C2 owns `blocks.tsx`, `block-session.ts`, new collaboration modules and package/lock/dependency proposals; this lane does not edit them. A later sync-status mount requires an agreed lifecycle contract and sequential handoff. Backend/main/store/migrations/knowledge remain with their backend owner.

## Safety and verification plan

Quick switching uses only current visible note summaries; full-text and semantic results come from server-authorized search. Query/mode/session/policy transitions invalidate prior results. Composition keys remain text input, Escape restores focus and navigating a result retains the canonical dirty-note guard. The inspector uses only visible graph targets and scoped backlinks, with no history-data invention.

Strict/Biome/build/boundary/Markdown/unit checks, focused keyboard/mouse/race tests and actual final-head CI are required. PM must grant the single real-service stack before runtime acceptance and desktop1440/mobile390 light/dark captures. No implementation or passing acceptance is claimed by this scaffold. Keep draft pending exact-head independent review; no merge/deploy/live access.
