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
