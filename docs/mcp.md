# Scoped read-only MCP

The MCP adapter shares server read services and authorization. It exposes an
explicit allowlist of read-only tools, not arbitrary database or filesystem access.
Mint/revoke scoped access tokens with the operator-managed `scripts/mcp-token.py`
helper only on an authorized installation. Keep token values outside Git and
public issue/CI output. Do not broaden a token scope through a client request.

Tokens belong to an issuing user and one workspace. Their note allowlist can only
narrow what that user can currently read. Removing the user from the workspace
revokes the tokens permanently, even if membership is later restored. Users can also
issue and revoke their own tokens through `/api/mcp-tokens`.

`tests/stage_integration.py` exercises read-only tools and revocation with the
official MCP SDK against a fresh synthetic local stack. It does not access a
personal library. Configure an actual MCP client privately with its approved
endpoint, verified TLS and scoped token; no credential is supplied here.

## Discovery contract (#53)

The explicit tool allowlist is `list_notes`, `search`, `read`, `backlinks`,
`links`, and `list_collections`. All declare read-only, non-destructive,
idempotent, closed-world annotations. Discovery is not a write grant.
`list_notes` intersects current user permissions with the token allowlist;
note-scoped tokens receive an empty `list_collections` result. Workspace-scoped
tokens remain bounded to their issuing workspace and current membership.

The original M3 baseline expected exactly four names and failed without recording
the actual runtime names. Source declarations alone do not establish what that
runtime returned. Issue #53 retains that distinction. `assert_discovery` in the
standalone staged script checks exact input JSON schemas and all four annotations;
mutation tests reject missing/extra tools, weaker annotations and schema drift.
The current FastMCP `CallToolResult` declarations advertise no output JSON schema
(`outputSchema` is absent), rather than a machine-validated data schema. Tests
separately check successful text/structured untrusted-data envelopes. An annotation
is descriptive; it does not prove nonmutation or authorization.

`tests/test_mcp_contract.py` uses a new disposable Unix-socket PostgreSQL cluster,
actual migration/query/authorization SQL and the actual in-process HTTP MCP
initialize/list/tools-call protocol, including the final `PolicyBoundary`. It
checks note-token narrowing, workspace isolation even with a foreign direct share,
live restriction/grant changes, membership removal and permanent token revocation,
expiry, disabled issuers, invalid/missing credentials, and no-store responses.
Snapshots of notes, revisions, jobs, collections, collection items, tokens and
property metadata verify that all six calls do not mutate those tables.
Storage/embedding adapters remain fixture adapters; this is not real
S3/Neo4j/model or TLS evidence. Workspace membership grants collection listing at
workspace scope; note tokens receive no collection metadata even if their issuer
owns the workspace.

The same-workspace allowlist regression first proves a nonrestricted excluded
note is visible through the workspace token in list/read/keyword-search/link
results. Switching only that token to note scope must hide it while preserving
the authorized note. An in-memory mutation removes allowlist enforcement and
runs this actual PostgreSQL test in a second schema; it must fail specifically
at the narrowing assertion, with no fixture errors. This addresses review
6524338457; a foreign-workspace or ACL-hidden note alone cannot prove narrowing.
The prior 31-assertion TLS evidence applies to source head a30f7376 only; this
additional source-fixture regression does not imply a new TLS run.

The staged SDK assertion reports only discovered tool names on failure; it never
logs bearer values or returned note bodies. Real Docker/TLS acceptance requires a
separate PM slot and remains unrun for this change until recorded in the PR.
Independent review remains pending. No production implementation, consent gate,
default-off feature or deferred adoption contract changes in issue #53.
