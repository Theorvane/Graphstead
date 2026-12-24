# Rights and third-party notices

No project-wide license has been selected for Graphstead. This file does not grant
a license to first-party source or choose a license on the owner's behalf.

The neutral token stylesheet uses the MIT-licensed Catppuccin Latte (light) and
Mocha (dark) palettes at revision `07d02aa110ef9eb7e7427afca5c73ba9cf7f8ebd`.
Palette source: https://github.com/catppuccin/palette/blob/07d02aa110ef9eb7e7427afca5c73ba9cf7f8ebd/palette.json.
The actual upstream MIT notice remains verbatim in `third-party/catppuccin-LICENSE`.

All formerly theme-attributed neutral tokens are accounted for below. Palette
entries refer to the exact revision above, not to a desktop application preset.
Standard white and black are independently selected CSS basic colors, with no
claim to a proprietary theme's implementation. No formerly attributed custom
neutral RGB value is retained merely by deleting its attribution.

| Token | Light source | Dark source |
| --- | --- | --- |
| `--ground` | `#eff1f5` — Latte base | `#1e1e2e` — Mocha base |
| `--surface` | `#e6e9ef` — Latte mantle | `#181825` — Mocha mantle |
| `--raised` | `#ffffff` — CSS white (RGB 255,255,255), independently selected | `#313244` — Mocha surface0 |
| `--hover` | `#dce0e8` — Latte crust | `#45475a` — Mocha surface1 |
| `--active` | `#ccd0da` — Latte surface0 | `#585b70` — Mocha surface2 |
| `--ink` | `#4c4f69` — Latte text | `#cdd6f4` — Mocha text |
| `--ink-2` | `#5c5f77` — Latte subtext1 | `#bac2de` — Mocha subtext1 |
| `--line` | `#ccd0da` — Latte surface0 | `#585b70` — Mocha surface2 |
| `--line-control` | `#7c7f93` — Latte overlay2 | `#9399b2` — Mocha overlay2 |
| `--ink-off` | `#7c7f93` — Latte overlay2 | `#9399b2` — Mocha overlay2 |
| `--shadow` colors | Latte text `#4c4f69` + alpha `1a` and `29` | CSS black `#000000` + alpha `88` and `aa` (`#0008`, `#000a`) |
| `--scrim` color | Latte text `#4c4f69` + alpha `73` | CSS black `#000000` + alpha `99` (`#0009`) |

Shadow offsets/blur and all alpha values are project-defined and unchanged. The
light shadow RGB is the exact Latte text entry; alpha suffixes are derived opacity,
not additional upstream palette colors. Dark shadow/scrim RGB is independently
selected standard black. Light `--on-out: #ffffff` is also standard white, retained
as an existing project-defined semantic accent token. Semantic accents/highlights,
icons, typography, spacing, radii, layout and motion are unchanged.

`app/static/design-icons.js` identifies itself as an original icon set; no external
icon library or logo artwork is vendored. This is source evidence, not an
independent legal determination of authorship. No screenshots, font files, models,
node_modules, built bundles or container images are distributed in this source tree.

The npm and Python lockfiles reference third-party packages downloaded at build
or runtime; their licenses and notices remain governed by their upstream releases.
Do not strip dependency notices from built distributions. Container images and
embedding models are external dependencies with their own terms. A source review
does not clear a bundled binary/model/container distribution. Review dependency
licenses for the exact intended distribution and obtain owner rights confirmation.
