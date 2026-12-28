# Signal Magenta / Pink v2

> Superseded for current values by [design-system.md](design-system.md), which records the
> v2.4.0 tokens, presets and contrast audit. The text below is the original v2 record.

Issue #18 / draft PR #19. Owner item1806 supersedes item1797's orange accents
and color-immutable icon requirement. The fetched base remains `dev`
`758c41445a69c5e17016c3b1b6389f90106e4632`. Authentication, owner setup,
password policy, access, editing, Markdown preservation and layout are unchanged.

## Token provenance and mapping

The supplied Theorvane v1 neutral family kit remains canonical for neutrals.
The owner's item1806 message provides the v2 accent/status delta; the supplied
v1 files remain read-only and are not represented as a supplied v2 file.
No Juice or intermediate theme is used. The v2 prefix in `app/static/tokens.css`
has SHA-256 `d0cf137e0362920fceb8433e53d89dadeebf74c4dfa3ee61a4a5510555e16418`.
The source audit pins this fingerprint.

Original supplied kit SHA-256 fingerprints:

| File | SHA-256 |
| --- | --- |
| `tokens.css` | `5ecdb4554cc0f62a914cf9985d26de795be9f80293adce72b7a5aa99d62a0250` |
| `tokens.json` | `dceabcc8498fbb4be7691ee4b959d649febea0d7451d43eb26d160f409a1569d` |
| `tailwind.css` | `f37c7c07a1b7c0a8679453258ba5c3e492a0ebffdbcdbccfcbaedf2ad9a72002` |

| Alias | Direct canonical token | Purpose |
| --- | --- | --- |
| `--ground`, `--surface`, `--raised` | `--tv-bg`, `--tv-surface`, `--tv-surface-elevated` | Neutral surfaces |
| `--hover`, `--active` | `--tv-surface-elevated`, `--tv-accent-soft` | Hover and selection |
| `--ink`, `--ink-2`, `--ink-off` | `--tv-fg`, `--tv-fg-muted`, `--tv-fg-muted` | Text and disabled actions |
| `--line` | `--tv-border` | Decorative separators only |
| `--line-control` | `--tv-fg-muted` | Accessible control boundaries |
| `--out`, `--out-hover`, `--on-out` | `--tv-accent`, `--tv-accent-hover`, `--tv-accent-fg` | CTA and links |
| `--out-soft` | `--tv-accent-soft` | Current note, selected menu, backlink highlight |
| Manual tag ink | `--tv-accent-soft-fg` | Badges/pills; semantic variants remain distinct |
| `--brand`, `--focus` | `--tv-accent-mark`, `--tv-ring` | Logo fill and focus |
| `--in`, `--warn`, `--danger` | `--tv-success`, `--tv-warning`, `--tv-danger` | Semantic green/amber/red |
| Status backgrounds | `--tv-success-soft`, `--tv-warning-soft`, `--tv-danger-soft` | Semantic tints |

| Role | Light | Dark |
| --- | --- | --- |
| Logo/focus | `#EA1C6F` | `#FF4D94` |
| CTA/link | `#C8135B` | `#FF4D94` |
| CTA/link hover | `#B00F50` | `#FF6EA8` |
| CTA ink | `#FFFFFF` | `#141416`, never white |
| Badge ink/background | `#B00F50` / `#FFF0F6` | `#FF8AB8` / `#2A121D` |

Light status pairs: success `#157038` / `#EEFBF3`; warning `#9A4A06` /
`#FEF6E7`; danger `#B91C1C` / `#FEF2F2`; info `#1D4ED8` / `#EFF6FF`.
Dark status foregrounds retain the supplied family kit. Warning and keyword
semantics are preserved. Light logo color is for non-text focus/brand marks;
normal links use the darker `#C8135B`. The complete Crepe frame and floating
slash-menu palette uses these aliases. CTA focus has a surface gap and ink
outline; toast focus uses the inverse surface. Decorative borders are not
treated as control boundaries.

## Vector and raster proof

The source audit compares each SVG byte-for-byte with the exact fetched base,
permitting only `#FF6A4D` → `#FF4D94` and `#F24E32` → `#EA1C6F`.
Paths, strokes, circles, tiles, viewBox, dimensions, neutral gradient stops,
opacity and accessible names remain exact. These four SVGs have no additional
orange gradient stops; tile gradients remain neutral.

The 16/32px PNGs use dedicated `favicon.svg` geometry. The 180/192/512px PNGs
use `brand-icon.svg`. Install `@resvg/resvg-js@2.6.2` in isolated tools, then:

```sh
node scripts/render-brand-icons.mjs /absolute/tools/node_modules/@resvg/resvg-js
node scripts/render-brand-icons.mjs /absolute/tools/node_modules/@resvg/resvg-js --check
node tests/theme-browser.mjs --source-only
```

The renderer stays outside frontend dependencies. The source audit emits asset
hashes and PNG dimension checks; renderer `--check` compares each raster with a
fresh deterministic render. Index links advertise all five sizes.

## Verification and limits

`node tests/theme-browser.mjs PAGE_ID` records browser-computed text 4.5:1 and
control/focus 3:1 matrices, exact CTA ink/fill, note/menu/tag styles and overflow
at 1440/390 in both themes. V2 presentation-fixture checks passed all four:
minimum text 5.11:1 and control/focus 3.89:1. This is presentation evidence,
not authentication or real persistence coverage. Actual bundled React and
Milkdown UI was exercised against an explicitly synthetic API fixture.
Task-local screenshots and logs remain outside Git.

The first real-service run returned HTTP 500 on a synthetic note update. After
supported runtime restoration, the same note GET and PUT both returned 200;
app/TLS logs do not establish the original 500 cause. Infrastructure separately
diagnosed host APFS ENOSPC and automatic stop reason 9 for the runtime outages.
A second acceptance attempt was interrupted by the runtime outage. Neither run
counts as passing acceptance. Failure logs were preserved before both exact
receipt-owned stacks were cleaned; no unrelated resource was removed.

Final-head real API/MCP/access/setup and real browser behavior acceptance remain
separately required after the shared local stack slot is available. Exact tested
heads, automated `pull_request` Frontend quality results and final cleanup state
belong in PR evidence. Keep draft pending all checks and independent exact-head
Code Reviewer COMMENT review. No self-approval, merge, deployment, provider calls
or live installation access is authorized.
