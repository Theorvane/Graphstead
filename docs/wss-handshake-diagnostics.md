# Bounded WebSocket handshake diagnosis

Issue #40 tracks the unresolved negative-handshake timeout independently of
PR #39. The original case and HTTP response were not retained. No resolved
timeout or authentication bypass is claimed.

Only three new diagnostic/test/documentation files belong to this work. App
source, M2 harness/configuration and PR #37/#39 are unchanged. Base dev:
`97bf6cccf014afea7362346931dba44475e17496`.

The isolated ASGI milestone labels origin, csrf, workspace, epoch, host,
missing-origin and missing-protocol. It records bounded monotonic/UTC events,
distinguishes pre-accept rejection from post-accept denial, and rejects unexpected
source frames. No cookies, tokens, bodies or source content enter receipts.

Real TCP/TLS/proxy evidence remains unrun and requires PM slot authorization.
A future single labelled pass must preserve its first failure, verified SSL
context and existing wire semantics. Timeout is inconclusive, not a denial.
Observation introduces scheduling overhead and cannot certify unobserved timing.

## Isolated milestone and limits

The observer wraps the real FastAPI WebSocket route's ASGI send path. Header
guards run unchanged; enabled-state, session validation, reserve/release and
gated error-send are controlled fixtures. Four header cases close 1008 before
accept; csrf, workspace and epoch fixtures accept then deny, with no snapshot
call and pending/lease cleanup assertions. This verifies route ordering under
simulated authorization failures, not real database authorization or TLS.

Five test methods cover seven labelled cases, first-timeout preservation,
unexpected source/ready/unknown-error frames (including a swallowed observer
exception), receipt redaction, and invalid case/deadline rejection. The ASGI
deadline is cooperative asyncio cancellation, not process/native cancellation;
it cannot bound a blocked event loop or uncooperative cleanup. A future real
client must independently bound connect, TLS and upgrade with an outer process
deadline. No standalone network client or TLS fixture is implemented yet.

Receipts contain case, layer, outcome, UTC and monotonic elapsed event metadata
only. Frame bodies are parsed transiently solely to reject every frame except
an exact error envelope with an allowlisted fixed code. No raw exception text
is retained. The observer is test-only and does not change authorization or
wire messages; interception adds synchronous parsing/timestamp overhead.

Before a PM-granted TLS run, report exact head and CI, use synthetic correlation
headers in an owned private fixture, and capture sanitized TCP/TLS/upgrade and
proxy status/timing evidence for one labelled pass. Preserve verified SSL and
the first failure. Do not repeat blindly or equate the PR #39 lock fix with a
handshake resolution. No actual original-case comparison is possible until the
missing original variant is identified.
