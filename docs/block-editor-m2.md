# M2 block editor

Issue [#32](https://github.com/Theorvane/Graphstead/issues/32), draft PR [#33](https://github.com/Theorvane/Graphstead/pull/33). Initial fetched base: `784e7fd73233219b369884f0f89cf24c40972be2` (merged M1 #23). Synchronized fetched docs #28 at `4f290b42fe580e92652df4395a48582507607efc`. M1's compatible 12-character owner policy remains unchanged; the squash merge need not retain main's commit ancestry. Synchronized merged C1 #26 from fetched `dev` at `b8e70674b64cd74b635814a6624cd1deba90c220` without conflicts. C1 remains default-off; this feature adds no C1/C2 protocol changes.

## Architecture and compatibility plan

The existing editor parses canonical Markdown into byte-ranged rows. Only the active supported slice mounts Milkdown Crepe 7.26.1 over ProseMirror; unsupported slices use a textarea. Serialization replaces only the active range. Keep this architecture, whole-session command resolution and pending insertion separator semantics.

Use the installed Crepe supported feature configuration and official documentation/source for menus, selection toolbar and CodeMirror. Gutter commands operate on canonical rows with keyboard alternatives. No raw HTML or unsupported extension may be normalized into a different Markdown feature. Callout/toggle support remains subject to exact compatibility verification; record explicit deferrals rather than expose nonfunctional commands.

## Supported interaction contract

The custom slash renderer uses the public `renderMenu` state, commands, filtering and positioning from Crepe. Static built-in SVG icons accompany groups, names and descriptions. Up/Down wraps, Home/End select boundaries, Enter runs the selected command, Escape closes while retaining literal text, and Tab leaves the menu. Composition navigation/commit keys bypass command handling. No menu command calls a provider or a network endpoint.

Floating UI's supported flip/offset/shift/size middleware uses the actual editor scroll area as its clipping boundary, keeping groups and hints clear of fixed workspace chrome. Highlighted options scroll only their own list, never the document behind the menu. This corrects the mobile clipping found during PNG inspection; viewport-width checks alone did not catch it.

Canonical row controls insert below, drag complete displayed rows, and expose Radix edit/move/delete actions. Alt+Up/Down on a focused row moves it and restores row focus; ordinary Up/Down navigates rows. Native drag grips are separate from menu triggers because pointer-down menus intercept drag gestures. Touch users use the same real actions menu. Empty insertion bytes remain pending until input; clearing the insertion removes its separator. The active multi-block session remains one command row.

Crepe's supported floating toolbar supplies bold, italic, inline code, strikethrough and links with pointer selection preservation and keyboard activation. Its link editor retains the selected range and rejects unsafe URL schemes. CodeMirror enables language selection, syntax highlighting and copying inert code, including braces/HTML/wiki-like text inside complete plain fences. Rich code editing is limited to plain language identifiers; incomplete fences and extended fence attributes remain source-only.

CodeMirror's generated styles use the existing per-page CSP nonce. Its syntax colors, comments, caret, gutters and selection reference the canonical light/dark tokens rather than a separate low-contrast code palette. Known English node-view controls are scoped locally; prose, code and source values remain language-neutral. Direct declarations pin the already resolved browser modules; no dependency version or resolved package graph changes. The boundary guard admits only those exact browser module names, continues rejecting them from domain/application code, and retains the renderer bundle/server/global checks.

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

Integrated source at `f3bb0eb3deb7111c2020825857f5049b7f006deb` passed setup, strict/Biome/boundary/Markdown/unit checks and the local image build. Fresh integrated browser/service acceptance, final captures, pull-request CI and independent review remain pending. No backend or shared acceptance-harness changes belong to the M2 diff against synchronized dev.

Historical evidence is not integrated-head proof: baseline acceptance and four before captures passed at `299549d2a31068ec8764611d9f66d5114bbe8674`; real services/API/access/setup (250 checks), editor browser (83 checks), and the four-size/theme visual matrix passed at `4fa8b6e76740331dbb54976d1f94fce147148134`. Those provisional after captures are withheld pending fresh integrated acceptance. Later table/checklist saves preserved exact surrounding source, but the code-caret case was blocked before note creation by a database advisory-lock wait in the retained fixture. The holder was idle in transaction; its complete session/query correlation was not captured before the eventual HTTP 504. The lock remains unresolved, and unchanged backend bytes do not rule out a backend defect. A bounded request timeout now records redacted read-only database wait diagnostics if this recurs.

All owned retained stacks were receipt-cleaned with zero remaining owned containers, volumes and networks; browser tabs/profiles and bridges were closed. The latest project was `graphstead-acceptance-d45631f1`. Its slot was explicitly released to the coordinator for A1. Fresh M2 runtime acceptance waits for the next coordinator grant; no existing or live system is accessed.
