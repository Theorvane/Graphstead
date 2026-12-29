# A2 connector security and secret-custody contracts

Tracking: [#30](https://github.com/Theorvane/Graphstead/issues/30) (parent
[#27](https://github.com/Theorvane/Graphstead/issues/27), related
[#29](https://github.com/Theorvane/Graphstead/issues/29),
[#31](https://github.com/Theorvane/Graphstead/issues/31),
[#35](https://github.com/Theorvane/Graphstead/issues/35),
[#36](https://github.com/Theorvane/Graphstead/issues/36), and merged PR
[#56](https://github.com/Theorvane/Graphstead/pull/56)).

Base commit: `origin/dev` `a1063f5f8e385c767c0b151e1c0737f40e53afcd`.

This slice adds pure, default-DISABLED, mock-only security and secret-custody
contracts in `app/llm/security.py`, including an offline pinned-IP HTTPS request
contract, unit and adversarial tests in `tests/test_llm_security.py`, and this
specification. It does not touch PR #56 or PR #69 files, and does not enable any
production connector, live network transport, secret persistence, or automatic
adoption path. Issues `#30`, `#29`, `#31`, `#35`, and `#36` remain OPEN;
mock-only, default-OFF, and adoption-404 guards remain intact; and no IAMRouter
interface, compatibility, or deployment is claimed or verified.

## Pure boundary and exclusions

- **Zero live network or DNS:** `app/llm/security.py` imports only Python
  standard-library modules and never imports `socket`, `httpx`, `requests`,
  `urllib.request`, `os`, `fastapi`, `app.store`, `app.infra`, `app.agent_api`,
  or `app.jev`. Endpoint validation requires an explicitly injected resolver
  callable in unit tests.
- **Zero custom cryptography:** no cipher, KDF, MAC, or homegrown envelope
  implementation is introduced. `EnvelopeKmsPort` is a typed port for a future
  maintained authenticated-encryption / external KMS backend.
- **Zero secret persistence:** no database tables, files, environment dumps, or
  settings writes are added. Existing `app/agent_api.py` and `app/jev.py`
  behavior is unchanged and uncertified by this slice.
- **Local A1 preserved:** disabled, missing, revoked, unallowlisted, or
  callback-error A2 states fail closed with zero outbound calls while keeping
  local A1 operation intact.

## 1. Endpoint allowlist and SSRF validator

`EndpointRule`, `EndpointAllowlist`, `validate_resolved_ip`,
`ValidatedEndpoint.verify_peer_ip`, and `reject_redirect` enforce:

- **Canonical HTTPS allowlist:** default `https` only (`require_tls=True`),
  exact canonical lowercase hostname, exact port, exact canonical path set, and
  `trust_env=False` (rejecting environment proxy bypass).
- **URL smuggling rejection:** rejects userinfo/credentials in URL (`@`,
  username, password), query strings (`?`), fragments (`#`), backslashes,
  whitespace/control characters, non-canonical ports (`:0443`), path traversal
  (`..`, `//`, `%`-encoded segments), bracketed IP literals, and alternate IP
  encodings (decimal, octal, hex, shorthand IPv4).
- **Resolved IP blocking:** validates every IP returned by the injected resolver
  (mixed public + unsafe multi-record DNS fails closed). Always blocks loopback
  (`127.0.0.0/8`, `::1`), link-local (`169.254.0.0/16`, `fe80::/10`), cloud
  metadata (`169.254.169.254`, `169.254.170.2`, `100.100.100.200`,
  `fd00:ec2::254`), multicast, unspecified (`0.0.0.0`, `::`), reserved, CGNAT
  (`100.64.0.0/10`), documentation/benchmark ranges, IPv4-mapped IPv6
  (`::ffff:0:0/96`), deprecated IPv4-compatible (`::/96`), 6to4 (`2002::/16`),
  Teredo (`2001::/32`), NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), and
  private/RFC1918/ULA ranges by default.
- **Explicit private host binding (not blanket subnet opt-in):** operators may
  bind exact single-host RFC1918/ULA IPs via `approved_private_ips` on a
  specific `EndpointRule`. CIDR ranges, loopback, link-local, metadata,
  multicast, unspecified, and IPv4-mapped IPv6 addresses are rejected even if
  listed.
- **Rebinding and redirects:** `ValidatedEndpoint.verify_peer_ip` checks the
  connected peer IP against the validated resolution set; `reject_redirect`
  rejects all 3xx statuses and `Location` headers outright so credentials never
  cross origins.

### Pinned-IP HTTPS request contract (offline helper)

`send_pinned_https_request` implements the pure pinned-IP HTTPS request contract
over injected `socket_factory` and `tls_context_factory` collaborators (it never
imports `socket`/`ssl`/`http` and never opens a live connection itself):

- **Approved egress required:** it calls the supplied `EgressGate.authorize`
  once with the instance approval, workspace slot, and per-source consents, and
  refuses any request when a layer is missing, disabled, revoked, expired, or
  denied. Any missing, disabled, revoked, expired, or denied layer fails closed
  before resolver or socket use.
- **Single resolution, pinned connect:** the URL, port, and resolved IPs come
  from that single gate validation (one injected resolver call). The socket
  connects directly to the validated numeric resolved IP and never re-resolves
  the hostname, removing the DNS-rebinding TOCTOU window even if a later lookup
  would return a different address.
- **SNI and certificate verification preserved:** the original validated
  hostname is passed as TLS `server_hostname`; the injected TLS context must have
  `check_hostname=True`, `verify_mode=CERT_REQUIRED` (2), and minimum TLS
  version `TLSv1_2` or higher before any socket connect.
- **Explicit authority, redirects, bounds, scrubbing, and errors:** the HTTP
  `Host` header is set explicitly to the validated authority (including a
  non-443 port), caller-supplied `Host`/framing headers are rejected, all 3xx
  responses and `Location` headers fail closed without following, explicit
  connect/read timeouts and a maximum response byte cap are enforced, bytearray
  header values (bearer/API-key buffers) are scrubbed after request construction
  and on every exit path, and ordinary socket/TLS/timeout/parse `Exception`s are
  sanitized into detached fixed-code `SecurityError`s (`from None`, cleared
  context/cause) while `BaseException` subclasses propagate untouched.

Honest limit: the pinned-IP HTTPS contract is exercised only with deterministic
offline socket/TLS test doubles. Real CA bundle/trust-store provisioning and
verification, production socket/TLS runtime adapter wiring, and any connector
activation remain deferred and are not claimed.

## 2. Secret-custody envelope interface

`EnvelopeKmsPort`, `SecretCustodyService`, `WrappedSecretEnvelope`,
`SecretMetadata`, `BoundedPlaintext`, and redaction utilities enforce:

- **Pluggable KMS port:** typed `wrap`, `unwrap`, `rotate`, and `revoke`
  operations with authenticated associated data (`aad`) and zero custom crypto.
- **Co-location and key-ID validation:** `validate_custody_separation` rejects
  wrapping keys co-located with ciphertext (same store/host/path prefix or
  `app-db`, `app-env`, `local-file`, `same-db`, `.env`, `sqlite`, `inline`).
  `validate_key_id` rejects empty, short, repeated-character, placeholder/weak
  (`default`, `test`, `dev`, `local`, `changeme`, `placeholder`), and
  inline/env/file-prefixed key references.
- **Versioned metadata only:** `SecretMetadata` and `health_metadata` expose
  only `secret_id`, `key_id`, `version`, `present`, `rotated_at`, `revoked`,
  and `revoked_at` — never plaintext or ciphertext.
- **Bounded plaintext lifetime:** `BoundedPlaintext` owns a mutable `bytearray`
  accessible only inside its context manager and zero-fills + clears the buffer
  unconditionally on normal exit or any exception (including `BaseException`).
  `wrap_secret` also scrubs the caller's input `bytearray` in a `finally` block.
- **Rotation and revocation:** `rotate_secret` increments `version`, requires a
  distinct validated `new_key_id`, records `rotated_at`, validates the
  replacement envelope and completes the audit before committing supersession
  of the prior version, so a failed audit leaves the original usable for retry.
  `revoke_secret` marks the secret revoked. Superseded-version and
  revoked-secret replay checks use only the live `SecretCustodyService`
  instance's in-memory sets, so they fail closed for exactly that service
  lifetime (as exercised by the single-service test in
  `tests/test_llm_security.py`); cross-restart or restored-service revocation
  recovery belongs to the deferred backend persistence work.
- **Strict redaction:** `redact_text`, `redact_value`, `sanitize_health_output`,
  and `RedactingLogFilter` scrub Bearer/Basic/Token headers, URL userinfo,
  secret query parameters, sensitive mapping keys, token prefixes, and
  explicitly registered secrets across `repr`, `str`, dicts, logs, exceptions,
  and health outputs.

Honest limit: zero-filling a Python `bytearray` bounds plaintext lifetime at
the Python buffer level; CPython allocator arenas, OS swap, or immutable
`str`/`bytes` copies held outside `BoundedPlaintext` are not claimed to be
erased process-wide.

## 3. Multi-layer egress consent, slot gate, and audit contract

`ConnectorSlot`, `SlotState`, `InstanceDestinationApproval`,
`WorkspaceSlotConfig`, `SourceEgressConsent`, `EgressGate`, and `AuditRecord`
enforce:

- **Default DISABLED slots:** `chat_agent`, `wiki_extraction`, and
  `optional_embedding` all default to `SlotState.DISABLED`.
- **Three mandatory layers:** every egress decision requires:
  1. Active, non-revoked, non-expired `InstanceDestinationApproval` matching
     `approval_id`, `destination_url`, and allowed `slot`;
  2. Explicit `WorkspaceSlotConfig` with `state=SlotState.ENABLED`, non-revoked,
     matching `workspace_id`, `slot`, `destination_approval_id`, and `model_name`;
  3. Active, non-revoked, non-expired `SourceEgressConsent` with
     `explicit_confirmation='ALLOW_SOURCE_EGRESS'` matching every source UUID,
     exact revision, exact UTF-8 SHA-256, `workspace_id`, `slot`, `purpose`,
     `destination_approval_id`, `model_name`, and `policy_version`.
- **Fail-closed detached errors:** disabled, missing, expired, revoked,
  unallowlisted, or callback-error states perform zero outbound calls and raise
  a fresh fixed-code `SecurityError` with both `__context__` and `__cause__`
  explicitly cleared (`from None` + object-graph detachment), while
  `BaseException` subclasses (`KeyboardInterrupt`, `SystemExit`,
  `asyncio.CancelledError`) propagate untouched. These states emit a secret-free
  `AuditRecord` only when the injected clock and audit sink succeed; no audit
  record is guaranteed delivered when the clock or audit sink itself raises an
  exception, although the gate still fails closed with a detached fixed-code
  `SecurityError` and zero secrets leaked.
- **Local A1 preservation:** `evaluate_with_a1_fallback` guarantees zero A2
  invocations on any `SecurityError` while executing the local A1 fallback path.
- **Secret-free audit record:** `AuditRecord` validates fixed action/outcome/
  reason vocabularies and UUID-only source identifiers; note titles, note
  bodies, prompts, credentials, and raw provider errors cannot be attached.

## 4. Explicit provider dialect, capability, tokenizer, dimension, and Jev hook

`ProviderCapabilityProfile`, `validate_provider_contract`,
`validate_embedding_vector`, `validate_jev_choice_request`, and
`validate_jev_choice_response` enforce:

- **No implicit OpenAI-compatible parity:** rejects `assume_openai_parity=True`,
  `iamrouter_verified=True`, and generic/implicit dialect names
  (`openai-compatible`, `openai`, `responses`, `auto`, `default`, `iamrouter`).
- **Explicit slot/dialect/capability/tokenizer/dimension match:** verifies
  exact dialect per slot (`chat-completions-text-v1`, `embeddings-v1`, or
  `choice-index-v1`), exact capability subset per dialect, exact tokenizer
  fingerprint match, and exact embedding dimension match (rejecting missing or
  mismatched dimensions, `bool`, `NaN`, and `Inf` values, and rejecting
  embedding dimensions on text slots).
- **Preserved optional Jev `choice-index-v1` hook:** validates bounded request
  options (2..12 unique non-empty strings, <=180 chars, <=12000 UTF-8 bytes) and
  typed responses (`index`, exact `choice == options[index]`, optional finite
  `[0, 1]` probabilities), rejects chat-completion envelopes, and explicitly
  keeps `probabilities_calibrated=False`.

## Remaining `#30` blockers (not closed by this PR)

1. Production runtime activation of the pinned-IP HTTPS helper with real CA
   bundle/trust-store provisioning and verification, reviewed socket/TLS adapter
   wiring, and live endpoint enablement (the pure helper and offline tests exist;
   live connections and certificate trust provisioning remain deferred).
2. Maintained KMS/envelope-encryption backend selection, independent wrapping
   key operator custody, encrypted backup/restore, and isolated recovery proof
   (the `EnvelopeKmsPort` contract is pure/offline only).
3. Durable database/API integration for instance approvals, workspace slot
   settings, per-source consent lifecycle, durable budgets/rate limits, and
   policy-lock exposure barriers (coordinated with M3 settings UI ownership).
4. Official IAMRouter interface specification and verification evidence (none
   supplied; remains unverified).
5. Separately authorized synthetic runtime acceptance (never live notes or
   `rag.sanhouse.kr`) and independent exact-head security review.
