# M2 integration with approved C1 contention fix

Draft [PR #33](https://github.com/Theorvane/Graphstead/pull/33) cleanly merged fetched dev `e24db4f3056e9b22c9e98902abc511683a9c96f6` (approved PR #39) at `c284e0dd15cd93b8bbde2ad993fcc0826473ec58`. There were no conflicts, backend fix reimplementations or shared-harness adaptations. PR #41 was not merged or installed in the fixture. The final evidence-only head and exact-head CI are recorded in the PR.

## Source and local verification

The backend tree `0d273ae1bd20a4116e8bbfddcb72c48f446402fc` equals approved dev. The frontend tree `2e3dee552a341b0330b81d160a7371d782d0b094`, static tree `841fc69569147c639297f54bc590495e1c667786` and owner-policy blob `0046db62ed70b85035dc313c2ce67449c765d9b4` remain identical to reviewed M2. The acceptance harness blob remains `6cc2259cdca0d22fa88047e4e520f4eee284db41`. C1 production default-off and the 12-character owner policy are unchanged.

Strict TypeScript, Biome, build and frontend 51 tests passed. Initial `make check` passed with 17 database-dependent skips, then `GRAPHSTEAD_TEST_POSTGRES=1 make check` passed all **68 Python tests with no skips** using a new private Unix-socket PostgreSQL cluster, subsequently removed. That unit fixture injects vector/S3/graph adapters and is not full-service evidence. The isolated browser passed 177 assertions, including the actual editor navigation/caret guard regressions. The exact JSON-detail retry regression remains included in the frontend test entry.

## Fresh unobserved acceptance

One newly granted synthetic local project ran the unmodified standard harness at application `c284e0d`, with the approved five-file read-only model fixture. It passed services/MCP 51, API 29, access 76 and owner setup 94: **250 baseline checks**. It then passed **all 56 C1 checks**, including owner-required opt-in, seven named negative WSS cases, canonical persistence, live revocation, application restart, lost-ack replay, offline merge and worker/search/graph recovery. No observer or proxy diagnostic logging was installed; no baseline retry was used.

The seven report labels are origin, csrf, workspace, epoch, host, missing_origin and missing_protocol, each denied before source/ready content. These are standard-client outcomes, not a per-case HTTP/timing trace. The existing standard epoch-negative assertion checks denial rather than exact error code; any exact-code supplement is separately identified below rather than attributed to that baseline.

Fresh M2 matrix/persistence **147** and same-session language **210** passed at the same head. Exact BOM/frontmatter/CRLF/wiki neighbors survived real code, long-code, table and checklist editing/save/reload. Long code retained all columns and caret behavior inside its intended horizontal scroller. Canonical A1 status reached the saved revision with matching source digest and derived enrichment disabled.

Editor/reconciliation **83** passed, with one bounded GET retry requiring the exact parsed JSON detail `Access changed; retry request`; no API failures were reported. Matrix GET retries were zero. All 78 contrast samples passed (text minimum 6.01:1; control/focus minimum 4.21:1); captured console entries were empty.

## Targeted contention and exact-epoch supplements

The first HTTP contention probe stopped at login with **429**, before either dynamic case ran. That setup result is retained. No limiter record was removed or changed. After normal expiry, read-only budget evidence showed sufficient capacity; one cause-based probe retry used the unchanged public login path. It held its own synthetic shared policy transaction, then observed editor opt-in **403 `Workspace owner required` in 0.012 seconds**, and owner opt-in **409 `storage_unavailable` in 3.028 seconds**. Source/body, revision, version count and collaboration-document count were unchanged across denied/busy requests. The holder released normally; no forced unlock occurred. The 68-test private-PostgreSQL run separately covered revocation and bounded contention.

Using the same probe session after release, one additional unobserved epoch-negative connection received HTTP **101**, exact first frame `{"type":"error","code":"epoch_changed"}`, then close **1008**, with no source frames. This supplements the standard suite's broader denial assertion; it is not a duplicate seven-case diagnostic pass or proof about the original unknown timeout. The private client parent imposed a 20-second subprocess timeout; no PR #41 observer, test expectations or app modules were imported.

## Visual evidence

The run generated 16 captures. Four new code captures were manually inspected: [1440 light](assets/block-editor-m2/integration-pr39/1440-light-code.png), [1440 dark](assets/block-editor-m2/integration-pr39/1440-dark-code.png), [390 light](assets/block-editor-m2/integration-pr39/390-light-code.png), [390 dark](assets/block-editor-m2/integration-pr39/390-dark-code.png). Code controls remain visible and content clipping is internal to its scroller. Earlier captures retain their original source mapping.

## Fixture and cleanup

The five approved model files totaled 252,138,706 bytes at manifest revision `faf4aa4225822f3bc6376869cb1164e8e3feedd0`. Original/staged hashes matched during runtime, both app/worker mounts were read-only, and original hashes matched again after final tests. No weights entered Git/images, shared cache was changed or provider inference was used. Only this synthetic fixture enabled C1.

Receipt cleanup left zero project containers, volumes and networks. The receipt root, staged/original private model cache, provision receipt and temporary browser wrapper were removed. Owned browser profiles and bridge processes were zero; screenshots were preserved in ignored private evidence. Final database snapshot: zero lock waiters, idle transactions and transaction age. PM received explicit slot release before source-only reporting. [Sanitized verification and image hashes](assets/block-editor-m2/integration-pr39/verification.json) retain the exact-head mapping; raw diagnostic context remains outside Git.

## History and remaining gates

The [previous integration report](block-editor-m2-a1-integration.md) remains historical evidence: its C1 run failed, its original HTTP response/session/lock-holder correlation was missing, and a diagnostic repeat later timed out on an unknown negative WSS variant. This fresh pass does not recover those facts or establish the original timeout's cause. The earlier retained-M2 advisory wait/HTTP 504 remains a distinct unexplained observation. No passing diagnostic or PR #39 causal timeout claim is made.

Rich callouts/toggles and unsupported Markdown remain source-only. Real OS IME, physical touch drag, screen-reader audio and cross-browser certification remain unrun. Same-reviewer exact-head integration COMMENT remains required; draft status and owner readiness are held pending gates. This report authorizes no approval, merge, deployment or live operation.
