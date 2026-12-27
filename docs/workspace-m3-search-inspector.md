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

The isolated actual-component/workspace browser suite passed 68 checks, covering quick-switch identity, literal query input, keyboard/composition/focus, pending/error/empty states, out-of-order query/mode/preview responses, permission rechecks before preview/copy, revoked metadata purge, bounded navigation-list versus authorized search results, native disclosures, mobile bounds and dirty-note cancellation. It also verifies exact CRLF-backed TOC selection through the mobile close-focus lifecycle and that a pending desktop TOC frame cannot override a newer dialog. Focus cases require a focused document, trusted Tab, active target, a visible 2px outline and at least3:1 contrast; an injected missing-outline negative control is detected and removal restores the indicator. Its injected APIs and eight synthetic visual preflights are not real persistence proof.

Strict TypeScript, pinned Biome, build and `GRAPHSTEAD_TEST_POSTGRES=1 make check` passed locally. Python ran 93 tests with four Linux-kernel enforcement probes skipped on macOS; private-PostgreSQL cases ran. These four probes require Linux CI/runtime evidence and are not claimed locally. Fresh real-service/API/access/setup/UI/language/persistence, actual final-head CI and independent review remain pending.

## First real attempt and focus-measurement correction

At `66c0790bbefcc2ae4868d85129bdae620be16511`, all three actual pull-request CI jobs passed; Linux knowledge CI ran99 tests with no skips. The one fresh C1-off fixture passed services/MCP51, API29, access76 and setup94 (250 total). The M3 controller then stopped after seven checks and four passing text-contrast samples on a missing-outline assertion; it had not recorded the document-focus precondition. That failed result is retained; M3 UI, language and editor persistence are not marked passed.

Isolated reproduction using the same Orca focus/Tab sequence recorded a trusted Tab event and the correct `activeElement`, but `document.hasFocus()`, `:focus` and `:focus-visible` were false. Standalone Chromium recorded a focused document, trusted Tab and the existing solid2px outline. A candidate `:focus` CSS fallback did not fix an unfocused document and was removed; CSS/backend bytes remain identical to66c0790. The correction changes tests rather than hiding the failure or lowering contrast/outline thresholds.

The revised real controller measures focus in focused Chromium contexts using the existing TLS-validating loopback bridge. It reuses the controller's legitimately issued session cookie in memory, without another login, secret logging, URL/storage persistence or TLS bypass. It requires trusted Tab, document/element focus and `:focus-visible`, then measures the original2px/3:1 assertions and verifies actual UUID quick-switch opening. A local preflight of that actual helper passed20 checks/eight focus samples with injected APIs; it is not new real-service proof.

The failed fixture was receipt-cleaned: zero owned containers/volumes/networks, receipt/staged and original model cache/provision receipt/wrapper removed, controller profiles/tabs/bridge closed and slot explicitly released. First-failure reports/capture and baseline evidence remain private outside Git. A new exact-head CI/PM slot and fresh remaining real UI/language/editor proof are required before independent review or readiness.

A separate isolated negative regression reproduced a pending desktop TOC frame overriding a newer source edit/caret. One presentation guard now leaves an already focused source editor alone; the regression fails before that guard and passes after it. This is a product correction separate from the inactive-document measurement issue, so the old250 baseline is not claimed as new-head acceptance.

## Second real attempt and TOC assertion ordering

At c852f41952710c59c5463a408bf3b003439cac5c the fresh C1-off baseline250 passed again. A read-only limiter check found a maximum5 active attempts under any key, with3 reserved for the entire M3 runner. Native focused-document/trusted-Tab/2px/3:1 probes passed for command controls and inspector; incoming/outgoing checks also passed. The controller stopped after16 checks on a source-focus wait after it had already clicked close-inspector. No unexpected authentication failure or retry occurred.

The isolated sequence confirms TOC focuses/selects source first, then a later close-inspector action legitimately moves focus to its trigger. The corrected controller validates TOC focus and exact CRLF-backed selection through trusted keyboard activation in the focused native context, before any later action. Background Orca still validates mode, links, snippets and canonical bytes, but is not used to assert focused-document behavior. The actual native helper passed28 isolated preflight checks/eight focus samples with injected APIs. These changes are test-only; application/backend/CSS bytes equal c852f41.

The second failure, three captures, baseline and budget evidence are retained privately under their original head. Receipt/model/provision/browser/native/proxy resources were cleaned and the slot released. Full M3, revocation, language and editor persistence remain pending a separately granted exact-head fixture; neither partial attempt is relabelled as a pass.

## Third real attempt and retained-mode controller correction

At 8d6135c2bec57eb43a39dfa0a605531ae531b760 all three actual pull-request CI jobs passed and the fresh C1-off baseline250 passed. The M3 controller stopped after37 checks in the second desktop theme because it waited for Blocks after navigation had intentionally retained Source mode from the previous TOC action. Both desktop themes had passed native focused-document/trusted-Enter TOC activation, exact CRLF selection and trusted-Tab/2px/3:1 focus checks. Mobile, revocation, language and editor persistence remained unrun. The first failure, six captures, baseline and limiter-budget evidence remain private. Owned receipt, model caches, browser/proxy resources and stack were cleaned and the slot released.

The correction is test-only: the actual controller asserts retained editing mode after quick switching, then explicitly selects Editor before Blocks-dependent actions. TOC separately asserts Source mode. No application, CSS, backend, C2 binding or shared acceptance harness changes accompany this correction.

