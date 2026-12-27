# Native child disappearance observation

Issue50 is test-only, based on fetched dev
`b76b37fabaadc8cf9ed1a1b6682b9b797cdf4f52`. PR42 remains frozen044a7ae9.
Original M3 failure: Knowledge run52131073705, PR44 headf386b0aa,99tests/one
ProcessLookupError at exists/read of the disappearing child's proc stat.

Read once and accept only ENOENT/FileNotFoundError or ESRCH/ProcessLookupError as
disappearance only when the exception filename identifies the expected target as
specified below. Permission/other I/O errors must propagate. Live states do not
satisfy termination; zombie acceptance matches the existing test. Parent kill,
wait/reap, bounded deadlines, child-death assertion and admission-slot reacquisition
remain mandatory. No production code, model, Docker or M3 CI rerun is involved.

Actual Linux resource/parent-death verification requires exact-head CI; local
macOS deterministic tests are not Linux enforcement evidence. Finite probes do
not certify general native/model load capacity.

The helper checks exception type AND matching errno; unusual mismatched subclass/
errno values also propagate, even with a matching filename. It parses state after the final parenthesized comm
field, so spaces/parentheses or Z in a name cannot masquerade as zombie state.
Malformed observations fail rather than imply exit.

Local checks:14focused methods/four explicit Linux-only skips on Mac; full105Python
tests/four same skips, strict/boundary/Markdown/C1interop/compile/whitespace and
format/lint/Biome/frontend build pass. Six deterministic methods cover missing
processes, unexpected errors, live/zombie states and malformed data. Actual Linux
parent-death/resource verification remains a separate exact-head CI gate; the
original M3 failure/run is unchanged.

## Exact filename/PID attribution rule

After review6522244510/discussion_r5067128980, accept disappearance only if all
conditions hold: matching exception subclass/errno; observed target is an absolute
`/proc/<positive ASCII decimal PID>/stat` with no leading-zero PID; exception
filename is a string exactly equal to `os.fspath(status)`. There is no resolve,
symlink/parent alias normalization or PID inference. Another PID/file, unrelated
path, bytes filename, absent filename or noncanonical target propagates the
original exception. The read remains single-shot with no existence precheck.

Absent filenames deliberately fail closed, including original-style read-time
ESRCH lacking filename. This is stricter than the review suggestion to preserve
that fallback, following the coordinator's explicit task. Such an unattributed
error may still fail CI; it is not silently relabelled as target disappearance
and no retry is added. Parent kill/wait/deadline/zombie/lease assertions remain.

Deterministic controls include exact-path positives, unrelated/another-PID/file/
alias/absent/bytes negatives, noncanonical-target rejection and other errnos even
with correct paths. Existing controls against exists/read race, broad OSError
swallowing, ignored errno, live-state acceptance, naive state parsing and malformed
state acceptance remain effective. New path controls reject ignored filename or
an absent-filename fallback.
All eight disposable controls were executed and rejected after verifying each
mutation actually changed the helper; this is deterministic test evidence, not
proof that an unattributed kernel error can be safely suppressed.
