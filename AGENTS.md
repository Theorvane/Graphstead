# Graphstead contributor and agent instructions

Read CONTRIBUTING.md and the relevant design/security documentation. Preserve
unrelated work and keep each change scoped to its issue.

## Permanent workflow

1. Select or create an issue defining scope, exclusions, acceptance checks,
   dependencies, consent/security gates and impact before implementation.
2. Fetch current `origin/dev`, record its full SHA and create an isolated
   `<type>/issue-<number>-<short-kebab-summary>` branch.
3. Push a meaningful scaffold and open an early issue-linked draft PR targeting
   `dev` using the PR template, then complete implementation and checks.
4. Record actual tested SHAs and evidence, failures and unrun checks. Obtain an
   independent Code Reviewer review of the actual current head. The author does
   not formally review their own PR. Material fixes require independent re-review.
5. Keep draft until checks and independent review cover the current head and all
   findings are resolved. Readiness does not authorize approval, merge or deployment.

Feature PRs integrate into `dev`. A separately reviewed release PR promotes `dev`
to `main` with release acceptance and exact-head independent review. Branch
protection exists only when actually configured and verified; documentation is
not enforcement. Future permission, capture, MCP and desktop work retains its
own explicit design, consent, security and package/release gates.

## Architecture and canonical behavior

- `frontend/workspace.tsx`: React/esbuild web composition root.
- `frontend/presentation/`: React/Radix/Milkdown UI and browser hooks.
- `frontend/domain/`: pure document rules and lossless Markdown engine.
- `frontend/application/`: use cases depending on typed client ports.
- `frontend/contracts/`: wire data, client/service interfaces.
- `frontend/adapters/web/`: replaceable HTTP/session/CSRF and classic Markdown API.
- `app/main.py`, `app/mcp_surface.py`: web/API and read-only MCP composition.
- `app/application/`, `app/domain/`: pure note commands and document rules.
- `app/infra/`: privileged storage/embedding clients; `app/store.py` retains the
  transactional persistence facade and retrieval/indexing policy stays server-side.

Dependency direction is composition → presentation/use cases → contracts/domain.
Adapters implement ports. Domain/application code must not import presentation,
browser, Electron, environment, filesystem or database APIs. The renderer must not
import Node, server files, secrets or privileged SDKs. Active UI/shared modules use
strict TypeScript/TSX; never bypass type checks. Preserve compatibility entries.

The server is canonical; desktop persistence may only cache server data. Preserve
Markdown UTF-8/BOM, Unicode composition, line endings, unsupported syntax and
untouched slices. Preserve revisions, durable jobs, authorization before ranking
and exposure, manual/derived separation, default-off external classification
consent, and MCP explicit allowlist/read-only tools. Do not introduce a new app
framework, Electron packaging or deployment without a scoped authorized issue.

## Commands, security and conventions

Use Python 3.12, Node 22 and local Docker Compose. Run `make setup`, `make check`,
`make build` and `make acceptance`; see docs/development.md. Acceptance uses real
local PostgreSQL/pgvector, Neo4j, S3-compatible storage, app/worker and TLS with
synthetic API/MCP tests. UI edits require desktop and 390px browser acceptance.
Do not claim mocks as real persistence coverage. Clean retained test stacks.

Never run remote integration, restart, recovery, firewall, migration or deployment
operations against existing systems without explicit authorization. Never commit
`.env`, access JSON, keys, token files, archives, DB dumps, real notes, private test
output, generated bundles, node_modules or Finder metadata. Use `.invalid` and
loopback fixtures and protected temporary credentials. Never print credentials,
cookies, environment dumps or `docker compose config`.

Use descriptive kebab-case frontend modules, PascalCase components/types,
camelCase JS/TS values and snake_case Python modules/functions. Commits and PRs
follow Conventional Commits, normally within 72 characters. Types: feat, fix,
docs, refactor, perf, test, build, ci, chore, revert. Release title:
`chore(release): promote dev to main`. Record intentional breaking changes.

Triage with type:bug/type:feature/type:task, a justified priority:p1/p2/p3,
area:frontend/backend/docs/tooling, an owner and state:triage; use state:blocked
with a named dependency. Repository maintainers provision labels before relying
on template auto-labeling. Labels never grant phase-gate approval.

Biome is exact-pinned; run scoped formatting then non-mutating format/lint checks.
Generated outputs, locks and Python are outside Biome scope. Keep Python tooling
unchanged unless its own issue authorizes a migration. See docs/release.md before
publishing. Verify target repository and actual actor before any authorized write;
pin credentials per command and never change global account selection implicitly.
