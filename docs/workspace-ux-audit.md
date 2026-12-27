# Workspace UX audit and M1 delivery

Issue #22 · draft PR #23. Baseline dev: `84562d77ee89d5955bd43a3314e2f652e918600b`.
Main reconciled: `1f5315157074bee2835aa8a3b8cce6bf06b8c053`; PR #21 retains its 12-character owner password minimum. The feature branch merges this ancestry without pushing either protected branch or replacing the v2 theme.

## Reference and actual product gaps

Reviewed official [Notion sidebar guidance](https://www.notion.com/help/navigate-with-the-sidebar) in Orca on 2026-12-27, plus official [page styling guidance](https://www.notion.com/help/customize-and-style-your-content). These describe flexible sidebar width, favorites, collapsible content groups, contextual actions and a restrained reading area. They are interaction references, not a request to reproduce their product: no Notion code, images, icons or other proprietary assets are copied.

The real baseline Graphstead app has authenticated UUID-based page opening, notebook/title-prefix groups, keyboard tree movement, search, settings, a mobile Radix drawer and a lossless Markdown editor. Its sidebar has a fixed width and no favorites; the top bar mixes title editing, mode switching and account actions; the inspector is always open on desktop; settings/theme/logout are buried in the page menu. The reading area lacks a separate page title/metadata hierarchy. Public-safe before screenshots record those observations.

## Milestone boundaries

| Milestone | Concrete deliverable | Acceptance and current gap |
| --- | --- | --- |
| M1, this PR | Resizable/collapsible sidebar, session-scoped pinned visible pages, notebook groups, contextual open/pin actions, explicit unsupported subpage affordance, search and bottom theme/settings/account controls | Pointer and keyboard resize bounds; no hidden-page resurrection; UUIDs, dirty guards, focus and keyboard preserved; 390px drawer; no server or Markdown engine change |
| M1, this PR | Calm breadcrumb/save/access/menu chrome; separate mode strip; centered 752px canvas with title, source word count, revision and existing manual tags | Light/dark 1440×900 and 390×844; actual-state contrast; source save/reload and lossless fixtures; English fictional note content only |
| M2, follow-up | Block gutter drag/actions; slash icons, groups, filtering and keyboard; inline formatting toolbar; callout/toggle/code-copy/table/checklist craft | Define supported syntax and byte-preserving edits per block; keyboard and touch alternatives; selection/composition and accessibility checks before widening editor scope |
| M3, follow-up | Command search/snippets; collapsible knowledge inspector TOC/backlinks/outgoing/history; workspace/member/access/MCP admin UI; toasts, shortcuts and auth polish | Typed authenticated API coverage and explicit consent gates for each surface; access and revocation races; no fake administrative or sharing behavior |

The existing notebook group tree is retained; it is not presented as a new parent/subpage model. Page hierarchy and sharing administration require separate UI/API design. Subpage and share/access controls explicitly say they are unavailable in this client. Session pins contain IDs only in React memory, are filtered through the current server-returned note list, and clear when session/access context clears; they are not durable server favorites. New-page plus creates an ordinary page, with no implied parent. Source word count is whitespace-based and deliberately labelled as such. Fonts use Inter when locally available, then system fallbacks without remote font requests.

## Security and compatibility

No backend feature, deployment, provider call, live-system access or permission change is introduced. Markdown/domain/use-case code is unchanged. Manual tags remain manual; semantic colors and disabled external classification remain distinct from brand accents. Signal Magenta Pink v2 and Diagonal Grid geometry/assets remain canonical. Main history brings existing README/owner-password changes into dev ancestry; those are not new M1 functionality.

## Verification and capture provenance

Evidence in progress; final commands, source SHAs, contrast measurements, screenshot matrix and limitations will be recorded before independent review. Keep draft until the final head has automated pull_request Frontend quality checks and independent Code Reviewer COMMENT coverage. This does not authorize approval, merge or deployment.
