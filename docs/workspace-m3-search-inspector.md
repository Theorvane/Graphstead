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

## Exact-head runtime acceptance

The separately granted fresh fixture at `ac5ec2a12b319619cef287e1723a565c85835c5d` passed the following checks. Its runtime revision matched that SHA and C1 remained disabled.

| Check | Result |
| --- | --- |
| Services/MCP, API, scoped access, owner setup | 51 +29 +76 +94 =250 passed |
| Actual reused-page M3 controller | 115 passed, four desktop1440/mobile390 light/dark cases |
| TOC and focus/contrast | Four native CRLF TOC selections, eight trusted focused-keyboard samples,40 contrast samples passed |
| Actual images | All16 quick/focus/inspector/content images inspected; two additional native mobile-action images inspected |
| Existing M2 matrix | 144 passed, including table/checklist/code persistence, caret and long-code scroll/source bounds |
| Existing language suite | 210 passed across four cases |
| Existing editor reconciliation suite | 83 passed, including access denial, dirty/session/row moves and lossless source neighbors |

The real M3 run preserved exact BOM, CRLF, Unicode composition, wiki/frontmatter, title and revision. It exercised semantic retrieval/provenance, live permission-refresh removal of cached search/preview metadata and denial of the revoked source. Keyword responses no longer imply a global semantic outage. No canonical read retry occurred in that M3 run.

### Supplemental native/error proof and retained first failure

A private supplemental probe first failed before scroller/error cases because its note-only locator matched three legitimate passage results. That initial failure and exact probe source remain separate; it was not a product failure or a passing run. PM authorized one cause-based rerun after source-only proof. Seven actual-component checks detected the ambiguous legacy locator, duplicate active results, wrong revision and wrong intended passage, then verified exact active note/title/heading/snippet/revision/range/full passage and keyboard selection of another passage.

The sole authorized supplemental rerun passed25 checks at the same application head. It uniquely matched the intended server citation and navigated with Alt+Home/ArrowDown before validating the unique active passage; no first/nth selector hid ambiguity. In each390 light/dark case, trusted native Tab scrolled the existing preview by140px, placed the citation action fully inside its scroller/viewport, and keyboard opening revalidated the exact canonical source. The two action images show the complete reachable controls, without CSS changes or cropping.

An owner-created empty synthetic workspace supplied a genuine semantic503 through the existing scoped API, without backend fault injection or restart. The UI displayed exact `Local semantic index unavailable`, made one search request per theme and exposed no result/preview metadata. Test-only native contexts used the server-returned workspace ID through the existing workspace header; this is not a claim that a workspace-picker feature was added. The expected legacy-settings403 denials in that scope were recorded separately from authentication failures. No unexpected401/403/429 occurred.

The private target helper SHA-256 is `6faee93f82d2e98c59772eb2f85e072cec4fb3f5adc95d91b20e9412997e38d3`; the rerun probe is `0c6c208e0861c54b958fe3f0386604acacaa5c260257c8adaab4d3b1cef0da33`. These external test-only materials are separate from the committed controller and did not adapt application/backend code.

### Authentication, cleanup and CI mapping

Whole-runner read-only limiter preflights reserved every login before execution: M3 plus initial supplemental budget4 at maximum5 active attempts, matrix/language2 at maximum5, editor3 at maximum6, then the authorized final supplemental1 at maximum6 with no other runner remaining. Each supplemental run issued one legitimate API session and reused it in native contexts; there were no phase UI relogins, key spoofing, limiter mutations or waits to bypass a limit.

The five pinned model assets were verified before loading and remained hash/size-identical afterward. Runtime used private read-only offline copies. After acceptance, the exact owned receipt, staged/original caches, provision receipt, credentials, wrapper, native browsers, isolated browser tabs/profiles, bridge/probe processes and private probe scratch sources were removed. Owned containers/volumes/networks were verified zero and the slot explicitly released before report-only work. Synthetic evidence and sanitized test sources remain private outside Git; no models or credentials entered a commit.

