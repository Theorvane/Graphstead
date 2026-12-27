# Design system view and calm workspace

Base: `dev` `b76b37fabaadc8cf9ed1a1b6682b9b797cdf4f52`. Upstream:
`Theorvane/design-system` `88ae4753f86fd79d76e7835eca4fe26ce85e358b` (v2.4.0).

Neither `dev` nor PR #48 contained a Design system view, so this one is new. Open it
from the sidebar footer or with `/?view=design`. It has a live overview (version,
preset, contrast, light/dark) and six sections: Themes, Color, Type, Layout,
Components and Patterns.

## Tokens and presets

| Role | Light | Dark |
| --- | --- | --- |
| Brand mark, focus | `#EA1C6F` | `#FF4D94` |
| Button fill, accent text | `#C8135B` | `#FF4D94` |
| Button label | `#FFFFFF` | `#141416` |

`app/static/tokens.css` starts with the exact upstream values. Graphstead's aliases
follow and derive only from them, so a preset reaches every surface. The six optional
presets are in `app/static/themes.css`.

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
| `workspace-calm.css` | Sidebar, editor, inspector and overlay refinements |
| `workspace-patterns.css` | Database and AI rules |
| `design-system.css` | Layout of the Design system view only |

These load after `workspace-shell.css`, which open PRs also edit.

## Database and AI patterns

`dev` has no database or AI feature and this change adds none. The Patterns section shows
interactive specimens with sample data; nothing is sent or stored. Their class names come
from PR #48 (`90c632c4`), so its live components pick up the same rules when both land.

PR #48 also replaces `tokens.css` with a blue palette. Whichever lands second must resolve
that file; keeping this version preserves Signal Magenta and the presets.

## Checks

```sh
node scripts/audit-contrast.mjs        # add --all for every preset
node --test tests/design-tokens.mjs
node tests/design-system-browser.mjs http://127.0.0.1:PORT NOTE_ID
```

The first two audit 44 pairs for seven presets in both modes. The third needs Playwright
from outside the repository and measures rendered text, overflow, keyboard selection,
preset persistence and that unsaved edits survive a visit to the view.
