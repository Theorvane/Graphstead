# Contributing

Follow [AGENTS.md](AGENTS.md). Open an issue with observable acceptance checks,
scope/exclusions, dependencies and impact. Branch from fetched `dev`, open an
early linked draft PR, implement scoped changes and record evidence at the actual
head. Request independent review, address findings and re-review material fixes.
Keep draft until checks and review cover the current head.

Use the issue/PR templates. Maintainers triage with type, priority, area and state
labels. Branch names use `<type>/issue-<number>-<summary>`; commits and PR titles
use Conventional Commits. Never include credentials, real notes or private logs.

Use Node 22/Python 3.12. Run `make check`, `make build`, and real-service
`make acceptance`. Frontend checks include `npm run format:check`, `npm run lint`,
`npm run check:biome`, `npm run check` and `npm run build` in `frontend/`.
Use `npm run format` only for intentional source changes. CI performs strict
TypeScript checks unconditionally for this integrated tree; no skipped check is
type-check evidence. Python tooling remains separate.

Feature PRs target `dev`. Reviewed release PRs promote `dev` to `main`; release
readiness never grants deployment authorization. Documented check names and branch
rules are intentions until maintainers verify their actual GitHub configuration.
