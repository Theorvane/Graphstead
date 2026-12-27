# A2 connector foundation

Tracking: #55, parent #30 and the knowledge-loop RFC. This is an unintegrated,
mock-only typed contract slice, not production connector enablement.

Audit base: dev e58f058440d20ebdbf804ef7adcdca7a9a482129, merged PR48.
`app/agent_api.py` already owns Chat Completions settings, Fernet-backed keys,
connection probes, admission and outbound HTTP. This slice does not replace,
duplicate or certify that path. Existing configuration/behavior stays unchanged.

Own only new `app/llm/` modules, `tests/test_llm_contracts.py` and this document.
No composition, storage, migration, MCP, frontend, shared harness or dependency
changes. PR54 stays frozen while reviewed. Implementation/checks pending.

Real transports remain unavailable; only explicitly injected local fake HTTP is
accepted. No endpoint, model, SDK or IAMRouter interface is recommended/verified.
Default OFF, no constructor probes or surprise calls. Source data cannot grant
consent, execute actions, publish derived artifacts or change canonical Markdown.

Production gates remain open under #30: live consent integration, connection-time
DNS/TLS/address enforcement, independent KMS/envelope custody/rotation/recovery,
durable per-source budgets/rates/audit, official IAMRouter contract and separately
authorized synthetic runtime acceptance. No custom cryptography or secret storage
is introduced. Adoption remains deferred and unavailable.
