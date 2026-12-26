<p align="center"><img src="app/static/brand-icon.svg" width="80" height="80" alt="Graphstead Diagonal Grid logo"></p>

# Graphstead

Graphstead is a self-hosted, single-owner Markdown knowledge workspace. React,
Radix and Milkdown provide the editor; FastAPI, PostgreSQL/pgvector, Neo4j and an
S3-compatible object store preserve canonical notes and derived retrieval state.

The server is canonical. The workspace preserves Markdown bytes, optimistic
revisions, durable indexing jobs, linked-note navigation and scoped read-only MCP.
Optional external classification stays disabled until explicitly configured and
consented to. This source snapshot contains no note corpus or deployment secrets.

Use Node 22, Python 3.12 and local Docker Compose. Start with
[development](docs/development.md), then run `make setup`, `make check`,
`make build` and `make acceptance`. Acceptance creates a disposable loopback-only
stack with synthetic content and random credentials, then removes its resources.
Do not point tests at a real note library.

Read [architecture](docs/architecture.md), [setup](docs/setup.md),
[operations](docs/operations.md), [MCP](docs/mcp.md),
[retrieval](docs/retrieval.md), [desktop boundaries](docs/electron-boundaries.md)
and [contributing](CONTRIBUTING.md). Integrate feature PRs into `dev`; release PRs
promote reviewed `dev` to `main` and do not authorize deployment automatically.

No project-wide license has been selected. Public source availability is not a
grant of redistribution rights. See [third-party notices](THIRD_PARTY_NOTICES.md).
