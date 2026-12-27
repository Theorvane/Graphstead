# M1 screenshot provenance

Captured on 2026-12-27 through Orca browser from the actual implemented app on a unique disposable local PostgreSQL/pgvector, Neo4j, S3-compatible storage, app/worker and TLS stack. A fixture-only loopback bridge validates the dedicated test CA; no global trust or certificate-verification bypass is used.

Before application source: `d1cf766bf83913dabac2ba39fff40ff90fc3ecba` (dev `84562d77ee89d5955bd43a3314e2f652e918600b` plus reconciled main `1f5315157074bee2835aa8a3b8cce6bf06b8c053`). After application source: `b470bc538f3f24d807671dcde8cd853b071ca60d`. Subsequent evidence commits change only documentation and capture assets. The PR head and actual tested SHAs are recorded in the PR evidence comment.

Seven fictional English pages were created through authenticated APIs after removing only the acceptance stacks own synthetic corpus:

- Product: Workspace overview
- Product: Delivery roadmap
- Architecture: Canonical Markdown
- Architecture: Access boundaries
- Guides: Writing linked notes
- Guides: Search and citations
- Team: Working agreements

The overview contains product/writing guidance, headings, lists, a quote and real wiki links to the other fictional pages. After fixtures additionally use existing authenticated parent IDs: Delivery roadmap is a child of Workspace overview, Access boundaries is a child of Canonical Markdown, and Search and citations is a child of Writing linked notes. The before UI did not render parent IDs. After captures also show two existing manual tags (`workspace`, `guide`) written through the authenticated annotations API, and the overview pinned through the real page menu. Source word count is explicitly labelled and revisions reflect real saves during verification. Some inherited editor/settings labels remain Korean; all demonstrated note content is English and synthetic.

| Files | Viewport | Actual state |
| --- | --- | --- |
| before-desktop-light.png / before-desktop-dark.png | 1440 × 900 | Baseline preview, notebook navigation and existing open inspector |
| before-mobile-light.png / before-mobile-dark.png | 390 × 844 | Baseline preview and mobile chrome |
| after-desktop-light.png / after-desktop-dark.png | 1440 × 900 | M1 preview, pinned page, manual tags, calm header and centered canvas |
| after-mobile-light.png / after-mobile-dark.png | 390 × 844 | M1 responsive page title, metadata and preview |
| after-mobile-drawer-light.png / after-mobile-drawer-dark.png | 390 × 844 | Real Radix navigation drawer, actual parent/child pages, notebook groups, pin and account strip |

Each image is inspected for layout, text/icons, private details and visible errors. PNGs contain only product viewport pixels: no browser chrome, local address, password, cookie, token, real note, real person or private output. No product pixels or controls are painted, substituted or fabricated. Existing light/dark theme state and trusted browser interactions select the states. The public assets are original Graphstead captures; Notion help/product examples were inspected as references and are not redistributed.

Only the exact owned acceptance receipt is used for stack cleanup; no shared stack, runtime reset or broad prune is used. Independent review and final-head CI remain separate required gates; screenshots do not claim unimplemented sharing, nested-page creation or administration features.
