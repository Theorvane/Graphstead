# Canonical knowledge loop RFC

Status: proposed, documentation only; tracking [#27](https://github.com/Theorvane/Graphstead/issues/27).
No feature, migration, provider call or deployment is authorized by this RFC.
Owner: sjungwon03. Audit base: fetched `origin/dev`
`84562d77ee89d5955bd43a3314e2f652e918600b` on 2026-12-27.

## Scope and integration gates

Extend existing canonical save, durable jobs, retrieval, graph and access policy.
Preserve exact user Markdown and manual annotations. A1 covers local incremental
derivation; A2 covers optional consented connectors; A3 covers cited QA and
human-confirmed actions. Implementation waits for PM sequencing after C1.

Related: [workspace roadmap #22](https://github.com/Theorvane/Graphstead/issues/22),
[M1 PR #23](https://github.com/Theorvane/Graphstead/pull/23),
[C1 #24](https://github.com/Theorvane/Graphstead/issues/24),
[C2 #25](https://github.com/Theorvane/Graphstead/issues/25),
[C1 RFC/PR #26](https://github.com/Theorvane/Graphstead/pull/26).
M1 head `ec429109` remains owner-decision pending and untouched. C1 owns shared
backend composition, persistence and migrations; this RFC does not reserve them.

## Audit scaffold

The completed audit will distinguish source behavior, test fixtures, configured
limits and unknown deployment state. The integration contract must distinguish
the existing coalescing jobs outbox from a proposed revision-event stream, and
live access policy from CRDT epoch/sequence. No second indexer or dual writer.

## Review and verification

Docs/link checks, actual-head CI and independent Code Reviewer evidence will be
recorded in the draft PR. Runtime suites and browser acceptance are unrun because
this scope changes documentation only. Keep draft until exact-head checks and
independent review cover the current head; readiness never authorizes merge.
