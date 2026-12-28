# Agent connections

## Personal ChatGPT plan (Windows)

This local Docker Desktop integration follows [OpenAI's public-client flow](https://developers.openai.com/siwc/token-sharing-open-source/sign-in). It needs neither Codex CLI nor an API key. Use it on a trusted personal Windows machine. Paid or remotely hosted products should review OpenAI's eligibility requirements before enabling it.

1. Install the connector dependencies with `python -m pip install --user -r scripts/requirements-chatgpt.txt`. Run `python scripts/codex-bridge.py` from the repository. The historical filename and internal provider ID keep existing settings compatible. Update both the connector and the container together.
2. For automatic startup, put a shortcut to the same Python installation's `pythonw.exe` in `shell:startup`, passing the absolute path of `scripts/codex-bridge.py` and `--login`. Existing Graphstead Codex shortcuts still work. This starts the existing Compose services after Docker Desktop starts. A file lock prevents duplicate connectors.
3. As instance and workspace owner, select **Settings → Agent management → ChatGPT plan · OAuth → Continue with ChatGPT**. The system browser opens on the host PC. Approve the requested plan access within five minutes. A temporary 127.0.0.1 listener handles the callback. No tokens need to be copied.
4. Test the connection, enable the provider and save. Probes send only a sample prompt. Inference uses the first visible model from the account catalog and consumes plan usage. Prompts can include document content and retrieved excerpts. Responses stream from the public Responses API with storage disabled.
5. Disconnect ChatGPT to revoke the session and remove local credentials across workspaces. If revocation fails, disconnect the app from ChatGPT settings. Removing a workspace provider separately only clears its configuration.

The host ID and single active account are persisted in a Windows DPAPI-encrypted file under `%LOCALAPPDATA%/Graphstead`. The connector refreshes near expiry on use. Reauthorize if the grant expires. Keep the local request directory `data/codex-bridge` private. Prompts and replies briefly pass through it via the app's Compose override. OAuth credentials stay outside Docker. Test with `python tests/test_chatgpt_oauth.py`.

## Chat Completions providers

Workspace owners can open Settings → Agent management and register one Chat Completions model per workspace. Choose a provider and enter its model ID. Use the password field for the provider key. Do not put credentials in URLs, screenshots or issue reports.

The app container needs a persistent Fernet key in the ignored local .env file under AGENT_ENCRYPTION_KEY to store provider credentials. Generate one with cryptography.fernet.Fernet.generate_key() and store it separately from database backups. Preserve the same key across app restarts. Losing it requires re-entering stored provider keys. Existing legacy unencrypted entries should be replaced by re-entering each key. Never commit .env.

- OpenAI and Gemini use their OpenAI-compatible endpoints. Other hosted providers need a public HTTPS base URL on port 443.
- For Ollama or LM Studio on the Docker Desktop host use the supplied host.docker.internal preset on port 11434 or 1234. The model must already be available and reachable from the app container.
- Test connection sends one synthetic question and checks the returned project code. It does not save settings. New registrations, changed connection details and activation also trigger this check. API calls can incur charges.
- Registration can remain disabled. When enabled, workspace AI requests can send prompts, the current title, up to 4000 characters of page text and up to five matching excerpts to the configured provider. Use the current-page scope to exclude search excerpts. Checklist extraction and link suggestions run locally.
- An empty key field keeps the saved key for the same base URL. Switching endpoints discards the previous credential on save. Remove agent clears the model and key and disables external calls.
- Failed requests show a local fallback notice. A local answer does not verify model connectivity.
