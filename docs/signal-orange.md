# Signal Orange adoption

Issue: #18. Implementation base: `758c41445a69c5e17016c3b1b6389f90106e4632`
(fetched `origin/dev`). `origin/main` at
`77313e34b488ba99b33c9fbe1d5eccd1e13095da` adds README and README assets only.
This implementation targets `dev` and preserves the Diagonal Grid assets.

The supplied Theorvane v1.0.0 design kit is the canonical token source.
Adopt `--tv-*` directly, retaining existing application token names as aliases.
Decorative borders must remain separate from accessible control boundaries.
Authentication, setup, access, editing and semantic status behavior are outside
the change. Use only synthetic local acceptance fixtures; no live installation
or external classification provider is part of verification.

Validation evidence and exact tested heads will be recorded before handoff to
the independent Code Reviewer. The PR remains draft pending that review.

## Source and mapping

The canonical CSS is preserved byte-for-byte as the prefix of
`app/static/tokens.css`. SHA-256 fingerprints of the read-only supplied kit:

| File | SHA-256 |
| --- | --- |
| `tokens.css` | `5ecdb4554cc0f62a914cf9985d26de795be9f80293adce72b7a5aa99d62a0250` |
| `tokens.json` | `dceabcc8498fbb4be7691ee4b959d649febea0d7451d43eb26d160f409a1569d` |
| `tailwind.css` | `f37c7c07a1b7c0a8679453258ba5c3e492a0ebffdbcdbccfcbaedf2ad9a72002` |

No Tailwind dependency or intermediate theme is introduced. Existing geometry,
Korean font fallbacks and motion remain unchanged. Historical palette attribution
is updated without deleting its license notice.

| Application alias | Canonical source | Use |
| --- | --- | --- |
| `--ground` / `--surface` / `--raised` | `--tv-bg` / `--tv-surface` / `--tv-surface-elevated` | Canvas and surfaces |
| `--hover` / `--active` | `--tv-surface-elevated` / `--tv-accent-soft` | Neutral hover and selection |
| `--ink` / `--ink-2` / `--ink-off` | `--tv-fg` / `--tv-fg-muted` / `--tv-fg-muted` | Text and disabled actions |
| `--line` | `--tv-border` | Decorative separators only |
| `--line-control` | `--tv-fg-muted` | Inputs, graph nodes, switches and outlined buttons |
| `--out` / `--out-hover` / `--on-out` | `--tv-accent` / `--tv-accent-hover` / `--tv-accent-fg` | CTA and links |
| `--out-soft` | `--tv-accent-soft` | Active note, menu selection and backlink hover |
| Tag foreground | `--tv-accent-soft-fg` | Manual tags and pills; semantic variants remain distinct |
| `--brand` / `--focus` | `--tv-accent-mark` / `--tv-ring` | Exact logo-family accent and focus |
| `--in` / `--warn` / `--danger` | `--tv-success` / `--tv-warning` / `--tv-danger` | Green, amber and red statuses |

Light CTA/link is `#C6381F`, hover `#B2301A`, with white CTA ink. Dark CTA
is `#FF6A4D`, hover `#FF8066`, with `#141416` ink. Brand mark/ring remains
`#F24E32` in light and `#FF6A4D` in dark. Diagonal Grid image bytes are unchanged.
All Crepe frame colors, including floating slash menus, are mapped to these
aliases; its default light palette must not leak into dark editor surfaces.

Canonical success green on the previous light green tint measured only 4.28:1;
the light success background now uses the canonical canvas. Dark status tints
and amber keyword highlights remain separate. Primary buttons use a 2px surface
gap and an ink-colored outer focus outline. Toast actions use inverse focus so
the ring remains visible on the inverse toast surface.

## Verification

Run `node tests/theme-browser.mjs --source-only` to verify the canonical CSS
prefix and every SVG/PNG asset against the exact fetched base. It emits SHA-256
asset evidence without reading private fixture credentials.

After navigating a task-owned Orca browser page to the synthetic local app, run
`node tests/theme-browser.mjs PAGE_ID`. It measures browser-computed colors for
normal/muted/link text, control borders and focus across all neutral/selected
surfaces, CTA/hover, tags and semantic statuses. It also records computed active
note, disabled button and Crepe slash menu styles at 1440px and 390px in both
themes. The report must pass text 4.5:1 and control/focus 3:1 thresholds, exact
CTA colors and horizontal-overflow checks. This probe is presentation evidence;
actual editor, login and setup interactions require separate browser checks.

Local checks: `make setup`, strict TypeScript, renderer boundaries, lossless
Markdown/block-session/client/navigation tests, Python tests, scoped non-mutating
Biome format/lint/CI and frontend build passed. The initial `make build` production
Docker image passed. Exact tested SHAs and automated PR run links belong in PR #19.

The first real-service run used the unique project
`graphstead-acceptance-f65f7da8`, loopback TLS port 18479, with `--workspace-access
--owner-setup --keep`. It failed in the existing stage integration synthetic note
update with HTTP 500. The local Docker socket then disappeared, blocking diagnosis,
remaining access/setup suites and cleanup; this is failed acceptance, not passing
real persistence coverage. The protected receipt path is retained in the task's
local evidence, never committed. The task's loopback browser proxy verifies the
fixture CA and keeps synthetic session cookies in memory; it does not change the
application's secure-cookie or CSRF behavior. Browser execution also encountered
an Orca `runtime_timeout`, so computed-color/interaction evidence remains pending
until the runtime recovers. No live installation was accessed.

Keep the PR draft until full required acceptance, automated final-head checks and
independent exact-head COMMENT review are complete. No formal self-review,
approval, merge, main promotion or deployment is authorized.
