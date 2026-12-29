# A2 local encrypted custody and embedding configuration

Tracking: [#30](https://github.com/Theorvane/Graphstead/issues/30) (A2 connector and
secret custody), [#29](https://github.com/Theorvane/Graphstead/issues/29) and
[#35](https://github.com/Theorvane/Graphstead/issues/35) (A1 embedding knowledge
loop and generation cutover). Owner policy decision: item `1816 e24285`
(`ownerSourced: true`).

Base commit: `origin/dev`
`52f634ff97b01484ca1e63d6e7695cc05e9dc840`.

## Owner decisions recorded

1. **A2 (#30) external LLM connector and secret custody:** IAMRouter API
   integration uses an **environment-variable master key and local encrypted
   key storage**. No external KMS is required. Secrets stay encrypted at rest,
   are never echoed or logged, and reuse the PR #71/#76 security contracts
   (`app/llm/security.py`, including the pinned-IP HTTPS call boundary).
2. **A1 (#29/#35) embedding model and configuration:** keep **local MiniLM** as
   the initial and default embedding backend. Prepare an **embedding model API
   configuration** (provider, base URL, model, encrypted API key, dimension)
   defaulting to local MiniLM so it can later be configured from Settings.
   **Do not silently enable IAMRouter `/v1/embeddings`:** external embedding API
   use stays default-DISABLED unless explicitly enabled. Validate embedding
   model and dimension compatibility against the active index generation so a
   model or dimension change requires a fresh atomic candidate generation
   cutover (PR #73) instead of mixing incompatible vectors.
3. **Source permissions and writes:** derived content and connector results
   continue to inherit source permissions with transitive live-source
   intersection. Writes and adoption actions require explicit user confirmation;
   model output or source data cannot grant permission or apply changes.

## Scope of this slice

Strictly additive, new files only (zero edits to existing files and zero overlap
with active PR #77 or the active #46 worker):

- `app/llm/local_custody.py` — env-key local authenticated-encryption custody
  and optional owner-only file persistence.
- `app/llm/embedding_config.py` — typed MiniLM default and default-OFF external
  embedding configuration, generation compatibility check, and pure IAMRouter
  endpoint request builder.
- `docs/a2-iamrouter-embedding.md` — this decision and contract record.
- `tests/test_llm_local_custody.py` — synthetic unit and negative tests.

No Docker, live network/DNS/provider/IAMRouter call, model download, database
migration, frontend/i18n edit, or deployment is included. In particular
`app/migrations.py`, `frontend/presentation/workspace.tsx`,
`frontend/contracts/wiki.ts`, `i18n`, `agent_api.py`, `requirements.*`, and
`app/collaboration_awareness.py` are untouched.

## Local encrypted key custody

`app/llm/local_custody.py` reuses the exact maintained authenticated-encryption
library already pinned in `requirements.lock` and used by `app/agent_api.py`:
`cryptography.fernet.Fernet` with strict canonical urlsafe-base64 32-byte key
validation. No custom cipher, KDF, MAC, or homegrown envelope is implemented.

### Environment variables

- `GRAPHSTEAD_LLM_KEY` — required canonical Fernet master key for A2 LLM
  secrets. Generate one with
  `cryptography.fernet.Fernet.generate_key()` and keep it in the ignored local
  `.env` (or inject through a protected secret mount). Never commit `.env`,
  print the key, or place it with backups. It is independent from
  `AGENT_ENCRYPTION_KEY` and `CHAT_OUTBOX_KEY`, which continue to protect their
  existing data.
- `GRAPHSTEAD_LLM_KEY_PREVIOUS` — optional previous canonical Fernet key used
  only to unwrap envelopes during rotation/re-wrap. Remove it after re-wrapping
  completes.

If the current master key is missing or malformed, key operations fail closed
with the fixed non-secret code `llm_encryption_key_unavailable` and HTTP-status
semantics `503` (matching PR #72), never accepting or returning plaintext.
Tampered, wrong-key, or malformed envelopes fail closed with
`llm_credential_unreadable` (`503`). Errors carry fixed codes only, with
`__context__` and `__cause__` detached so originating exceptions cannot leak key
or secret values.

### Envelope and rotation

Encrypted secret envelopes carry versioned metadata:

- `key_id` — non-secret `sha256:`-prefixed fingerprint of the current master key
  (never key material).
- `version` — envelope version starting at `1` and incremented on re-wrap.
- `present` — presence flag exposed to public metadata/summaries.
- `updated_at` — UTC ISO-8601 timestamp.

Ciphertext, plaintext, and key material never appear in `repr`, `str`, public
dictionaries, API summaries, health output, logs, or error messages. Rotation
uses the optional previous key to unwrap an older envelope and re-wraps under
the current key with `version + 1`.

Mutable `bytearray` inputs are zero-filled and cleared in a `finally` block on
both success and failure. As with PR #71/#76, Python immutables (`str`/`bytes`)
and CPython/OS heap copies held outside this boundary are not claimed to be
erased process-wide; callers handling high-value keys should pass `bytearray`.

### Optional local file storage and `0600` discipline

`save_encrypted_secret` writes JSON envelope data through a same-directory
temporary file, fsync, strict `0o600` permissions, and `os.replace` (atomic
replacement; failed writes clean up the temp file and preserve the prior file).
`load_encrypted_secret` rejects symlinks/non-regular files, rejects any file
whose mode is not exactly `0o600` (including group/world-readable modes), and
fails closed on malformed or extra/missing fields. Operators must keep any key
or encrypted secret file owner-only (`0600`) inside a private directory.

## Embedding configuration

`app/llm/embedding_config.py` defines the plain typed `EmbeddingConfig`
dataclass. Defaults are strictly local MiniLM:

- `backend='minilm'`, `provider='minilm'`
- `model='sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2'`
- `dimension=384`
- `external_enabled=False`
- no `base_url`, no encrypted API key, `allow_loopback=False`

For `backend='minilm'`, provider/model/dimension/external fields are fixed and
validated; changing them is rejected rather than silently substituting another
model.

For `backend='external_api'`, validation requires all of:

- `external_enabled=True` explicitly (missing/False fails closed);
- explicit non-MiniLM `provider` slug (for example `iamrouter`);
- an explicit `https` base URL accepted by the PR #71/#76 canonical host/path/
  port/SSRF rules (scheme must be `https`, no credentials/query/fragment/
  backslash/whitespace, canonical lowercase host, no alternate-IP/IP-literal
  or metadata/link-local/private SSRF targets; base URL path is empty or `/v1`
  so the request path is `/v1/embeddings`);
- loopback (`localhost`, `127.0.0.0/8`, `[::1]`) allowed **only** when the
  explicit `allow_loopback=True` owner/local-testing flag is set; IPv4-mapped
  IPv6, private RFC1918/ULA, link-local, metadata, and public IP literals stay
  rejected;
- explicit valid `model` and positive `dimension` (up to the existing 16384
  bound);
- an encrypted API key reference (`EncryptedSecret`) produced through
  `local_custody.py`, never a plaintext key string.

`to_public_dict()` exposes only configuration plus encrypted-key metadata
(`key_id`, `version`, `present`, `updated_at`); plaintext and ciphertext are
never serialized.

### Generation compatibility (PR #73)

`check_generation_compatibility(config, active_fingerprint)` compares the
configured `(backend, model, dimension)` identity against the active index
generation fingerprint:

- Matching configured descriptor or the existing local MiniLM PR #73
  `embedding_runtime.fingerprint` shape (`model` + `dim384`) is compatible.
- An uninitialized/no-active generation (`None`, `''`, `none`,
  `uninitialized`) reports `no_active_generation` without claiming mixed
  vectors.
- A different model, backend, or dimension returns `compatible=False` and
  `requires_new_generation=True` (`generation_switch_required`). Callers must
  run the staged atomic candidate generation cutover (PR #73), never mix vector
  spaces in one active projection.

### IAMRouter-ready request builder (pure data, default-OFF)

`build_embedding_request(config, texts=..., approval_id=...)` builds pure request
data only for an explicitly enabled external config: `POST` to
`https://<validated-host>/v1/embeddings` with JSON payload
`{"model": ..., "input": [...]}`, the expected dimension, encrypted credential
metadata, and (for public hosts) a validated PR #71 `EndpointRule` restricted to
`/v1/embeddings`. Loopback owner/local configs return no public allowlist rule
and remain explicitly flagged. The builder never decrypts the API key, never
sends HTTP/DNS, and sets `live_http_enabled=False` and
`requires_pinned_https=True`. Any future live call must open the secret only at
the PR #76 pinned-IP HTTPS/`EgressGate` boundary and pass a scrubbed `bytearray`
header; live IAMRouter `/v1/embeddings` remains default-OFF until separately
verified and enabled.

## Queued follow-ups behind PR #77

These deliberately do not touch files owned by active PR #77 and run after it
merges:

1. **DB migration** (`app/migrations.py`): persist embedding configuration and
   local-custody secret metadata/references, keeping external embedding
   default-disabled and never storing plaintext.
2. **Settings UI** (`frontend/presentation/workspace.tsx`,
   `frontend/contracts/wiki.ts`, `i18n`): configure IAMRouter provider/base
   URL/model/encrypted key/dimension and embedding backend, showing presence
   metadata only and defaulting to local MiniLM with external toggles off.
3. **Adoption/action confirmation UI:** explicit user-confirmed review/apply
   flow for derived writes and adoption, preserving source-inherited permission
   intersection.
4. **IAMRouter verification and enablement:** obtain official interface
   evidence, wire a separately reviewed live transport behind PR #76 pinned-IP
   HTTPS/egress consent, and enable only after explicit owner activation.
5. **Live acceptance:** separately authorized disposable stack with real local
   MiniLM cache/fingerprint, pgvector, Neo4j, S3, staged generation
   switch/rollback, and synthetic API/MCP checks; zero live `rag.sanhouse.kr`
   or existing-system operations.
6. **Independent exact-head review** and hosted CI on the final head before
   any approval, merge, enablement, or deployment decision.
