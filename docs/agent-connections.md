# Agent connections

## Personal ChatGPT plan (Windows)

This local Docker Desktop integration follows [OpenAI's public-client flow](https://developers.openai.com/siwc/token-sharing-open-source/sign-in). It needs neither Codex CLI nor an API key. Use it on a trusted personal Windows machine. Paid or remotely hosted products should review OpenAI's eligibility requirements before enabling it.

1. Install the connector dependencies with `python -m pip install --user -r scripts/requirements-chatgpt.txt`. Run `python scripts/codex-bridge.py` from the repository. The historical filename and internal provider ID keep existing settings compatible. Update both the connector and the container together.
2. For automatic startup, put a shortcut to the same Python installation's `pythonw.exe` in `shell:startup`, passing the absolute path of `scripts/codex-bridge.py` and `--login`. Existing Graphstead Codex shortcuts still work. This starts the existing Compose services after Docker Desktop starts. A file lock prevents duplicate connectors.
3. As instance owner and workspace member, open **Settings → AI Agent → ChatGPT plan · OAuth** and select **Connect**. The system browser opens on the host PC. Approve the requested plan access within five minutes. A temporary 127.0.0.1 listener handles the callback. No tokens need to be copied. Connecting offers to register the Codex provider; a successful catalog read is required before it is saved.
4. Test the connection and save. Testing and registration read only the live model catalog (`/models` or the bridge model list) and never send an inference prompt. Choose the provider, model and reasoning effort in the chat composer menu. Inference consumes plan usage. Prompts can include document content and retrieved excerpts. Responses stream from the public Responses API with storage disabled.
5. Disconnect ChatGPT from the same row to revoke the session and remove the Codex provider for your account. If revocation fails, disconnect the app from ChatGPT settings. Other saved providers and their selection are preserved.

The host ID and single active account are persisted in a Windows DPAPI-encrypted file under `%LOCALAPPDATA%/Graphstead`. The connector refreshes near expiry on use. Reauthorize if the grant expires. Keep the local request directory `data/codex-bridge` private. Prompts and replies briefly pass through it via the app's Compose override. OAuth credentials stay outside Docker. Test with `python tests/test_chatgpt_oauth.py`.

## Chat Completions providers

Each signed-in account owns its saved providers, independent of workspace membership and selection. Open Settings → AI Agent to add fixed OpenAI or Gemini API-key connections, custom compatible providers (name, public HTTPS base URL, optional key) or, for the instance owner only, local Ollama/LM Studio connections. Multiple connections may share a URL or model ID without sharing credentials. Choose the active provider, model and reasoning effort in the chat composer menu; settings never preselect a model automatically.

The server needs a persistent Fernet key in the ignored local .env file under `AGENT_ENCRYPTION_KEY` to encrypt provider credentials. Generate one with cryptography.fernet.Fernet.generate_key() and store it separately from database backups. Preserve the same key across app restarts. If the key is missing or malformed, keyed operations fail closed with a controlled 503 instead of accepting plaintext. Losing a valid key requires re-entering stored provider keys. Never commit .env or publish any key value. `CHAT_OUTBOX_KEY` is an independent key for chat outbox encryption and must be preserved separately.

- OpenAI and Gemini use their fixed endpoints. Other hosted providers need a public HTTPS base URL on port 443. Local Ollama or LM Studio use a loopback host on port 11434 or 1234 respectively and are reserved for the instance owner, as is the desktop Codex OAuth connection. Unknown historical endpoints remain custom and are validated again before use.
- Test connection and registration read only the provider model catalog and never send a prompt or incur inference charges. A nonempty live catalog is required to save a provider. Removing a provider is explicit; disconnecting Codex uses its OAuth logout action.
- After you choose a model in chat, AI requests send prompts, the current title, up to 4000 characters of page text and up to five matching excerpts to the selected provider. Use the current-page scope to exclude search excerpts. Checklist extraction and link suggestions run locally.
- Omitting a key field while editing keeps the saved key only for the same provider and URL. Changing a URL requires a fresh key or an explicit empty key for a keyless connection. Clearing or removing the active provider clears the selected model and rotates the active configuration so pending turns cannot replay against another provider.
- Failed requests show a local fallback notice. A local answer does not verify model connectivity.

## Workspace-only change proposals

Workspace tools can prepare a single concrete change for the current workspace. A proposal never executes during the model turn: an authenticated editor or owner must open the review card, inspect the exact before/after preview and warnings, and explicitly approve or reject it. Proposal content stays out of model output, chat steps and browser storage, and `review_token` is returned only with the authorized preview.

Proposals expire 15 minutes after creation. Approval also requires the reviewed target to remain unchanged; stale preconditions, revoked permissions or a changed provider/config fail closed without applying a partial write. Permanently deleting a database row cannot be undone and leaves any linked page intact. If a decision response is lost, the UI checks the proposal status again instead of retrying the write. Existing provider credentials and chat outbox encryption depend on preserving `AGENT_ENCRYPTION_KEY` and `CHAT_OUTBOX_KEY` across restarts; proposal envelopes use the same persistent outbox key.
