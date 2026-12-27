# A2 connector foundation

Tracking: #55, parent #30 and the knowledge-loop RFC. This is an unintegrated,
mock-only typed contract slice, not production connector enablement.

Audit base: dev e58f058440d20ebdbf804ef7adcdca7a9a482129, merged PR48.
`app/agent_api.py` already owns Chat Completions settings, Fernet-backed keys,
connection probes, admission and outbound HTTP. This slice does not replace,
duplicate or certify that path. Existing configuration/behavior stays unchanged.

Own only new `app/llm/` modules, `tests/test_llm_contracts.py` and this document.
No composition, storage, migration, MCP, frontend, shared harness or dependency
changes. PR54 stays frozen while reviewed.

Real transports remain unavailable; only explicitly injected local fake HTTP is
accepted. No endpoint, model, SDK or IAMRouter interface is recommended/verified.
Default OFF, no constructor probes or surprise calls. Source data cannot grant
consent, execute actions, publish derived artifacts or change canonical Markdown.

Production gates remain open under #30: live consent integration, connection-time
DNS/TLS/address enforcement, independent KMS/envelope custody/rotation/recovery,
durable per-source budgets/rates/audit, official IAMRouter contract and separately
authorized synthetic runtime acceptance. No custom cryptography or secret storage
is introduced. Adoption remains deferred and unavailable.

## Executable contract and limits

`contracts.py` defines immutable source UUID/revision/exact UTF-8 SHA-256 inputs,
workspace/purpose-bound requests, destination approval identity, explicit text-only
Chat Completions dialect/model/tokenizer fingerprint and consent snapshots.
Only text is supported: Responses, embeddings/dimensions, tools, function calls,
streaming generation and arbitrary provider parity are rejected, not emulated.
No entity extraction or calibrated Jev replacement is claimed.

`MockConnector` requires exactly `httpx.MockTransport` and a canonical HTTPS
`.invalid` destination, with an exact path and optional explicit 443/8443 port.
It refuses real destination names, IP literals, credentials/query/fragment URL
forms and default/real transport objects. `.invalid` is a synthetic-test boundary,
not a production private-address policy. A future real connector must support
explicitly approved private destinations with connection-time DNS/address/TLS
binding; this module neither resolves DNS nor certifies that enforcement.
An injected mock handler is trusted Python test code, not a sandbox preventing
that handler from independently doing I/O. The supplied tests do no such I/O.

Construction performs no probe, send or secret access. `enabled` defaults false.
Before mock send and before output return, the adapter checks exact consent
binding and expiry and awaits an injected live authorizer. The authorizer must
consult authoritative current membership/source permissions/revisions, destination
approval, workspace slot/source-purpose consent versions and budgets before any
future integration. Creating a `Consent` object is not authorization. No DB/API
integration or policy-lock exposure barrier exists here; do not wire this module
into a request route or infer runtime security from fixture callbacks.

Trusted policy is fixed in the adapter. Source text and the question are JSON
data inside one user message, never configurable message roles/system policy,
tools, endpoints or credentials. This encoding does not prove a model resists
prompt injection. Output is untrusted text, with no publication/action executor,
Markdown writer or automatic adoption. Returned tool calls/incomplete choices,
wrong models and malformed envelopes fail closed. Credentials are caller-owned,
used only in the fake request header and never persisted by the adapter; source
and question dataclass representations omit text. The public `complete` boundary
classifies internal failures, exits the original exception handler, drops its
own self/request/consent/credential references and constructs a fresh fixed-code
diagnostic. It detaches both `__context__` and `__cause__`, including an active
caller exception, so HTTPX request/response/header references and nested provider
or callback errors cannot escape through that exception graph. Validation error
translation also detaches its originating exception. This corrects review
6524454199; `raise ... from None` alone only hid the context from display.

Regression tests inspect actual cause/context objects, custom request attributes,
the public boundary's traceback locals, str/repr/formatted traceback and logger
output using fake secret-bearing HTTPX errors and nested causes. Auth/timeout/
transport/response classifications and cancellation/admission cleanup stay tested.
The private `_complete` implementation is not the diagnostic API; callers must
use `complete`. Cancellation remains a propagated `CancelledError`, not a fixed
connector error and not a credential/memory-redaction guarantee for cancellation
tracebacks. Arbitrary caller frames, retained original exceptions, transport
handlers and caller-owned input objects can still retain credentials/data.
Debuggers or loggers that capture arbitrary frame locals need their own policy;
this boundary does not promise whole-process or total traceback-local cleansing.
Python memory erasure is not claimed, and
test transports can retain requests; no real credentials belong in these tests.

Maximums are 64KiB serialized input, 32KiB returned HTTP bytes, 8192 counted input
tokens, 1024 counted output tokens, two concurrent calls and 16 cumulative
attempts per connector instance. Callers may choose smaller bounds. The injected
counter fingerprint must equal the configured tokenizer and noninteger/overbudget
counts deny; the test counter is synthetic, not a real tokenizer measurement.
Attempts remain spent on errors/cancellation. There is no waiting queue, retry,
redirect forwarding or decompression; saturation denies immediately. These are
instance-local bounds, not durable workspace/source cost or rate accounting.

Async work has a configurable <=30-second cooperative deadline (default five).
Cancellation propagates, closes the response and releases admission; timeout,
auth/quota/transport/format failures expose fixed codes only. Synchronous or
noncooperative injected handlers/counters cannot be forcibly killed by asyncio;
this is not native-process isolation, hard wall/CPU/memory enforcement or provider
capacity evidence. Fake handlers can allocate before returning a response, outside
the bounded adapter reader. Sent bytes cannot be recalled; a revoke/expiry/disable
after send discards output, without claiming an atomic production send/revoke gate.

## Evidence and remaining gates

Dedicated fake-HTTP unit cases cover default-off/no-call denial, exact binding and
expiry, strict configuration/hash/tokenizer checks, source-data separation,
revocation/disable after send, budgets, fixed errors, redirects/no retries, invalid
tools/incomplete responses, timeout/cancellation/backpressure and response closure.
All examples are synthetic; no model loaded, real endpoint called or runtime
fixture launched. Issue30 remains open and this foundation does not change or
certify existing PR48 settings/consent/custody. Independent exact-head review and
the deferred production gates above remain required; readiness never grants
approval, merge, enablement or deployment.
