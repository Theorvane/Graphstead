# A1 implementation contract

Issue #29; base `b8e70674b64cd74b635814a6624cd1deba90c220` includes C1 #26
and RFC #28. The owner-authorized backend handoff follows those merges.

The existing `jobs(note_id,wanted)` transaction is the only scheduling boundary.
It promises latest-state convergence, not delivery of every revision. HTTP saves
and experimental C1 materialization retain their canonical commit/ack behavior.
CRDT epoch/sequence are not Markdown revision or live access version.

This change targets bounded retry/dead-letter and scoped status/control,
exact-byte canonical snapshot fences, incremental embedding reuse and local
source lexical/wiki fallback. Separate derived artifact provenance is a schema
foundation; generated wiki, ontology, entity extraction and summaries are not
claimed. No frontend, provider, connector, production enablement or deployment
is included. C1 remains experimental and disabled by default.

Required evidence includes unit/source checks, strict/Biome/build/Markdown,
real-service queue/restart/permission races and exact-head independent review.
Real-stack acceptance requires the PM's shared-slot reservation. M2 owns UI;
backend states must not be rendered as a new status pill in this change.

Remaining issue criteria and verification limits will be recorded explicitly in
the PR; a scaffold or mocked test is not real persistence acceptance.
