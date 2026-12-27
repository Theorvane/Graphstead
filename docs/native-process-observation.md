# Native child disappearance observation

Issue50 is test-only, originally based on fetcheddev
`b76b37fabaadc8cf9ed1a1b6682b9b797cdf4f52`. PR42 remains frozen044a7ae9.
No production, frontend/shared harness, model, Docker/full-stack or live changes.

## Current target-bound open/read contract

Validate an absolute `/proc/<positive ASCII decimal PID>/stat` target with no
leading-zero PID before opening it. No resolve, aliases or existence precheck.
Open that exact string once with read-only/close-on-exec/no-follow flags.

Open-phase FileNotFoundError/ENOENT or ProcessLookupError/ESRCH implies target
disappearance ONLY when its string filename exactly equals the canonical target.
Absent, unrelated, another-PID/file, bytes or alias filename propagates. Permission,
other errno and mismatched subclass/errno also propagate; no fd exists to close.

After successful open, perform one bounded64KiB os.read on that returned descriptor.
Read-phase ProcessLookupError/ESRCH with filenameNone is attributable to this fd,
so it means disappearance; a supplied string filename must still match the target.
Contradictory/bytes filenames and all other read errors, including ENOENT, propagate.
This is not blanket filename-less exception acceptance: the earlier successful
canonical open and use of that SAME fd establish provenance. A finally block closes
exactly once on success, disappearance and all read errors; close errors propagate.

State parsing occurs only after closure; comm spaces/parentheses/Z cannot masquerade
as zombie state. Malformed, oversized and decode-failed observations fail. Live
states do not satisfy termination; zombie acceptance is inherited, not a new init-
reaping claim. Parent kill/wait/reap,3s death deadline,5s parent wait, survived-child
failure, cleanup and two-slot reacquisition remain unchanged.

## Deterministic and Linux evidence boundaries

Mocks distinguish exact-target openENOENT from the real CPython-shaped
ProcessLookupError(errno.ESRCH) with filenameNone DURING the fd read. Positive,
negative and cleanup controls verify exact open path/flags, one read on the returned
fd, no read/close after failed open, one close after every read and propagated close
failures. Permission/othererrno/unrelated/anotherPID and live-state negatives remain.

A Linux-only probe opens and reads the actual proc-stat fd of this test process,
then injects the filename-less ESRCH into that read call and proves actual closure
via fstat/EBADF. It is fault injection after a real fd read, NOT a new natural
kernel ESRCH reproduction or native interposer. Existing Linux resource/parent-
death tests remain required separately. Local Mac skips are not Linux enforcement.

Current local checks:18focused methods/five explicit Linux-only skips (four native
resource tests plus real-proc-fd injection), full109Python/five same skips plus
strict/boundary/Markdown/C1interop/compile/whitespace and quality/frontend build.
Fourteen disposable unsafe mutations were actually changed/executed and rejected,
including restoring read_text, denying read-time filenameNone, blanket accepting it,
ignoring unrelated filename, wrong-fd reads, missing/double close and swallowed close
errors. Finite tests do not certify native/model capacity or all scheduling races.

## Preserved failure and review history

Original M3 Knowledge52131073705, PR44headf386b0aa:99tests/one read-time ESRCH after
exists/read. It remains failed and was never rerun by this task.

Round1 review6522244510 at0279a9d identified missing exception-filename attribution.
Head54fd1a2 rejected absent filenames per then-current coordinator instruction;
that rule was stricter than the reviewer fallback and left the original read-time
ESRCH gap. Round2 review6522304129/discussion_r5067182755 demonstrated CPython read
errors lack filename and requested fd-provenance attribution. The coordinator
superseded the blanket absent-filename restriction; this implementation follows
that strategy without relaxing open-phase attribution or unrelated-error handling.

Prior green finite CI did not prove that gap fixed. Previous54fd1a2 hostedmerge
f1f8c41040585f108864b09e85b0d1c22bff006e intofeed73b7 ran123tests, versus local105;
previous0279a9d merge0ccc2b26b3109b395d3975519469229fb6270e3d into59ade17e ran121
versus local103. New exact-head hosted merge evidence must be recorded separately.
Keep draft until same-reviewer COMMENT and current checks cover the material fix;
no author formal review, approval/merge/deploy or M3 readiness claim.
