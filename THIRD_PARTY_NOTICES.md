# Rights and third-party notices

No project-wide license has been selected for Graphstead. This file does not grant
a license to first-party source or choose a license on the owner's behalf.

The active neutral and accent stylesheet adopts the owner-supplied Theorvane
Design System v1.0.0 neutral kit with the owner-supplied Signal Magenta / Pink v2
accent and status delta. The complete derived token source is at the start of `app/static/tokens.css`; Graphstead
compatibility aliases follow it. Token provenance and SHA-256 source fingerprints
are recorded in `docs/signal-magenta.md`. This does not select a project license
or grant rights beyond those provided by the owner.

The earlier Catppuccin palette is no longer used by the active token stylesheet.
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
