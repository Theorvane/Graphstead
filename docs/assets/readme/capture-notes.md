# README screenshot provenance

Captured on 2026-12-27 in Orca's browser from the implemented Graphstead web app.
Application and static UI files match public main
`38c25aab9a7e751841743ea98b9dce84aadac2e7`; this showcase branch changes only
documentation and PNG assets.

A unique disposable local stack started with **zero notes**. No acceptance-test
corpus or existing library was used. Nine English demonstration notes were seeded:

- Product: Workspace overview
- Product: Delivery roadmap
- Product: Private planning
- Architecture: System design
- Architecture: Canonical Markdown
- Architecture: Access boundaries
- Guides: Writing linked notes
- Guides: Search and citations
- Team: Handbook

The notes contain fictional architecture/product guidance, headings and wiki links
that produce real sections, backlinks and search results. The only example email
is `alice@example.com`, an invited demonstration editor. The planning note is
owner-only; the member capture shows the permitted eight-note library.

| Asset | Actual UI state | Size |
| --- | --- | --- |
| workspace-editor.png | Owner, dark theme, active block editor | 1440 × 900 |
| connected-preview.png | Owner, light theme, preview and backlinks | 1440 × 900 |
| search-citations.png | Owner, hybrid search and section citation | 1440 × 900 |
| member-workspace.png | Invited editor, light-theme handbook preview | 1440 × 900 |
| mobile-reading.png | Same member and handbook, narrow viewport | 390 × 844 |

Every image was visually inspected for layout, icons, errors and private details.
PNG compression is lossless; no product pixels, labels or controls were painted,
replaced or fabricated. Browser chrome, local addresses, credentials, token files,
real identities and private notes are not included. Some interface labels remain
Korean, as implemented.

The web UI currently has no member/group/permission management screens or
workspace switcher. Those functions are API-only. These images demonstrate the
existing editor, retrieval and scoped reading experience, not additional UI.

The local stack, example credentials and isolated browser profile are disposable
and are cleaned after capture. See [development](../../development.md) for the
isolated acceptance and cleanup workflow.
