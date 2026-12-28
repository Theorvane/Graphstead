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

Real TCP/TLS/proxy evidence requires PM slot authorization. The single labelled
pass below preserved verified SSL context and existing wire semantics. Timeout
is inconclusive, not a denial.
Observation introduces scheduling overhead and cannot certify unobserved timing.

## Isolated milestone and limits

The observer wraps the real FastAPI WebSocket route's ASGI send path. Header
guards run unchanged; enabled-state, session validation, reserve/release and
gated error-send are controlled fixtures. Four header cases close 1008 before
accept; csrf, workspace and epoch fixtures accept then deny, with no snapshot
call and pending/lease cleanup assertions. This verifies route ordering under
simulated authorization failures, not real database authorization or TLS.

Six test methods cover seven labelled cases, first-timeout preservation,
unexpected source/ready/unknown-error frames (including a swallowed observer
exception), receipt redaction, and invalid case/deadline rejection. The ASGI
assertions require exact ordered accept/error/close events, exact error codes
(`epoch_changed` for epoch, `unauthorized` for the simulated workspace denial),
and close 1008. A negative mutation replacing the epoch error with `unauthorized`
must fail those same assertions despite remaining an allowlisted denial.
The ASGI deadline is cooperative asyncio cancellation, not process/native cancellation;
it cannot bound a blocked event loop or uncooperative cleanup. A future real
client must independently bound connect, TLS and upgrade with an outer process
deadline. The private fixture client below was not added to the shared harness.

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

## Single real TLS diagnostic pass

On 2026-12-27, after all three actual pull-request CI jobs passed at test head
`625357e6aee997b8e26a7e076ce0e72d21225ee3`, PM granted one fixture slot.
An immediate capacity check found zero containers/volumes and 18 GiB available.
The fresh local fixture ran application dev
`97bf6cccf014afea7362346931dba44475e17496`, without unmerged PR #37/#39 code.
The image's sorted relative-path/content SHA-256 over all app Python files
matched the exact dev archive:
`159484d605cb13f7854209f178cf36f09904256924f5e8ea64398611b8e47637`.

Private fixture-only ASGI interception and proxy case/status/upstream timing
logging preserved app modules and wire authentication. Synthetic owner session,
note/epoch and a nonexistent workspace were created against real PostgreSQL/S3;
CSRF and epoch were varied only in their labelled cases. There were no mocked
session/store checks in this pass. Each of eight cases ran once in a child:
TCP timeout 3 seconds, verified TLS/upgrade open timeout 6 seconds, frame receive
timeout 3 seconds, close timeout 1 second, and an outer 20-second subprocess
watchdog that kills/reaps the child on expiry. The same verified SSL context was
used with a timing wrapper around its existing `wrap_socket` method.

| Case | Proxy HTTP | ASGI observation | Client duration ms |
| --- | --- | --- | ---: |
| origin | 403 | close 1008 before accept | 4.080 |
| csrf | 101 | accept, close 1008 | 7.910 |
| workspace | 101 | accept, close 1008 | 13.376 |
| epoch | 101 | accept, error `epoch_changed`, close 1008 | 14.316 |
| host | 403 | close 1008 before accept | 3.580 |
| missing-origin | 403 | close 1008 before accept | 3.614 |
| missing-protocol | 403 | close 1008 before accept | 3.595 |
| positive | 101 | accept, snapshot, ready | 102.488 |

Client TCP/TLS/upgrade/first-frame events and ASGI before/after-send events had
UTC and monotonic timestamps, correlated by fixed synthetic case headers. Proxy
upstream header times were 0–2 ms. All negative cases had no source/ready frame;
all verified SSL settings remained enabled. Synthetic lease count was zero
before teardown. This is one observed pass, not a timing distribution.

The first fixture setup failure was preserved: the new private observer file
was unreadable by the non-root image user; the proxy consequently had no app
upstream and readiness timed out. Its mode/module launch command were corrected
only in the disposable fixture before any labelled case ran. No labelled case
failed and none was retried. The initial readiness failure is not a product
handshake finding.

Limitations: no worker was launched, no model was fetched, and no load/stress or
unobserved control was run. Interception adds synchronous parsing/timestamp
overhead; it is not assumed timing-neutral. These outcomes do not resolve the
original unknown variant, reproduce its request order/contention, or prove that
PR #39 fixes a WebSocket timeout. No new production fix is supported by this
pass. The isolated asyncio deadline is still cooperative, unlike the separate
client subprocess watchdog.

This historical diagnostic is not a blanket C1 PASS and does not establish M2
global readiness. At the time, those gates remained held for authorized PR #39
integration and exact integrated WebSocket acceptance. PR #39 is now merged in
dev `e24db4f3056e9b22c9e98902abc511683a9c96f6`, but the pass above used older
dev `97bf6cccf014afea7362346931dba44475e17496`: it is not new integrated proof.
M2 readiness still requires evidence from its actual integrated application head;
neither these test-only corrections nor the historical diagnostic supply it.

Fixture observer SHA-256:
`51bb7de679a36adf561ff3088b76673911ab0045601cb6bf0932129f8abe46fe`;
fixture client SHA-256:
`4335f1a5ec2e1a6d4381a2b60e266a551bcd72cf69d768bc001a7c6bde9983cf`.
Private scripts and sanitized metadata receipts were retained outside Git for
review; no fixture credentials, paths or content are published here.

Cleanup verified zero project containers, volumes and networks; receipt root
and source archive removed; client processes exited and launcher reaped. No
model cache, browser profile or bridge was used. PM received explicit slot
release before source-only reporting. No existing system was changed.
