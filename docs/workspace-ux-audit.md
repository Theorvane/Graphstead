# Workspace UX audit and M1 delivery

Issue #22 · draft PR #23. Baseline dev: `84562d77ee89d5955bd43a3314e2f652e918600b`.
Main reconciled: `1f5315157074bee2835aa8a3b8cce6bf06b8c053`; PR #21 retains its 12-character owner password minimum. The feature branch merges this ancestry without pushing either protected branch or replacing the v2 theme.

## Reference and actual product gaps

Reviewed official [Notion sidebar guidance](https://www.notion.com/help/navigate-with-the-sidebar) in Orca on 2026-12-27, including its embedded workspace/sidebar product example, plus official [page styling guidance](https://www.notion.com/help/customize-and-style-your-content). These describe flexible sidebar width, favorites, collapsible content groups, contextual actions and a restrained reading area. They are interaction references, not a request to reproduce their product: no Notion code, images, icons or other proprietary assets are copied.

The real baseline Graphstead app has authenticated UUID-based page opening, notebook/title-prefix groups, keyboard tree movement, search, settings, a mobile Radix drawer and a lossless Markdown editor. Its sidebar has a fixed width and no favorites; the top bar mixes title editing, mode switching and account actions; the inspector is always open on desktop; settings/theme/logout are buried in the page menu. The reading area lacks a separate page title/metadata hierarchy. Public-safe before screenshots record those observations.

## Milestone boundaries

| Milestone | Concrete deliverable | Acceptance and current gap |
| --- | --- | --- |
| M1, this PR | Resizable/collapsible sidebar, session-scoped pinned visible pages, real parent/child pages inside notebook groups, contextual open/pin actions, explicit disabled subpage-creation affordance, search and bottom theme/settings/account controls | Pointer and keyboard resize bounds; no hidden-page resurrection; UUIDs, dirty guards, focus and keyboard preserved; 390px drawer; no server or Markdown engine change |
| M1, this PR | Calm breadcrumb/save/access/menu chrome; separate mode strip; centered 752px canvas with title, source word count, revision and existing manual tags | Light/dark 1440×900 and 390×844; actual-state contrast; source save/reload and lossless fixtures; English fictional note content only |
| M2, follow-up | Block gutter drag/actions; slash icons, groups, filtering and keyboard; inline formatting toolbar; callout/toggle/code-copy/table/checklist craft | Define supported syntax and byte-preserving edits per block; keyboard and touch alternatives; selection/composition and accessibility checks before widening editor scope |
| M3, follow-up | Command search/snippets; collapsible knowledge inspector TOC/backlinks/outgoing/history; workspace/member/access/MCP admin UI; toasts, shortcuts and auth polish | Typed authenticated API coverage and explicit consent gates for each surface; access and revocation races; no fake administrative or sharing behavior |

The existing notebook groups now contain real parent/child pages from the authenticated summary API. Missing parents are not fetched or exposed; cycles are bounded and every visible UUID remains represented. Indentation caps at eight steps to keep deep pages readable; semantic depth and parent IDs remain exact. Keyboard collapse/expansion and filtering retain the visible ancestor path. Nested-page creation and sharing administration remain separate UI work. Subpage-creation and share/access controls explicitly say they are unavailable in this client. Session pins contain IDs only in React memory, are filtered through the current server-returned note list, and clear when session/access context clears; they are not durable server favorites. New-page plus creates an ordinary page, with no implied parent. Source word count is whitespace-based and deliberately labelled as such. Fonts use Inter when locally available, then system fallbacks without remote font requests.

## Security and compatibility

No backend feature, deployment, provider call, live-system access or permission change is introduced. Markdown/domain/use-case code is unchanged. Manual tags remain manual; semantic colors and disabled external classification remain distinct from brand accents. Signal Magenta Pink v2 and Diagonal Grid geometry/assets remain canonical. Main history brings existing README/owner-password changes into dev ancestry; those are not new M1 functionality.

## Verification and capture provenance

Application source tested and captured: `b470bc538f3f24d807671dcde8cd853b071ca60d`. [Screenshot provenance and matrix](assets/workspace-m1/capture-notes.md) and [public synthetic verification data](assets/workspace-m1/verification.json) record the results. The later evidence commit changes documentation/assets only; the final exact-head CI, fresh real-service acceptance, cleanup and independent review URLs are recorded in the PR evidence comment.

| Check | Actual result at the application source SHA |
| --- | --- |
| `make setup` | Python 3.12 / Node 22 and exact locks installed; no dependency/lock changes |
| `npm run format:check`, `lint`, `check:biome`, `check` in frontend | All pass, exact-pinned Biome and strict TypeScript |
| `make check` | 18 boundary/client/navigation/hierarchy tests, 7 block-session tests, 21 Python tests, 7 lossless Markdown fixtures, renderer boundary and compilation pass |
| `make build` | Frontend bundles and production Docker image pass; generated bundles remain ignored |
| `node tests/workspace-shell-browser.mjs PAGE_ID` | 127 real Orca interaction/assertion checks pass, including pointer/keyboard resize, collapse focus, pin/group actions, search/menu/drawer focus, dirty-navigation cancellation, byte-preserving title save, genuine empty editor/Draft status, graph-to-title navigation, real hierarchy/filter/breadcrumbs, disabled-action isolation and memory-only pins |
| Actual Chromium styles at 1440×900 / 390×844 in both themes | 88 actual-state measurements pass (72 in the shell runner plus 8 parent-disclosure icon/focus and 8 dirty-save/manual-tag checks using the same computed-style method): minimum text 5.15:1 against 4.5:1; minimum control/selection/focus 3.89:1 against 3:1. Covers hover, keyboard focus, selected row/mode, page menu and disabled menu states |
| `node tests/theme-browser.mjs PAGE_ID` | 156 separate token-pair probes pass across four viewport/theme combinations; canonical palette, neutrals, CTA ink, tags/status and brand geometry remain intact. These probes are distinguished from the actual-state measurements above |
| `GRAPHSTEAD_RECONCILIATION=1 ... node tests/editor-browser.mjs` on the owned receipt | 83 full editor/browser checks pass at the application source SHA: UUID/anchor navigation, continuous typing, slash/input rules, active-row operations, selection/caret, save/reload and exact BOM/Unicode/frontmatter/wiki/CRLF neighbors, mobile and member access denial |
| Fresh local API/MCP/workspace/owner-setup acceptance | Initial isolated baseline run passed, including 94 owner-setup checks; final exact-head run and report counts are in the PR evidence comment |
| Screenshot/privacy QA | Ten original PNGs, about 1.0 MB total; all expected dimensions checked and all layouts/icons/errors/privacy visually inspected; final app console has no entries |

Resolved verification failures are not hidden: invoking Biome from the repository root picked an ancestor configuration, so scoped formatting/checks were rerun from frontend; an initial fixture source refresh overwrote the harness-only loopback proxy configuration and caused transient 502/400 responses, corrected within this owned stack; initial browser assertions targeted the hidden desktop navigation on mobile and a theme state altered by capture setup, corrected with drawer-scoped controls and a fresh navigation; the graph-to-title test caught Radix restoring focus to the menu trigger, fixed through its close-focus lifecycle. Final QA also isolated disabled row actions from note navigation. The final interaction and contrast suites pass using actual UI controls, and subsequent captures show the healthy app.

OS IME is not manually certified: the editor regression uses composition-event/keyCode simulation and records that limitation. No live installation, production note, remote integration/recovery/deployment, external classifier/provider or administrative feature is exercised or claimed. M2/M3 capabilities remain explicit follow-ups. Keep draft until automated pull_request Frontend quality checks and independent Code Reviewer COMMENT review cover the actual final head with all findings resolved; material fixes require re-review. This does not authorize approval, merge or deployment.


## Independent review language follow-up

Review [6519485004](https://github.com/Theorvane/Graphstead/pull/23#pullrequestreview-6519485004) identified one P2: English M1 passages inherited the Korean document language. English navigation, chrome, empty states, metadata captions and all three portaled shell menus now declare English locally. The document and legacy Korean dialogs/editor stay Korean. User titles, paths and tags explicitly reset inherited language; title/filter/search labels use separate language-scoped references so entered values do not inherit an English label language. The English empty title/filter placeholders keep their known language only while empty. The native sign-out confirmation uses Korean to match the unchanged document language.

`node tests/workspace-language-browser.mjs PAGE_ID SYNTHETIC_NOTE_ID` exercises the real authenticated loopback app at 1440×900 and 390×844 in both themes. It checks actual closest-language inheritance, portaled page/row/account menus, multilingual user data, Korean settings/search/editor boundaries, unique referenced-label IDs, focus return and unchanged note bytes/title/revision. Exact-head results and re-review status are recorded in the PR follow-up comment; the original M1 captures and broad verification remain historical evidence, not a substitute for this regression. Screen-reader audio is not manually certified.
