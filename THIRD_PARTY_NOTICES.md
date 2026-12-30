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

## Bundled cover gallery (`app/cover_gallery/`)

`app/cover_gallery/manifest.json` packages nine original cover images created
specifically for Graphstead on 2026-12-30. They are Graphstead Original works,
not scraped, downloaded, or copied from any third-party photo library. Each
entry was re-encoded from its original synthetic source without upscaling and
without EXIF/GPS/ICC metadata; banner and card WebP digests are recorded in the
manifest and checked offline by `scripts/verify_cover_gallery.py`.

| Entry ID | Category | Original title | Provenance |
| --- | --- | --- | --- |
| `nature-nordic-pine` | Nature | Nordic Pine Mountains / 북유럽 소나무 산맥 | Graphstead Original |
| `nature-calm-ocean-dusk` | Nature | Calm Ocean Dusk / 고요한 바다 노을 | Graphstead Original |
| `architecture-sunlit-concrete-gallery` | Architecture | Sunlit Concrete Gallery / 햇살 드는 콘크리트 갤러리 | Graphstead Original |
| `architecture-japanese-cedar-pavilion` | Architecture | Japanese Cedar Pavilion / 일본 삼나무 파빌리온 | Graphstead Original |
| `minimal-ivory-desert-dunes` | Minimal | Serene Ivory Dunes / 고요한 아이보리 사구 | Graphstead Original |
| `minimal-eucalyptus-wall-shadows` | Minimal | Eucalyptus Wall Shadows / 유칼립투스 벽 그림자 | Graphstead Original |
| `abstract-pastel-silk-waves` | Abstract | Pastel Silk Waves / 파스텔 실크 물결 | Graphstead Original |
| `abstract-frosted-glass-curves` | Abstract | Frosted Glass Curves / 프로스티드 글래스 곡선 | Graphstead Original |
| `space-indigo-violet-nebula` | Space | Indigo Violet Nebula / 인디고 바이올렛 성운 | Graphstead Original |

The local catalog does not include any third-party photographs at this time.
Future CC0, public-domain or CC BY 4.0 entries must record their reviewed
source revision, author, license evidence and exact approved links here before
they are added to the manifest. Optional online providers (Pexels, Unsplash and
reviewer-allowlisted Wikimedia Commons) are queried only on explicit user
search and are not bundled in this source tree. Unsplash remains disabled
unless both credentials and a self-hosting/hotlinking agreement are configured;
no Unsplash image is stored or served without that approval.
