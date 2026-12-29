<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="app/static/brand-mark-dark.svg">
    <img src="app/static/brand-mark-light.svg" width="72" height="72" alt="Graphstead Diagonal Grid mark">
  </picture>
</p>
<h1 align="center">Graphstead</h1>
<p align="center"><strong>Your notes, connected. Your workspace, private.</strong></p>
<p align="center">A self-hosted Markdown workspace for writing, linking and finding what matters.</p>
<p align="center">
  <a href="https://github.com/Theorvane/Graphstead/actions/workflows/frontend-quality.yml"><img src="https://github.com/Theorvane/Graphstead/actions/workflows/frontend-quality.yml/badge.svg?branch=main" alt="Frontend quality checks"></a>
  <a href="docs/architecture.md#workspace-access"><img src="https://img.shields.io/badge/access-private_by_default-141416" alt="Private by default"></a>
</p>

![Graphstead block editor with the Diagonal Grid mark, note library and connection panel](docs/assets/readme/workspace-editor.png)

## Overview

Graphstead keeps canonical Markdown on your server and brings an editor, linked
notes, section-aware search and a connection graph into one workspace. Start with
one owner; invite members when you choose. Public signup is off by default. The instance owner can enable it.
Workspace owners can publish read-only links or issue invitation links.

## What you can do

- **Write without losing the source.** Edit blocks with Milkdown or switch to
  Markdown source. Preserve untouched bytes, Unicode, line endings and unsupported
  syntax through the source fallback.
- **Build a connected library.** Follow wiki links, backlinks and section anchors;
  stable note IDs keep navigation independent of display titles.
- **Find a passage, not just a filename.** Use keyword, semantic or hybrid search
  with section citations and graph context. Embeddings run locally on CPU.
- **Keep access scoped.** Owner, editor and viewer roles, groups and inherited
  note restrictions apply before search ranking or response exposure.
- **Connect a read-only assistant.** Explicitly scoped MCP tools read permitted
  notes; they do not provide arbitrary writes or filesystem access.

## Product showcase

Screenshots show the implemented web app with a disposable synthetic library.
The English notes and example identities are demonstration content, not a real
workspace. Some interface labels are currently Korean.

<details>
<summary><strong>Connected preview, wiki links and backlinks</strong></summary>

Read the rendered note while keeping its incoming and outgoing context nearby.

![Light-theme note preview with wiki links, a connection graph and backlinks](docs/assets/readme/connected-preview.png)
</details>

<details>
<summary><strong>Search with section-level evidence</strong></summary>

Hybrid results show matching passages, section anchors, revisions and source
ranges. Open the passage or copy a stable citation link.

![Hybrid search for canonical storage with a selected section and citation details](docs/assets/readme/search-citations.png)
</details>

<details>
<summary><strong>A private workspace for invited members</strong></summary>

An invited editor reads the demonstration handbook and permitted library. The
owner-only planning note is absent from this member's sidebar. This is the actual
reading workspace, **not a member-administration screen**: membership and note
permissions are currently managed through the API.

![Invited member reading a team handbook in the default private workspace](docs/assets/readme/member-workspace.png)
</details>

<details>
<summary><strong>Reading on a narrow screen</strong></summary>

The same handbook at a 390px viewport.

<img src="docs/assets/readme/mobile-reading.png" width="390" alt="Mobile-width handbook preview with linked notes and private-collaboration guidance">
</details>

[Capture provenance and scope](docs/assets/readme/capture-notes.md).

## Quickstart

For a new local development checkout, use **Node 22**, **Python 3.12** and a local
Docker Compose runtime:

```sh
git clone https://github.com/Theorvane/Graphstead.git
cd Graphstead
make setup
make check
make build
make acceptance
```

`make acceptance` creates a fresh loopback-only stack with synthetic content and
random credentials, runs service/API checks, and removes its resources. It is a
verification workflow, not a production installation command. Never point tests
at a real note library. See [development](docs/development.md) for retained browser
fixtures and cleanup, and [setup](docs/setup.md) for operator-reviewed installation.

**Upgrading an existing instance? Back up the database first.** Workspace-access
migrations 6 and 7 run automatically at startup and are forward-only. Read the
[upgrade procedure](docs/operations.md#upgrading-to-workspace-access) before starting
new application code against existing data.

## Architecture & technology

```text
React + Radix + Milkdown
          │ typed HTTP client
          ▼
FastAPI ── authorization + note commands ── scoped read-only MCP
          │
          ├─ PostgreSQL / pgvector   metadata, revisions, jobs, vector search
          ├─ S3-compatible storage   immutable Markdown revision objects
          └─ Neo4j                  links and derived graph context
```

Strict TypeScript separates presentation, application, domain and transport code.
The server is canonical: optimistic revisions prevent lost updates, durable jobs
rebuild derived state, and Markdown remains portable. See
[architecture](docs/architecture.md), [retrieval](docs/retrieval.md) and the
[desktop boundary proposal](docs/electron-boundaries.md). Electron packaging is
not shipped.

## Access & security

A fresh or upgraded instance begins with one private workspace and one owner.
Sharing starts only when the owner adds members. Notes may be restricted to users
or groups; a parent's restriction always applies to its children. Search, graph,
backlinks, exports and MCP use only notes the caller can currently read.
Revocation applies to subsequent responses; already delivered bytes cannot be
recalled.

**Member, group, permission and additional-workspace management are API-only.**
The current web UI shows the default workspace and has no management screens or
workspace switcher. Screenshots do not imply those screens exist. See
[workspace access](docs/architecture.md#workspace-access).

Session cookies, CSRF checks, sanitized previews and a restrictive content policy
form part of the web boundary. Optional external classification is **off by
default** and requires explicit configuration and source consent. Read
[operations](docs/operations.md) and [MCP scope/revocation](docs/mcp.md) before
exposing an installation. This source snapshot is not a security audit or a
production capacity guarantee.

## Documentation

| Guide | What it covers |
| --- | --- |
| [Development](docs/development.md) | Toolchain, checks, isolated acceptance and browser fixtures |
| [Setup](docs/setup.md) | Installation review and explicit operator gates |
| [Operations](docs/operations.md) | Backups, upgrades, migrations and recovery |
| [Architecture](docs/architecture.md) | Canonical data, boundaries and workspace access |
| [Retrieval](docs/retrieval.md) | Search, graph expansion and authorization |
| [MCP](docs/mcp.md) | Read-only allowlists, tokens and revocation |
| [Desktop boundaries](docs/electron-boundaries.md) | Future renderer/server separation proposal |
| [Verification](docs/verification.md) | Evidence and acceptance expectations |
| [Release](docs/release.md) | Exact-head review and publication gates |
| [Contributing](CONTRIBUTING.md) | Issues, branches, conventions and review workflow |

Feature PRs integrate into `dev`; separately reviewed release PRs promote `dev`
to `main`. Readiness never authorizes deployment automatically.

## Source & licensing

Theorvane Graphstead is licensed under the [Apache License, Version 2.0](LICENSE).
Copyright 2026 Theorvane. See [NOTICE](NOTICE) and
[third-party notices](THIRD_PARTY_NOTICES.md) for attribution and bundled
third-party components.
