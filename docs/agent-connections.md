# Agent connections

## Personal Codex connection

On the local Docker Desktop machine, sign in using codex login and verify codex login status reports ChatGPT. From the Graphstead directory run python scripts/codex-bridge.py in a dedicated terminal and keep it running. On Windows, the optional Graphstead Codex startup shortcut runs pythonw.exe with scripts/codex-bridge.py --login at sign-in, waits for Docker Desktop and starts the existing Compose services. A file lock prevents duplicate connectors. Remove the shortcut from shell:startup to disable automatic startup. For a foreground connector use Ctrl+C to stop it. It uses the local Codex CLI default model, reads no API key, and does not copy the ChatGPT sign-in into Docker.

The instance owner can select Codex in Settings → Agent management, enable it and register. Requests consume Codex usage. Only the instance owner with workspace ownership can run this provider. The connector accepts local file requests under data/codex-bridge via compose.override.yml. Keep this directory private and use only on a trusted personal computer. No HTTP listener is exposed. Request text and replies briefly pass through files in that directory. Disconnect in settings before stopping the connector.

## Chat Completions providers

Workspace owners can open Settings → Agent management and register one Chat Completions model per workspace. Choose a provider and enter its model ID. Use the password field for the provider key. Do not put credentials in URLs, screenshots or issue reports.

The app container needs a persistent Fernet key in the ignored local .env file under AGENT_ENCRYPTION_KEY to store provider credentials. Generate one with cryptography.fernet.Fernet.generate_key() and store it separately from database backups. Preserve the same key across app restarts. Losing it requires re-entering stored provider keys. Existing legacy unencrypted entries should be replaced by re-entering each key. Never commit .env.

- OpenAI and Gemini use their OpenAI-compatible endpoints. Other hosted providers need a public HTTPS base URL on port 443.
- For Ollama or LM Studio on the Docker Desktop host use the supplied host.docker.internal preset on port 11434 or 1234. The model must already be available and reachable from the app container.
- Test connection sends one synthetic question and checks the returned project code. It does not save settings. New registrations, changed connection details and activation also trigger this check. API calls can incur charges.
- Registration can remain disabled. When enabled, workspace AI requests can send prompts, the current title, up to 4000 characters of page text and up to five matching excerpts to the configured provider. Use the current-page scope to exclude search excerpts. Checklist extraction and link suggestions run locally.
- An empty key field keeps the saved key for the same base URL. Switching endpoints discards the previous credential on save. Remove agent clears the model and key and disables external calls.
- Failed requests show a local fallback notice. A local answer does not verify model connectivity.