`tests/workspace-m3-controller-fixture.mjs` runs the entire actual controller with the real built application, TLS-validating bridge and native focused Chromium helper against deterministic in-memory synthetic APIs. It exercises the reused page across desktop1440/mobile390 light/dark, command search, inspector open/close, TOC, case transitions and mockable revocation/cleanup. This is controller stabilization, not PostgreSQL, authorization, ranking, inference or durable-persistence acceptance. Its opt-in legacy-mode negative control deliberately fails when Source is retained into the second case. A first positive local run also exposed a wait predicate returning a DOM element through the browser bridge; it is preserved separately, and the predicate now returns a boolean without changing its readiness condition.

The injected HTTPS fixture disables its own idle keep-alive expiry for the bounded controller run. An earlier local transport reset is retained rather than retried; this mock configuration does not establish the cause of that reset or validate the real proxy connection lifetime. Real TLS/API behavior remains part of the next separately authorized service acceptance. No client transport retry was added.

Run the full injected controller with the same browser executable/module variables as the real runner:

```sh
node tests/workspace-m3-controller-fixture.mjs
GRAPHSTEAD_M3_LEGACY_MODE_NEGATIVE=1 node tests/workspace-m3-controller-fixture.mjs
```

The negative command succeeds only when it observes the named legacy-mode assertion failure. Reports distinguish injected execution from real-service acceptance and keep generated captures, private certificates and access material outside Git.

The complete positive injected run passed111 checks across all four cases, four native TOC keyboard selections and eight focused-keyboard samples. It used exactly three successful mock logins (owner API, owner UI and member), completed mock revocation checks, deleted all created mock notes and closed the server/cleared session memory/removed its private TLS and credential root. The retained-Source negative run detects the obsolete Blocks assumption in the second desktop theme. Application/backend tree identities remain frontend `047e57e4ebb19b39edda86c52c76abd29e5bfeda` and app `b45c0c5df3355209aaba9530098bcf4bdaf69c0a`, equal to8d6135c/c852f41.

Remaining service-only checks are a fresh exact-head baseline/API/access/setup run, real semantic/search provenance and permission revocation, complete real desktop/mobile light/dark captures and contrast, unchanged language suite and editor reconciliation/persistence. The injected sequence supplies no replacement for those gates. A new PM single-stack grant and independent current-head review remain required.

## Fourth real attempt and truthful search status

At eaf8185f53e2164766bc94cfe4bf69d34a17c6d7 the fresh C1-off baseline250 and complete actual M3 controller111 passed. The controller recorded four native TOC cases, eight focus samples,40 contrast samples and16 captures, with exact BOM/CRLF/title/revision preservation, real semantic search and revocation purge. Limiter preflights found maximum5 active attempts under any key, with3 reserved for M3 and then2 for the unchanged matrix/language runner; no unexpected auth failure or request retry occurred.

Visual inspection stopped at image4/16: a successful keyword search displayed the inherited “semantic index offline” message. A read-only same-fixture diagnostic returned keyword `semantic_available=false` and semantic `true`,20 results each. The flag on a canonical keyword response means semantic retrieval was not used, so it cannot establish global index health. The same wording existed in the pre-M3 shell. The earlier injected fixture incorrectly returned `true` for every mode; its controller proof did not cover this distinction. It now returns `false` for keyword, and a new actual-controller assertion fails before the presentation fix.

The narrow M3 correction removes the unsupported global-health claim and its unused workspace state/callback/prop. Successful responses retain provenance/version guidance; actual API errors, including canonical semantic-unavailable503, remain explicit and are not retried. Backend, HTTP adapter, C2, dependencies and shared harness are unchanged.

The matrix runner was intentionally interrupted in desktop dark after the visual finding. Language210, editor83 and the remaining12 image inspections are unrun; no overall acceptance pass is claimed. Failure/captures/baseline/diagnostic and model hash evidence remain private under eaf8185. All five model hashes were unchanged. Receipt/staged and original model caches/provision receipt/credentials/browser profiles/tabs/native browser/proxies/processes were removed, owned containers/volumes/networks verified zero and slot explicitly released before source work. The new product head requires fresh actual CI, a new PM grant and real-service acceptance, then independent review.

After cleanup, source-only inspection completed all16 retained images: the same status defect appeared in all content cases. Citation controls at390 can begin below the initial preview scroll position. The actual-component regression now uses trusted Tab to reach those controls, asserts the focused action lies inside both its scroller clipping rectangle and viewport, then activates permission-validated copy. All four viewport/theme cases pass without CSS changes, forced cropping or lowered bounds.

With the corrected API flag, the complete injected controller passed115 checks/four TOC/eight focus/40 contrast/16 captures and three successful mock logins; its retained-Source negative control detects the intended case-two failure after42 checks. The isolated component/workspace suite passed80, including the citation-scroll cases and exact canonical semantic-unavailable503 with no retry. Strict TypeScript, pinned Biome, build and frontend unit51 passed. These are source-only proofs; the eaf real run remains visually failed, and language/editor/new-head real-service acceptance remains pending.

The final local default `make check` also passed boundaries, Markdown roundtrip and block-session checks, and ran93 Python tests with38 explicit skips (opt-in private PostgreSQL cases and Linux-only enforcement probes). Those skipped cases are not local pass evidence; the current-head knowledge CI must run its PostgreSQL opt-in and Linux probes. `make build` passed both the frontend bundle and local image build. No new full stack or model cache was started for these source checks.
