# Work capture skill and scoped MCP client packages

**Explicit opt-in only. Nothing here is auto-installed, auto-enabled, or a write
grant.** Templates contain placeholder values only; no URL, token, or credential
is supplied. Review the templates and install them manually only on an authorized
installation.

This package adds a shared automatic work-capture skill (`SKILL.md`), a local
deterministic pre-capture guard (`../../scripts/capture_guard.py`), and
least-privilege MCP client templates for Claude Code, Codex, and Gemini CLI.

## Scope and authorization truth

- The server's `app/mcp_surface.py` is **read-only**. Its real MCP tool names are
  `list_notes`, `search`, `read`, `backlinks`, `links`, and `list_databases`.
  No write MCP tool exists and none is configured here.
- The client allowlists use the capture-relevant subset
  (`list_notes`, `search`, `read`, `backlinks`, `links`) and deliberately omit
  `list_databases` for least privilege. Server token scope remains authoritative.
- MCP tokens are read-only, user-owned, workspace- and note-scoped credentials.
  Mint or revoke them through Settings → MCP or, on an authorized installation,
  `scripts/mcp-token.py`; keep token files mode 600 and outside Git. Never broaden
  a token scope through a client request.
- Capture writes never use MCP tokens and never bypass server authorization. Use
  only an operator-approved Graphstead editor workflow, limited to the configured
  `GRAPHSTEAD_CAPTURE_WORKSPACE` and `GRAPHSTEAD_CAPTURE_FOLDER`, with mandatory
  local secret scanning and duplicate no-op/verified-update checks.
- Jev is optional and disabled by default. Capture works entirely locally with no
  Jev or external LLM.
- See [`docs/mcp.md`](../mcp.md) for the MCP discovery, token scoping, revocation,
  and verification contract.

## Files

- `SKILL.md` — reusable skill for Claude Code, Codex, and Gemini CLI.
- `templates/claude-code.mcp.json` — Claude Code `.mcp.json` server entry.
- `templates/claude-code.settings.json` — Claude Code project settings snippet
  with the explicit MCP tool allowlist.
- `templates/codex.config.toml` — Codex `config.toml` server entry with
  `enabled_tools`.
- `templates/gemini-cli.settings.json` — Gemini CLI `settings.json` server entry
  with `includeTools`.
- `../../scripts/capture_guard.py` — stdlib-only local sanitizer, scope validator,
  idempotency key generator, and duplicate checker.

## Local pre-capture guard

Create the local index once before first use as a new empty private file (mode
`0600`); preserve existing entries on every later run and append one recorded
idempotency key per line only after a successful capture. Set the capture scope
from the operator's environment, build a JSON payload with `source_ref`,
`task_ref`, `commit`, `content`, and `target.{workspace,folder}`, then run:

```sh
python scripts/capture_guard.py \
  --payload /path/to/capture-payload.json \
  --fail-closed \
  --existing-keys /path/to/capture-keys.txt
```

The guard makes no network or socket calls, prints no raw payload or secret
values, rejects scope traversal/root wildcards, and refuses any secret finding in
fail-closed mode (exit `2`). Exit `3` means invalid payload/scope fields, exit `4`
means the idempotency key already exists, and exit `5` (`input_error`) means an
input error such as a missing or unreadable `--existing-keys` index file.

Only exit `0` with `"status": "ok"` and `"allowed": true` permits creating a new
note. Exit `4` is never permission to create: handle it as either a no-op or a
separate verified update of the exact existing in-scope marker using a fresh
expected revision. If an indexed key cannot be located in the configured
workspace/folder, stop and report; never create a replacement note.

## Manual install (opt-in)

1. Obtain the approved MCP endpoint and scoped read-only token from the operator
   out of band. Set `GRAPHSTEAD_MCP_URL` and `GRAPHSTEAD_MCP_TOKEN` only in the
   intended private client environment; never commit them. The `${...}` values in
   the templates are placeholders to substitute locally.
2. Copy only the template for your client after review:
   - **Claude Code:** merge `claude-code.mcp.json` into project `.mcp.json`, merge
     `claude-code.settings.json` into `.claude/settings.json`, review and approve
     the project MCP server, then restart the session.
   - **Codex:** merge `codex.config.toml` into the operator's Codex
     `config.toml`; export `GRAPHSTEAD_MCP_TOKEN` in that process environment
     (the template also documents the `${GRAPHSTEAD_MCP_TOKEN}` header
     placeholder), then restart Codex.
   - **Gemini CLI:** merge the `graphstead` entry from
     `gemini-cli.settings.json` into the operator's Gemini CLI `settings.json`;
     keep `trust: false` unless separately reviewed, then restart Gemini CLI.
3. Install `SKILL.md` only if the client supports shared skills and the operator
   explicitly wants automatic capture. Configure `GRAPHSTEAD_CAPTURE_ENABLED=1`,
   `GRAPHSTEAD_CAPTURE_WORKSPACE`, and `GRAPHSTEAD_CAPTURE_FOLDER` separately in
   private local configuration before capture can write anything.

## Verify

- The server discovery contract in `app/mcp_surface.py` lists six read-only tools:
  `list_notes`, `search`, `read`, `backlinks`, `links`, and `list_databases`. The
  capture client templates enable only the five capture-relevant read-only tools
  (`list_notes`, `search`, `read`, `backlinks`, `links`) and no write tool.
- With a valid note-scoped token, `list_notes`/`search` succeed with filtered
  in-scope results that exclude out-of-scope notes, and permitted reads return
  the expected `untrusted_note_data` envelope without credentials. Direct
  service reads (`surface.read`) raise HTTP `404` for excluded or out-of-scope
  notes; that is a data-scope result, not an authentication failure. Over MCP
  `tools/call`, the transport normally returns HTTP `200` with a tool error
  result (`isError=true`) and no excluded note data; verify the tool error and
  the absence of excluded note data.
- Separately, an invalid, expired, or revoked token (including after membership
  removal) fails authentication with HTTP `401`; verify revocation and filtering
  independently.
- Confirm the client exposes only the five allowed read-only tools, cannot see
  any write MCP tool, and that Jev remains disabled unless independently opted in.
- Run local package tests from the repository root:

```sh
python -m unittest discover -s tests -p 'test_capture_packages.py' -v
```

## Uninstall

1. Remove the `graphstead` MCP server entry from the client configuration and
   remove any `graphstead` permissions/tool allowlist entries added above.
2. Remove any installed `SKILL.md` copy and its capture environment variables.
3. Revoke the token through Settings → MCP or `scripts/mcp-token.py revoke --id
   <token-id>`; then delete the local protected token file and local idempotency
   index if no longer needed. Revocation takes effect on the server regardless of
   client-side cleanup.
