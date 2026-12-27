# M2 block editor

Latest follow-up: [M2 integration with approved PR #39](block-editor-m2-pr39-integration.md) records fresh integrated C1 and M2 passes, preserved historical failures and pending exact-head review. PR #33 remains draft. Measurements below and the [earlier failed integration](block-editor-m2-a1-integration.md) retain their historical tested-source mapping.

Issue [#32](https://github.com/Theorvane/Graphstead/issues/32), draft PR [#33](https://github.com/Theorvane/Graphstead/pull/33). Initial fetched base: `784e7fd73233219b369884f0f89cf24c40972be2` (merged M1 #23). Synchronized fetched docs #28 at `4f290b42fe580e92652df4395a48582507607efc`. M1's compatible 12-character owner policy remains unchanged; the squash merge need not retain main's commit ancestry. Synchronized merged C1 #26 from fetched `dev` at `b8e70674b64cd74b635814a6624cd1deba90c220` without conflicts. C1 remains default-off; this feature adds no C1/C2 protocol changes.

## Architecture and compatibility

The editor parses canonical Markdown into byte-ranged rows. Only the active supported slice mounts Milkdown Crepe 7.26.1 over ProseMirror; unsupported slices use a textarea. Serialization replaces only the active range. Whole-session command resolution and pending insertion separator semantics remain canonical.

Menus, selection formatting and CodeMirror use Crepe's supported feature configuration and lifecycle. Gutter commands operate on canonical rows with keyboard alternatives. Unsupported extensions use source fallback; rich callouts/toggles are explicitly deferred below.

## Supported interaction contract

The custom slash renderer uses the public `renderMenu` state, commands, filtering and positioning from Crepe. Static built-in SVG icons accompany groups, names and descriptions. Up/Down wraps, Home/End select boundaries, Enter runs the selected command, Escape closes while retaining literal text, and Tab leaves the menu. Composition navigation/commit keys bypass command handling. No menu command calls a provider or a network endpoint.

Floating UI's supported flip/offset/shift/size middleware uses the actual editor scroll area as its clipping boundary, keeping groups and hints clear of fixed workspace chrome. Highlighted options scroll only their own list, never the document behind the menu. This corrects the mobile clipping found during PNG inspection; viewport-width checks alone did not catch it.

Canonical row controls insert below, drag complete displayed rows, and expose Radix edit/move/delete actions. Alt+Up/Down on a focused row moves it and restores row focus; ordinary Up/Down navigates rows. Native drag grips are separate from menu triggers because pointer-down menus intercept drag gestures. Touch users use the same real actions menu. Empty insertion bytes remain pending until input; clearing the insertion removes its separator. The active multi-block session remains one command row.

Crepe's supported floating toolbar supplies bold, italic, inline code, strikethrough and links with pointer selection preservation and keyboard activation. Its link editor retains the selected range and rejects unsafe URL schemes. CodeMirror enables language selection, syntax highlighting and copying inert code, including braces/HTML/wiki-like text inside complete plain fences. Rich code editing is limited to plain language identifiers; incomplete fences and extended fence attributes remain source-only.

CodeMirror's generated styles use the existing per-page CSP nonce. Its syntax colors, comments, caret, gutters and selection reference the canonical light/dark tokens rather than a separate low-contrast code palette. Known English node-view controls are scoped locally; prose, code and source values remain language-neutral. Direct declarations pin the already resolved browser modules; no dependency version or resolved package graph changes. The boundary guard admits only those exact browser module names, continues rejecting them from domain/application code, and retains the renderer bundle/server/global checks.

Activating a code preview sets the clicked offset in ProseMirror's canonical text selection before focus initializes the lazy CodeMirror node view. This avoids a later node-view selection update overwriting a directly applied CodeMirror caret. The isolated regression clicks the rendered code and compares the entire resulting source, including untouched BOM/frontmatter/CRLF/wiki neighbors; real save/reload remains a separate acceptance gate.

Keyboard code activation uses the supported canonical selection/focus path. A source comparison at 42ba491 and 7163fa2 produced identical visible geometry and exact editing results, so the additional scroll request was removed. Tests await the existing navigation frame, measure the code scroller and tools inside the actual scroll area, verify intentional horizontal clipping without document overflow, and reach the final columns through real keyboard input. Intrinsic unwrapped code content is allowed to exceed its clipped viewport; forcing it to fit would test the wrong element.

| Markdown feature | M2 behavior |
| --- | --- |
| Paragraph, H1–H6, bullet/number/task lists | Existing supported Crepe commands with richer slash presentation; checklist editing stays Markdown-backed |
| Quote, divider, GFM table | Supported Crepe slash insertion and editing; tables keep real row/column/alignment tools |
| Complete fenced code with ordinary language identifier | CodeMirror editing, language picker, highlight and copy; inert code never becomes HTML or JSX |
| Callout alert markers, colon directives, HTML details/toggles | **Deferred rich editing.** Source-only byte-preserving fallback; no callout/toggle slash command is exposed |
| Frontmatter, wiki links, MDX/import/export, images, reference definitions and other detected unsupported syntax | Existing source-only fallback; no new parsing schema or renderer capability claimed |

Callouts/toggles need a separately agreed canonical Markdown representation and preview contract. This M2 does not add HTML, a custom directive plugin, persisted fold state, or a pretend block that silently degrades on save. M3 administration/search and C2 synchronization binding remain separate work. No editor networking is added; C2 can bind existing canonical `raw`/`setRaw` and flush behavior later.

Rich table/checklist controls and code tools appear in the active supported slice. The canonical server preview is unchanged: it may show GFM table pipes and task markers as plain Markdown when that slice is inactive or in Preview mode. This PR makes no new server-rendering claim. No OS IME, touch drag, screen-reader audio or cross-browser certification is claimed; composition events and keyCode 229 are simulated, and touch has real menu move alternatives.

## Official implementation references

Reviewed current official [Crepe guide](https://milkdown.dev/docs/guide/using-crepe), [Crepe API](https://milkdown.dev/docs/api/crepe), [slash provider guide](https://milkdown.dev/docs/plugin/example-slash-plugin), [block provider guide](https://milkdown.dev/docs/plugin/example-block-plugin), [Floating UI sizing](https://floating-ui.com/docs/size) and [shifting](https://floating-ui.com/docs/shift), plus installed MIT-licensed source/types on 2026-12-27. Crepe 7.26.1 documents `preserveSource`, `tabIndent`, supported feature configurations and the host slash renderer. Row dragging stays outside ProseMirror so a command cannot silently split the existing canonical session row.

## Verification

Tested application: `ed00119136f9655cbb80776fd5205547dc261c87`, including the navigation-frame product fix. Real matrix controller: `9e9fbbdead90ed7c0c8c1b55538d786495df38eb`; its changes are test-only and its application tree was verified byte-identical. The final evidence-only PR head and actual current-head CI links are recorded in [PR #33](https://github.com/Theorvane/Graphstead/pull/33). [Machine-readable evidence](assets/block-editor-m2/verification.json) and [all before/after captures](assets/block-editor-m2/capture-notes.md) record the provenance.

| Check | Actual result |
| --- | --- |
| Setup and build | Setup at `f3bb0eb3deb7111c2020825857f5049b7f006deb`; dependency files remain identical. Exact tested application passes `make check` and `make build` |
| Strict, pinned Biome, boundaries, Markdown, units | 19 client/navigation/boundary tests, 10 session tests, 7 lossless Markdown fixtures, all 34 Python tests without skips; 20 renderer source files, zero Node/server imports |
| Isolated interactive editor | 177 assertions at the tested application, including IME simulation, selection/link safety, source fallback, whole-row/session/seam and exact code-caret cases |
| Isolated native frame interaction | 8 pointer/keyboard cases at desktop/mobile light/dark: immediate viewport/caret/source, normal navigation, stale note/epoch/DOM, horizontal first/last columns, and unguarded negative controls |
| Fresh real services | Services/MCP 51, API 29, workspace access 76, owner setup 94: total 250, application revision verified |
| Real editor/reconciliation | 83 assertions including branded navigation, invited-member restrictions, source preservation, native input rules, mobile and dirty-save/session behavior |
| Real matrix and persistence | 144 assertions including exact table/checklist/code save/reload, long-code keyboard scrolling, painted-caret visibility, and BOM/frontmatter/CRLF/wiki neighbors |
| M1 language | 210 assertions, same authenticated browser session, desktop/mobile light/dark |
| Visual and contrast | All 16 after PNGs plus 4 baseline PNGs opened/inspected; 78 computed samples pass, text minimum 6.01:1 and control/focus minimum 4.21:1; console empty |
| CI and review | Tested application has green automated pull-request [Frontend quality](https://github.com/Theorvane/Graphstead/actions/runs/52090102981) and [Source protocol/native decoder](https://github.com/Theorvane/Graphstead/actions/runs/52090103010). Final-head CI is linked in PR #33; independent exact-final-head Code Reviewer COMMENT remains pending |

Final project `graphstead-acceptance-6384727b` was receipt-cleaned: zero owned containers, volumes and networks, receipt root removed, owned browser profiles and bridge/probe processes zero. The slot was explicitly released before documentation/CI work. No live library or production system was accessed. There are no backend, auth, schema, shared acceptance-harness or save-protocol changes against synchronized dev; the authorized workspace delta is limited to the presentation frame guard.

The historical retained fixture `graphstead-acceptance-d45631f1` encountered an advisory-lock wait and HTTP 504 before code-caret note creation. Its holder was idle in transaction; full query/application/session correlation was not captured before it ended. The cause remains unresolved. The final fresh fixture did not reproduce it and ended with zero advisory waiters and idle transactions; nonrecurrence does not explain the old failure. No forced unlock/global reset was used. The controller now captures bounded, redacted read-only wait diagnostics before timing out.

### Code viewport diagnostic correction

The `7163fa2` fixture passed services but stopped on an invalid width assertion against intrinsic `.cm-content`. A same-Orca-browser comparison of `42ba491` and `7163fa2` produced identical geometry and exact edit results, so the extra PM scroll request was removed. Long unwrapped content may exceed its clipped `overflow:auto` viewport; the corrected checks require that viewport and tools inside both the scroll area and actual browser viewport, with no document overflow and reachable last columns. Original ancestor/visual-viewport and ready/50ms/250ms measurements informed this correction; those delays are diagnostic samples, not readiness waits.

Two controller failures were also corrected without application/API changes: note creation returns only an ID, so readiness compares the submitted synthetic title; CodeMirror paints its drawn cursor asynchronously, so the test records the pre-paint/native-selection rectangles and waits on the actual painted-cursor bounds. The final long-line save/reload then compares the entire source. Earlier point-API fallback tests now restore browser APIs before later caret cases. Prior failed/provisional captures are withheld.

### Deferred navigation-frame product race

The late-frame control also establishes a separate permitted product interleaving: a user can focus/edit a block before an already queued navigation reset executes. The unconditional reset can then hide the focused editor. Waiting in the harness alone does not address that race.

The authorized narrow `workspace.tsx` integration calls `resetNoteScroll` from the existing frame. Its 19-line helper checks captured/current note identity and epoch, verifies rendered block identity, and yields to current-note block focus, including keyboard row focus before Enter. Normal resets still occur without intervention; source-mode and anchor paths retain their existing behavior. No competing scroll call, animation, networking or save behavior is added. The 8-case actual-Blocks/shared-guard regression uses real pointer AND keyboard editing before controlled native-frame release, then immediately checks viewport/caret/exact Markdown. Normal navigation and stale note/epoch/DOM controls pass; the old unguarded reset still hides mobile code in the negative control. Fresh real acceptance covers the integrated guard; independent exact-final-head review remains the readiness gate.
