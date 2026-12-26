<p align="center"><img src="app/static/brand-icon.svg" width="80" height="80" alt="Graphstead Diagonal Grid logo"></p>

# Graphstead

Graphstead is a self-hosted Markdown knowledge workspace for one owner, with
optional private access for invited members. React, Radix and Milkdown provide the
editor; FastAPI, PostgreSQL/pgvector, Neo4j and an S3-compatible object store
preserve canonical notes and derived retrieval state.

The server is canonical. The workspace preserves Markdown bytes, optimistic
revisions, durable indexing jobs, linked-note navigation and scoped read-only MCP.
Optional external classification stays disabled until explicitly configured and
consented to. This source snapshot contains no note corpus or deployment secrets.

## Private workspace access

A fresh or upgraded instance has one private workspace with one owner; nothing is
shared until that owner adds members. Members are `owner`, `editor` or `viewer`,
and notes can be restricted to users or groups. A restriction on a parent note
always applies to its children. There is no public signup or public sharing.

Search, graph, backlinks, exports and MCP only use notes the caller can currently
read, filtered before ranking. Revocation applies to the next response. Members,
groups, note permissions and additional workspaces are managed through the API;
the web UI has no management screens or workspace switcher and shows the default
workspace. See [architecture](docs/architecture.md#workspace-access).

**Before upgrading an existing instance, back up the database.** Migrations 6 and 7
run automatically at startup and are forward-only; see
[operations](docs/operations.md#upgrading-to-workspace-access).

## Development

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
