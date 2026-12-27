# M2 / A1 integration evidence

Historical run at dev97: the failures below remain retained. See the [later approved-PR39 integration](block-editor-m2-pr39-integration.md) for fresh integrated C1/M2 pass evidence and its limits; it does not establish the original timeout's cause.

PR [#33](https://github.com/Theorvane/Graphstead/pull/33) remains draft. M2 checks passed, but **C1 integration is NOT PASS**. Backend [issue #38](https://github.com/Theorvane/Graphstead/issues/38) and a separate negative WSS handshake timeout remain unresolved. Overall readiness is held; no approval, merge or deployment is authorized.

## Source mapping

Fetched `dev` `97bf6cccf014afea7362346931dba44475e17496` was merged into the feature branch at `026b3ddfee9c72528331d21c8430969ad44e5031`, without conflicts or hand adaptation. No PR #39 changes were imported. The fresh runtime used that merge. Later commits change only test controllers and documentation; final-head executable equality and all three actual `pull_request` CI URLs are recorded in the PR.

The frontend tree remains `2e3dee552a341b0330b81d160a7371d782d0b094`, static tree `841fc69569147c639297f54bc590495e1c667786`, and owner-policy blob `0046db62ed70b85035dc313c2ce67449c765d9b4`, identical to independently reviewed M2 `d54e991515006325e4601f71dc4bf1b468b55d9f`. Geometry, English/Korean behavior and the 12-character policy are unchanged. The backend tree `09ea4808e2e09ce1b4c2281a57987debd4df416a` and acceptance harness blob `6cc2259cdca0d22fa88047e4e520f4eee284db41` equal fetched dev. There are no backend or shared-harness edits in this follow-up.

## Fresh positive evidence

At application `026b3dd`, strict checks, Biome and build passed. All 60 Python tests passed with private Unix-socket PostgreSQL and no skips; injected vector/S3/graph adapters mean this unit run is not full-service evidence. The isolated editor passed 177 assertions.

The real local fixture passed services/MCP 51, API 29, workspace access 76 and owner setup 94: **250 assertions**. The overall acceptance command subsequently failed in C1; this is not a whole-harness pass.

The M2 controller `1cf6801f8fec08b7dae633524e869da55c323f98`, with an application tree equal to the runtime, passed **147** matrix/persistence assertions and **210** same-session language assertions. Code caret, intentional horizontal scrolling, table/checklist editing and exact BOM/CRLF/wiki Markdown save/reload passed. A synthetic A1 status read reached canonical revision 1, matching the body digest, with derived enrichment disabled. All 78 contrast samples passed: text minimum 6.01:1 and control/focus minimum 4.21:1; browser console was empty.

The first reconciliation run stopped after 48 assertions on a GET 409; its response detail was not retained, so its cause is unassigned. Controller `a36da8718189c12ce9e4560403dae2b080b8c193` then passed **83** editor/reconciliation assertions. It recorded two fresh authorized GET retries, only for the exact `Access changed; retry request` message, with a maximum of three retries. Mutations and unknown 409 responses remain failures. The C1 owner-denial assertion was not changed.

## Unresolved C1 evidence

### Retry-helper correction after round-two review

The [round-two integration COMMENT](https://github.com/Theorvane/Graphstead/pull/33#pullrequestreview-6520942248) found one P3: both acceptance helpers used a raw response substring match, broader than the exact-detail contract described above. Thus the historical two retries cannot be certified as exact JSON-detail matches from those reports alone. The test-only correction parses JSON and requires top-level `detail === "Access changed; retry request"`, GET/status 409 and fewer than three prior retries. No application/backend bytes change and no full-stack rerun is claimed.

`node --test tests/editor-api-retry.mjs` passes 34 focused tests against both actual helper functions: substring/prefix/suffix, malformed JSON, different/nested/array/null detail shapes, status and method negatives, exact positive and exhaustion. They assert request counts and retained original HTTP error messages. The regression is included in the existing frontend test entry. Same-reviewer P3 re-review remains pending; the C1 blockers below are unchanged.

The original unmodified C1 sequence failed `opt_in_requires_owner`, which requires 403. Its actual HTTP status/body and original session were not retained. A timestamped server exception at `2026-12-27T10:45:11.908Z` was `psycopg.errors.LockNotAvailable`, SQLSTATE `55P03`, acquiring the policy transaction lock in `collaboration_store.enable` before the admin check. This supports lock contention, but no at-event lock holder, transaction age or policy version was captured. It does not establish the original response or definitive cause. A separate fresh editor probe returning 403 does not replace this failure.

One diagnostic repeat preserved request order and the unchanged 403 assertion, but used new randomized actors rather than the original session. It observed the denial as 403, then timed out waiting for a negative WSS handshake response before sending hello. The exact negative variant and request headers/status at timeout were not retained. No causal connection to the policy lock is claimed. The complete C1 suite and restart/resume phase did not pass. No further blind runtime retries, broadened status acceptance or backend fixes were used.

## Visuals, fixture and cleanup

The run generated 16 desktop/mobile light/dark captures. These four fresh code views were manually inspected and published: [desktop light](assets/block-editor-m2/integration-a1/1440-light-code.png), [desktop dark](assets/block-editor-m2/integration-a1/1440-dark-code.png), [390px light](assets/block-editor-m2/integration-a1/390-light-code.png), [390px dark](assets/block-editor-m2/integration-a1/390-dark-code.png). Tools remain visible and long code clips inside its intentional scroller. The prior 20 reviewed images remain historical; their relevance rests on frontend/static byte equality, not new backend coverage.

The approved five-file public model fixture totaled 252,138,706 bytes at manifest revision `faf4aa4225822f3bc6376869cb1164e8e3feedd0`. Hashes/sizes were validated before and after use, and app/worker mounts were read-only. No weights entered Git/images, shared cache was changed, or provider inference was used. C1 was enabled only in this synthetic fixture; production remains default-off.

Receipt-owned cleanup left zero project containers, volumes and networks, removed the receipt root, staged/original private model cache and provision receipt, and left no owned browser profiles or bridge processes. The final database snapshot had zero advisory waiters, idle transactions or transaction age. The full-stack slot was explicitly released. Sanitized hashes and results are in [verification.json](assets/block-editor-m2/integration-a1/verification.json); private diagnostic context remains outside Git.

## Review and limits

The [independent COMMENT at d54e991](https://github.com/Theorvane/Graphstead/pull/33#pullrequestreview-6520695508) reported no actionable P1/P2/P3 findings. A same-reviewer integration COMMENT on the final source mapping and these blockers is pending; the owner readiness card remains held.

Rich callouts/toggles and unsupported Markdown remain source-only. Real OS IME, physical touch drag, screen-reader audio and cross-browser certification remain unrun. The earlier retained-M2 advisory wait/HTTP 504 is a distinct unexplained historical observation; neither this run nor nonrecurrence establishes its cause. Other backend resource/fanout fixes remain in separate lanes.