All three actual pull-request CI workflows passed at the runtime head: [Frontend](https://github.com/Theorvane/Graphstead/actions/runs/52127728193), [Collaboration](https://github.com/Theorvane/Graphstead/actions/runs/52127728126), [Knowledge](https://github.com/Theorvane/Graphstead/actions/runs/52127728112). Knowledge ran99 Linux/PostgreSQL-enabled tests with zero skips. The documentation-only evidence follow-up retained frontend tree `08931441a604b8ba30f372b8d6f6341de5b971d9`, app tree `b45c0c5df3355209aaba9530098bcf4bdaf69c0a` and tests tree `ad4a1f88e0834a2fbab4a60881932dc81138a13a`; final-head CI and independent COMMENT are separate gates.

### Final approved dev test-only sync

A final fetch found `origin/dev` at `b76b37fabaadc8cf9ed1a1b6682b9b797cdf4f52`, the merged/approved PR41 diagnostic docs/tests. It was cleanly merged into the M3 feature branch only, without conflicts or protected-branch writes. Frontend/app trees remain exactly the runtime identities above. The only added test paths are `tests/collaboration_handshake_diagnostics.py` and `tests/test_collaboration_handshake_diagnostics.py`, byte-identical to approved dev; M3 UI/acceptance helpers are unchanged from the runtime head. Tests tree becomes `08f064f59f80e371e4e889b51a067f189b5b7a28`, so the report does not claim whole-test-tree equality after this sync. The new diagnostic tests and final integrated CI require separate source-check evidence. No observer was used in the completed runtime, no backend behavior was adapted, and the old unknown timeout cause is not claimed resolved.

The integrated local `make check` passed, running99 Python tests with the same38 explicit platform/PostgreSQL opt-in skips; all six newly merged diagnostic tests passed, including exact epoch-contract mutation rejection and inconclusive-timeout/no-retry behavior. Frontend strict/boundary/Markdown/block-session checks also passed. Final integrated pull-request CI and independent review remain recorded in the PR evidence rather than relabelling this as new runtime acceptance.

## Approved8346 integration and source reverification

Owner-authorized integration resumed from frozen `f386b0aab81f9681e057e8840aa62c5bf8c01e19` after PR51 merged. The repository was verified public (`private=false`, ID1509705956) and personal write actor `sjungwon03` verified. Fetched dev is `8346c5ef08ea6eb59db4cc835bf2cc593637476c`, containing PR42, PR45 and PR51. PR51's actual head is `0a19143890f7675cd92aa692fc72fddbd1d841cd`, squash-merged as8346; its two files compare byte-identically with fetched dev. This verification uses the actual merged version, not earlier reviewed test bytes. The original failed CI run was not rerun.

The feature merge was clean, without shared-file conflicts or semantic adaptation. Approved backend/C2/dependency/PR51 files remain exact dev bytes. M3 workspace/search/inspector, block/session/domain/application code, shell/theme assets, HTTP adapter and existing UI acceptance helpers remain byte-identical to ac5/f386. No theme change, C2 mount, identity inference, persisted offline queue, presence or sync-status integration was introduced.

Whole trees are **not** runtime-equivalent: frontend tree is `8e653fe45471862b9a8a1fa804c2969201c3db41`, app tree `07b3833592fb59933369a0b17ce6a19be1222885`, tests tree `25938b0bb0c96eea40d8b17ffd99e0543c86a031`. PR45 adds unmounted C2 modules and exact Yjs13.6.33 dependencies. After installing the approved lock, rebuilt production JS/CSS/Markdown bundles are byte-identical to the saved pre-merge f386 build. PR42 nevertheless adds backend artifact endpoints and startup migration12, so prior250/115/144/210/83/25 and18 inspected images remain historical and are not new-head service acceptance.

Publication remains independently default-off; adoption preview/confirm and direct execution stay unavailable, with no sharing/declassification policy invented. C1 remains default-off and C2 source-only prerequisites remain blocked as documented. New backend files and migration are preserved, not reimplemented by M3.

Integrated local source checks passed: strict, pinned Biome, boundary/Markdown/block-session, frontend client66, frontend/local-image build, actual M3 isolated80 and isolated C2 browser/IndexedDB74. The latter is a simulated-C1 component fixture, not live authentication/server persistence/C2 enablement. Python ran127 tests with57 explicit skips:52 private-PostgreSQL opt-in cases, four Linux resource probes and one real-proc-fd injection probe. PR51's18 focused methods were collected; five platform probes require Linux. No skip is counted as enforcement/database pass evidence. Fresh final-head Knowledge/Frontend/Collaboration CI must record the actual hosted merge checkout and its base, separately from local source-head results.

At source-verification time no full-stack/model slot had been granted for this integration. Backend startup/schema behavior changed, so bounded acceptance was requested separately. The subsequent authorized execution is recorded below; independent same-head COMMENT and owner readiness remain gates.

### Bounded integrated runtime at0258

One separately authorized fresh fixture ran at `0258eac2b9be29ddf467ff4e2cc616bf21a7e34b`: baseline250 (services/MCP51, API29, access76, setup94), default-off/schema/adoption smoke13, unchanged actual M3controller115 and editor reconciliation83 all passed on their first execution. No matrix, language, supplemental25, WSS or broader model/load repetition occurred. Those ac5 results remain historical.

The smoke verified migration12 and the enabled canonical-note trigger, C1/publication flags OFF, exact unavailable404 for artifact list/read/publish and adoption preview/confirm (empty and synthetic disabled-receipt payloads). Canonical title/body/revision/deletion fields and version metadata digests stayed unchanged across denied requests; artifact versions/heads/publications/adoptions/action-attempt stores stayed empty. Final read-only inspection after editor saves/deletes again found flags OFF and all those stores empty. No publication flag was enabled, no adoption executed, and this is not flag-on publication/declassification or active-artifact invalidation coverage. The unchanged approved source and hosted tests establish unconditional adoption denial; runtime stayed OFF as required.

The new M3 execution passed four desktop1440/mobile390 light/dark cases, four native exact-CRLF TOC selections, eight trusted native focus samples and40 contrast samples. All16 new images were inspected. Search provenance, keyword status, stale-permission purge, revoked-source denial and exact BOM/Unicode composition/frontmatter/wiki/CRLF/title/revision preservation passed with no canonical GET retry. Editor83 exercised whole-row save/delete/move, pending separators, caret, composition simulation, lossless reload and role denial against the integrated schema/trigger. No theme or editor/C2 code was changed.

Before any post-baseline runner, read-only limiter inspection identified the actual Nginx-overwritten real-ingress key groups without logging keys or changing headers. Internal baseline count5 required no further internal logins; observed host count1 plus all seven smoke/controller/editor attempts fit10. Later preflights checked host2 + all remaining6 and host5 + final3. Smoke used one genuine API login; controller/editor used three each, with native contexts reusing the controller-issued session. No unexpected authentication failure, key spoofing, limiter mutation, quota-wait or blind retry occurred.

The same five approved pinned files were hash/size/license-verified before load, mounted read-only in app/worker and remained byte-identical afterward. Runtime was offline and bounded. Exact project receipt/staged and original models/provision receipt/credentials/wrapper/smoke scratch/browser profiles/tabs/native browsers/proxies/processes were removed; owned containers/volumes/networks verified zero and slot explicitly released before report-only work. Source helper/flag/budget/screenshot evidence remains private outside Git; no credentials or models entered a commit.

An evidence-only follow-up must preserve frontend `8e653fe45471862b9a8a1fa804c2969201c3db41`, app `07b3833592fb59933369a0b17ce6a19be1222885` and tests `25938b0bb0c96eea40d8b17ffd99e0543c86a031` from this runtime. Final-head CI/hosted-merge attribution and independent COMMENT must be recorded separately; runtime evidence is not relabelled as a later execution.

## Remaining scope and limits

This is the command-search/knowledge-inspector slice, not all M3 administration. Workspace/member/access/MCP-token management, shortcut dialog and auth polish remain follow-up work. Revision history lacks a supported read API; no fake control is exposed. Stable backend-verified account identity/lifecycle remains a separate contract, so this slice does not enable a persisted C2 offline queue or invent presence/indexing status.

OS IME, physical touch/mobile hardware, screen-reader audio and other browser engines were not tested; composition events and trusted Chromium keyboard automation are not substitutes. Existing unsupported Markdown—including source-only callout/toggle cases—retains source fallback. Historical66/c852/8d/eaf failures remain attributed to their original heads. This C1-off M3 run does not diagnose the old lock/unknown-WebSocket-timeout history or establish C2/WSS acceptance. Independent current-head review and owner readiness remain pending; no approval, merge, enablement, deployment or live access is authorized.


## Approved PR48 reconciliation

The owner authorized composition with approved `dev`
`e58f058440d20ebdbf804ef7adcdca7a9a482129`. The two overlapping files were
`frontend/presentation/workspace.tsx` and `app/static/workspace-shell.css`.
The incoming PR48 shell is the foundation. Backend, migrations 18–20, OAuth,
sharing, vendor assets, i18n resources, C2 modules, both Blocks renderers and
package/lock files remain byte-identical to that approved base. No PR49 code is
imported. Publication and C1 remain default off; adoption remains deferred.

Authorized composition extends the M3 command component and its UI tests:

- One localized command search replaces the duplicate legacy search surface.
  PR48 tag requests seed explicit keyword searches without executing them.
  Lexical highlighting, retrieval badges and citation provenance remain visible.
- Search RAG copy rechecks the current workspace/note context, performs fresh
  authorized retrieval, compares the displayed provenance and validates current
  result revisions before copying. Query, navigation, revocation, changed results
  or closure cancel stale work. Raw results are not logged or stored, and copying
  never invokes an agent or provider.
- Source, Split and Preview are additive modes. Row and continuous Blocks retain
  their original implementations, preference and default behavior. Source editing
  uses the lossless LF projection; TOC selection retains canonical CRLF offsets
  and yields to newer user focus or edits.
- Agent, Connections/graph, Outline, tag and RAG inspector tabs coexist with the
  M3 native knowledge disclosures. PR48 settings, account, sharing and agent
  surfaces are retained; this change does not expand their backend capabilities.

Historical runtime results at `ac5ec2a`, `0258eac2` and the documentation-only
`638510b5` are not runtime evidence for this changed backend and shell. Fresh
integrated acceptance and an independent exact-head COMMENT remain required.
No new model/full-stack slot has been granted for this reconciliation.

The deterministic fixture was updated to use the actual production stylesheet
order and allowlist the three existing nested vendor stylesheets. Earlier fixture
failures are retained: the old login controller omitted PR48’s required username;
missing vendor assets left the focus token undefined; and an obsolete F6 step
cycled away after selecting the Connections tab had already established inspector
focus. No focus assertion or contrast threshold was weakened, and no additional
product outline rule was retained. Synthetic API tests do not establish live
permissions, ranking, model inference or durable persistence.

The production-order isolated UI suite passes 303 checks: both renderers × EN/KO
× desktop/mobile × light/dark, additive modes, five inspector tabs, localized tag
seeds, exact source projection, trusted keyboard outlines/contrast and negative
controls, fresh RAG validation and stale/denied copy cancellation. These are
synthetic APIs. Local strict TypeScript, Biome, frontend build, boundary, Markdown
and session checks pass. The integrated local Python discovery runs 183 tests with
85 skips: 69 PostgreSQL opt-in, 11 Windows DPAPI, four Linux enforcement and one
procfs fault-injection check. Hosted CI and any future real-service outcomes must
be attributed separately to their actual checkout and head.


### Selected-locale acceptance migration (test-only, in progress)

The historical 210 language checks described a fixed Korean document/editor and
English shell. Approved PR48 instead selects EN/KO for document and composition
labels. Running those obsolete assertions unchanged would not test this contract.

| Historical assertion | Replacement or retained boundary |
| --- | --- |
| Fixed HTML Korean and English shell labels | Selected EN and KO document/topbar/mode labels at both widths/themes |
| Fixed English menu portals | Selected-locale portal/menu labels, outside the app root, Escape focus restoration |
| Fixed Korean search options | Selected-locale dialog/quick-switch/empty placeholder; entered query remains neutral |
| Old `.editor-modes` and `.preview` selectors | Additive `.m3-editor-modes`/`.m3-preview`; actual selected mode and renderer asserted |
| One row renderer and Source/Preview projection | Both row and continuous renderers through Source/Split/Preview/Editor; exact BOM/CRLF/Unicode body/title/revision after each transition |
| Neutral arbitrary note/title/breadcrumb/source/preview | Retained strict neutral-language checks; no locale inferred from user text |
| Fixed Korean inspector/settings | Selected-locale inspector/dialog labels; existing settings/provider functionality is not reimplemented or inferred from locale tests |
| Pinned/new-page/row-action feature behavior | Historical observations remain historical; not counted as selected-locale replacement coverage until exercised against the changed shell |

The editor runner now fills the genuine username supplied by the protected fixture
along with its password. It supplies no guessed/default account and fabricates no
session. Source-only controls deliberately omit username, mis-tag document locale
or user content, or undo a requested mode transition; each must be detected by the
actual controller. Current check totals are new totals, never relabeled as210.

The first revised actual-app fixture stopped at the Source accessible-label locale:
its translated UI label inherits neutral `lang=""` from the user-content wrapper.
The neutral textarea and exact source projection passed. This is retained as a
product metadata failure; test-only authorization does not permit changing the
workspace component or weakening the label assertion. No new runtime/model slot
was used. Full positive coverage and new-head CI remain pending resolution.


The PM subsequently authorized only `lang={lang}` on that existing translated
source label. The wrapper and textarea remain neutral. With that one-line product
fix, the actual-app deterministic language controller passes **594 checks across
16 cases** (EN/KO × row/continuous ×1440/390 ×light/dark), including exact canonical
BOM/CRLF/Unicode/title/revision preservation after each mode transition, selected
label/portal/dialog language and keyboard dismissal/focus. This source-only proof
uses synthetic APIs and is not real persistence or authorization acceptance.
The four negative controls detected their intended missing-username, wrong-locale,
user-content mistag and reversed-mode failures. Private fixtures cleaned their
TLS/session/browser resources; no model or stack was provisioned.

The separately authorized sign-out runner correction scopes the action to one
account-menu `.del` role-menuitem, asserts its localized Sign out identity and
verifies both removal of authenticated UI and a401 session response before any
member login. No first/nth fallback or auth behavior change is used. The same
precise checks are exercised by the actual M3 controller. These extra checks
change runner totals; historical editor83/controller115 counts are not reused.
