# C1 policy contention: issue 38

Base: fetched dev `97bf6cccf014afea7362346931dba44475e17496`.
This narrow fix is separate from issue 35 / PR37 generation work.

The retained M2 trace proves SQLSTATE55P03 at opt-in's exclusive policy lock;
the original response and specific lock holder were not retained. A later repeat
returned the intended403 and then timed out before a negative WSS handshake
response. No bypass or complete C1 pass is established by either observation.

Reproduce shared-holder contention in an isolated database, with no M2 runtime or
source changes. A non-owner preflight may deny before waiting for a mutation lock;
it is never a grant and the original final live checks/exclusive commit fence must
remain. Known lock/statement deadlines should produce a bounded sanitized busy
outcome, never success or a false acknowledgement. No forced unlock is permitted.

The WSS timeout was reported in client.handshake, before hello/DB authorization.
Application accept precedes session/reserve SQL, so the lock trace alone does not
diagnose that timeout. Case/proxy/ASGI timing evidence and a separate reproduction
are required; no weakened assertion or broad auth-safety claim is allowed.

Exact-head checks/CI and independent Code Reviewer COMMENT through PM remain
required. Mock/isolated DB work only until a separately granted runtime slot;
C1/Jev stay default-off and no merge/deployment/live operation is authorized.

## Narrow implementation and evidence

The pre-fix isolated shared-holder cases both raised raw55P03 after the existing
three-second lock deadline. Post-fix tests run the existing worker with controlled
projection latency and real private PostgreSQL locks (vectors/S3/graph remain
fixtures). Editor denial no longer waits for the exclusive mutation lock; owner
contention remains bounded and returns `storage_unavailable`. Known lock/statement
deadlines alone are translated; unexpected failures are not relabeled as success.

Opt-in repeats live authorization and owner checks under the original exclusive
gate, and the existing final session/permission check still immediately precedes
commit. Actual role/session revocation after preflight is rejected. Canonical
revision/history/CRDT state and S3 object count remain unchanged by denied/busy
requests; normal background indexing is allowed to finish independently.

Mock ASGI tests check origin rejection without a DB wait, storage-busy error/close
without source frames, pending-task accounting and lease cleanup. They are not TLS,
proxy, HTTP-upgrade or M2 handshake evidence. The first WSS timeout's variant and
specific scheduling/transport cause remain unknown; its original failure is not
overridden by these tests or the later isolated403 observation.
