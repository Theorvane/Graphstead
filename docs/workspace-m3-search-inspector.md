# M3 command search and knowledge inspector

Issue [#43](https://github.com/Theorvane/Graphstead/issues/43), first focused M3 slice from roadmap #22. Base: fetched dev `ea579f26f2da23ccce1c85ea8ca8954c704d5d48` with approved M2 merged.

## Scope and ownership

This slice improves command search and TOC/backlink/outgoing inspection using existing scoped read APIs. Workspace/member/access/MCP administration and shortcuts/auth polish follow separately; no full M3 completion is claimed. Revision history has no current read API and requires a backend capability decision rather than a fake control.

M3 owns `frontend/presentation/workspace.tsx`, new search/inspector presentation components, shell/inspector CSS and focused UI tests. The composition entry `frontend/workspace.tsx` needs no change. C2 owns `blocks.tsx`, `block-session.ts`, new collaboration modules and package/lock/dependency proposals; this lane does not edit them. A later sync-status mount requires an agreed lifecycle contract and sequential handoff. Backend/main/store/migrations/knowledge remain with their backend owner.

## Safety and verification plan

Quick switching uses only current visible note summaries; full-text and semantic results come from server-authorized search. Query/mode/session/policy transitions invalidate prior results. Composition keys remain text input, Escape restores focus and navigating a result retains the canonical dirty-note guard. The inspector uses only visible graph targets and scoped backlinks, with no history-data invention.

Strict/Biome/build/boundary/Markdown/unit checks, focused keyboard/mouse/race tests and actual final-head CI are required. PM must grant the single real-service stack before runtime acceptance and desktop1440/mobile390 light/dark captures. Keep draft pending exact-head independent review; no merge/deploy/live access.

## Implementation contract

The read-only command component uses the existing Radix dialog lifecycle and an input/listbox active-descendant relationship. Arrow keys choose results; native Home/End editing is retained, with Alt+Home/End for first/last result. Only the result list scrolls. Composition submission and Escape do not execute commands. Quick switching uses the bounded visible navigation list; content search trusts its own server-scoped response rather than treating that bounded list as an exhaustive authorization set. Query/mode/unmount generations reject late responses; preview/copy/open revalidate live access and known-unavailable targets are purged from shell caches. Read conflicts require a deliberate new search; no mutation replay is introduced.

Native disclosures provide TOC, incoming/outgoing and graph sections. Outgoing targets require an existing visible graph node. This does not invent a revision-history endpoint. Reviewed official [WAI-ARIA combobox guidance](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/) and [Radix Dialog lifecycle](https://www.radix-ui.com/primitives/docs/components/dialog) on 2026-12-27; no dependency change is needed.

## Local verification

The isolated actual-component/workspace browser suite passed 49 checks, covering quick-switch identity, literal query input, keyboard/composition/focus, pending/error/empty states, out-of-order query/mode/preview responses, permission rechecks before preview/copy, revoked metadata purge, bounded navigation-list versus authorized search results, native disclosures, mobile bounds and dirty-note cancellation. It also verifies exact CRLF-backed TOC selection through the mobile close-focus lifecycle and that a pending desktop TOC frame cannot override a newer dialog. Its injected APIs and eight synthetic visual preflights are not real persistence proof.

Strict TypeScript, pinned Biome, build and `GRAPHSTEAD_TEST_POSTGRES=1 make check` passed locally. Python ran 93 tests with four Linux-kernel enforcement probes skipped on macOS; private-PostgreSQL cases ran. These four probes require Linux CI/runtime evidence and are not claimed locally. Fresh real-service/API/access/setup/UI/language/persistence, actual final-head CI and independent review remain pending.
