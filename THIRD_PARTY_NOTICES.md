# Rights and third-party notices

Graphstead is licensed under the Apache License, Version 2.0 (see `LICENSE` and
`NOTICE`). This file does not grant a license to first-party source or choose a
license on the owner's behalf.

The active stylesheet imports the exact color tokens and styles of the MIT-licensed
Theorvane Design System v2.4.0 (`Theorvane/design-system@88ae4753`) vendored under
`app/static/vendor/theorvane/`; its upstream MIT license is retained verbatim in
`app/static/vendor/theorvane/LICENSE`. Graphstead compatibility aliases follow the
upstream import in `app/static/tokens.css`. Provenance is recorded in
`docs/design-system.md` and, for the earlier kit, `docs/signal-magenta.md`. This does
not select a project license or grant rights beyond those provided by the owner.

`app/static/themes.css` contains the six optional presets from the same release. They are
independent accessible adaptations, not official ports, affiliations or endorsements,
and no upstream theme implementation is bundled:

| Preset | Palette reference | Upstream license |
| --- | --- | --- |
| Catppuccin | [Latte / Mocha](https://github.com/catppuccin/palette) | MIT |
| Tokyo Night | [Day / Night](https://github.com/folke/tokyonight.nvim) | Apache-2.0 |
| Nord | [Snow Storm / Polar Night](https://www.nordtheme.com/docs/colors-and-palettes/) | MIT |
| GitHub | [Primer Light / Dark](https://github.com/primer/primitives) | MIT |
| Gruvbox | [Light / Dark](https://github.com/morhetz/gruvbox) | MIT/X11 |
| Solarized | [Light / Dark](https://github.com/altercation/solarized) | MIT |

The earlier, unadapted Catppuccin palette is no longer used by the active token stylesheet.
Its upstream MIT notice remains verbatim in `third-party/catppuccin-LICENSE` as
historical attribution. Semantic status soft surfaces and keyword highlights,
layout, typography, geometry and motion remain Graphstead-defined. Standard black
shadow RGB and the selected brand-ink shadow RGB use project-defined opacity.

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
