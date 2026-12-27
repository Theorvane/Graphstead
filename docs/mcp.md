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
`links`, and `list_databases`. All declare read-only, non-destructive,
idempotent, closed-world annotations. Discovery is not a write grant.
`list_notes` intersects current user permissions with the token allowlist;
note-scoped tokens receive an empty `list_databases` result. Workspace-scoped
tokens remain bounded to their issuing workspace and current membership.

The original M3 baseline expected exactly four names and failed without recording
the actual runtime names. Source declarations alone do not establish what that
runtime returned. Issue #53 tracks explicit schema, authorization and protocol
evidence; acceptance and independent review remain pending.
