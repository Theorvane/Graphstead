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
