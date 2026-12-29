# Design system view and calm workspace

Reconciled onto `dev` `4580a921ab607c86556d8874aa2b0afd3eb51c5e`. Upstream:
`Theorvane/design-system` `88ae4753f86fd79d76e7835eca4fe26ce85e358b` (v2.4.0).

Neither `dev` nor PR #48 contained a Design system view, so this one is new. Open it
from Settings → Preferences → Appearance → Design system, or with `/?view=design`. It has a live overview (version,
preset, contrast, light/dark) and six sections: Themes, Color, Type, Layout,
Components and Patterns.

## Tokens and presets

| Role | Light | Dark |
| --- | --- | --- |
| Brand mark, focus | `#EA1C6F` | `#FF4D94` |
| Button fill, accent text | `#C8135B` | `#FF4D94` |
| Button label | `#FFFFFF` | `#141416` |

Canonical Theorvane v2.4.0 tokens, component craft styles and the MIT license are
vendored under `app/static/vendor/theorvane/` (merged via PR #48). `app/static/tokens.css`
imports `./vendor/theorvane/src/styles.css` as the single upstream source without
duplicating `--tv-*` color blocks, then defines Graphstead compatibility aliases derived
exclusively from `--tv-*` tokens so every preset reaches every surface. The six optional
presets from the same v2.4.0 release live in `app/static/themes.css`.

Upstream stores the preset in `data-theme`. Graphstead already uses `data-theme` for
light/dark, so presets use `data-theme-preset`; without it the Theorvane default applies.
The choice is kept in this browser as `wiki-theme-preset`. Values are vendored rather than
installed, which avoids a registry credential in builds and CI.

Upstream's dark status tints equal the surface color. Graphstead's notices need a visible
fill, so `--in-soft`, `--warn-soft`, `--danger-soft` and `--info-soft` mix 10% of the
status color into the surface.

## Stylesheets

| File | Scope |
| --- | --- |
| `themes.css` | Six optional Theorvane v2.4.0 palette presets (`data-theme-preset`) |
| `workspace-calm.css` | Sidebar, editor, inspector and overlay refinements |
| `workspace-patterns.css` | AA-compliant database option pills and scoped Patterns specimens |
| `design-system.css` | Layout of the Design system view only |

`themes.css` loads right after `tokens.css`; the workspace refinement and Design system
stylesheets load after `workspace-shell.css`, which open PRs also edit.

## Database and AI patterns

The Patterns section shows interactive specimens with sample data; nothing is sent or
stored. Shared AA-compliant option pill rules (`.db-pill`, `.db-pill-select`, `.color-*`)
apply globally to both the live multi-view databases merged in PR #48 and the Patterns
specimens. Specimen-only layout overrides are scoped under `.ds` so live DatabaseView
and Codex AI chat surfaces retain their `workspace-shell.css` layouts unchanged.

## Checks

```sh
node scripts/audit-contrast.mjs        # add --all for every preset
node --test tests/design-tokens.mjs
node tests/theme-browser.mjs --source-only
node tests/design-system-browser.mjs http://127.0.0.1:PORT NOTE_ID
```

The first two audit 44 pairs for seven presets in both modes. `tests/theme-browser.mjs --source-only`
verifies the vendored upstream token hash and brand icon assets. `tests/design-system-browser.mjs`
uses Playwright from outside the repository against a loopback synthetic fixture to measure
rendered text, overflow, keyboard selection, preset persistence and unsaved-edit preservation.
