# Native child disappearance observation

Issue50 is test-only, based on fetched dev
`b76b37fabaadc8cf9ed1a1b6682b9b797cdf4f52`. PR42 remains frozen044a7ae9.
Original M3 failure: Knowledge run52131073705, PR44 headf386b0aa,99tests/one
ProcessLookupError at exists/read of the disappearing child's proc stat.

Read once and accept only ENOENT/FileNotFoundError or ESRCH/ProcessLookupError as
disappearance. Permission/other I/O errors must propagate. Live states do not
satisfy termination; zombie acceptance matches the existing test. Parent kill,
wait/reap, bounded deadlines, child-death assertion and admission-slot reacquisition
remain mandatory. No production code, model, Docker or M3 CI rerun is involved.

Actual Linux resource/parent-death verification requires exact-head CI; local
macOS deterministic tests are not Linux enforcement evidence. Finite probes do
not certify general native/model load capacity.
