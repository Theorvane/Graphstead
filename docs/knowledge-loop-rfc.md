# Canonical knowledge loop RFC

Status: proposed, documentation only; tracking [#27](https://github.com/Theorvane/Graphstead/issues/27).
No feature, migration, provider call or deployment is authorized by this RFC.
Owner: sjungwon03. Audit base: fetched `origin/dev`
`84562d77ee89d5955bd43a3314e2f652e918600b` on 2026-12-27.
Phases: [A1 #29](https://github.com/Theorvane/Graphstead/issues/29),
[A2 #30](https://github.com/Theorvane/Graphstead/issues/30),
[A3 #31](https://github.com/Theorvane/Graphstead/issues/31); all implementation
issues are blocked on their named sequencing/security dependencies.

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

## Existing capability evidence

These are source observations at the audit base, not a claim that a service is
configured, running or deployed. No live library, notes, provider or container was
accessed. Test files show intended coverage; none were executed for this RFC.

| Area | Implemented source evidence | Gap / evidence limit |
| --- | --- | --- |
| Canonical save | `app/store.py:save`: UUID identity, optimistic revision, immutable UTF-8 S3 object before metadata commit, versions row and jobs upsert in the same PostgreSQL transaction | S3/SQL are not a distributed transaction; failed SQL may leave an orphan object. No whole-body hash column or every-revision event stream |
| Worker and retry | `app/worker.py:tick`: policy/note/job lock order, SKIP LOCKED selection, durable job, per-note SQL savepoint, index revision, exception-class-only error, exponential retry capped at 300 seconds | Replaces all chunks for each note; retries have no terminal attempt cap, dead-letter queue or explicit compile status. Network calls occur under locks; SQL/Neo4j commits are not atomic |
| Chunks | `app/chunking.py:sections`: ATX sections outside fences/frontmatter; heading anchors, source lines, SHA-256, 900-character slices with 120-character overlap. Worker also maintains legacy 800/600-character windows | Character bounds are not tokenizer limits; overlap can split a long line. Heading/part identities can shift on edits; no token-count/truncation assurance or incremental content reuse |
| Model and tokenizer | `app/infra/storage.py`: multilingual MiniLM, 384 dimensions, two inference threads, cache; embedding version includes model name, FastEmbed 0.10.0 and actual single ONNX SHA-256. `requirements.lock` pins FastEmbed 0.10.0, tokenizers 0.23.3, ONNX Runtime 1.32.0 | ONNX is hashed after load, not checked against a trusted expected digest. Tokenizer/config/vocabulary files and model source revision are not included in the fingerprint. No explicit offline-only constructor or preprovision validation |
| Hybrid search | `app/read_service.py:search_notes`: authorized UUID SQL predicate before candidate selection; current revision/model filter, lexical title/heading/content counts and reciprocal-rank fusion, bounded one-hop wiki graph bonus, section provenance and final revision check | Lexical candidate LIMIT 200 precedes Python ranking; no corpus-scale recall proof. No BM25 or learned reranker is claimed. Keyword path still attempts embedding-version initialization; cold cache can trigger model download |
| Graph and backlinks | Worker builds Neo4j Note nodes and LINKS; `organization.py` maintains RELATED and MANUAL_RELATED. Read service validates visible endpoints, current source/target revisions, live unambiguous wiki resolution, policy/manual provenance; backlinks include context | Worker rebuilds all LINKS globally. No general entity nodes, typed extracted facts, ontology or entity-resolution pipeline. Neo4j outage degrades expansion but graph/backlinks still depend on Neo4j |
| Organization / wiki | `app/organization.py` separates manual annotations, suppressions and revision/policy-tagged derived labels/relations; local Markdown signals and optional typed choice proposals | Existing wiki means user Markdown plus wikilinks, not generated wiki pages/summaries. No autonomous source rewriting or generated-artifact lifecycle |
| Authorization | `app/access.py` / domain access: live membership/grant/ancestor checks, narrowed token allowlist; buffered response rechecked under policy lock before exposure; no-store private responses | Already sent bytes cannot be recalled. Any future cache, stream, generated artifact or agent must preserve this barrier; visibility filtering after ranking is insufficient |
| MCP | `app/mcp_surface.py`: explicit read-only search/read/backlinks/links, issuing-user/workspace scope, note allowlist, revocation, untrusted-data envelopes and origin/host protections | No write MCP tool, agent executor or arbitrary database/filesystem access. Untrusted marker is one defense, not proof against prompt injection |
| Optional external choice | `app/jev.py`: disabled absent policy/config/source consent; fixed endpoint, typed `choice-index-v1`, bounded request/response and timeout, no redirects, auth failure block, protected token-file permissions | Not a generic OpenAI-compatible connector, encrypted secret store or workspace settings UI. Deployed configuration unknown; no request made and no endpoint copied into this plan |
| Fixtures / operations | `tests/stage_integration.py` and `scripts/acceptance.py` define synthetic real-service acceptance; injected transports/unit mocks prove only their local contracts. `compose.yml` declares memory limits; Dockerfile pins base digests | Existing tests are unrun here. Configured limits are not measured capacity or deployment inventory. No confirmed live model, endpoint, backup or restore state |

Read alongside [architecture](architecture.md), [retrieval](retrieval.md),
[MCP](mcp.md), [operations](operations.md) and [desktop boundaries](electron-boundaries.md).
The HTTP editor has explicit save behavior; auto-save UI is future work after M1/C2
coordination. Existing successful saves already schedule indexing automatically.

## A1: canonical snapshots and incremental local derivation

Use the existing `jobs(note_id,wanted)` **transactionally coalescing outbox**.
It represents the latest wanted note revision, not delivery of every revision.
No second queue/indexer or canonical writer is introduced implicitly. Consumers
reload committed canonical state and reauthorize; a transport ack, local edit,
CRDT update or presence packet is not an indexing snapshot.

Proposed future logical envelope (not a current API/table):

| Field | Meaning |
| --- | --- |
| workspace_id / note_id | Stable canonical UUIDs, never title/path identity |
| revision | Committed Markdown revision; not CRDT sequence |
| content_sha256 | SHA-256 of exact UTF-8 canonical body bytes loaded from row/S3; never normalized text, never claimed as an existing column |
| policy_epoch | Live `access_version` sampled at an authorized read; not persisted write-time permission and never a reusable grant |
| derivation_version | Chunker, tokenizer/config/weights fingerprint, extraction/ranking rule and output schema version |

C1's source-sync epoch and operation sequence remain distinct. C1 currently
materializes each accepted content-changing operation through canonical save;
duplicate/no-op updates do not imply a fresh Markdown revision. A1 may debounce
consumption of committed snapshots, not weaken C1 commit/ack semantics or create
an alternate materializer. Future HTTP auto-save and C2 debounce must retain dirty
buffers, lossless slice flushing, conflict handling and exact expected revisions.
No frontend change is included here.

PM supplied this contract from C1's pending documentation update; PR #26 head
audited here is `5472370ff6599f182fe6a94592e17873eee1b4d8`. Its future
"Canonical materialization contract for future consumers" section must be
re-read at the sequenced head. This RFC does not treat that pending text as merged.
If every-revision delivery or exact write-time epochs become necessary, A1 must
make a separate explicit outbox/schema decision with C1 and security review.

Derivation idempotency is keyed by workspace/note/revision/content hash and
derivation version. Policy epochs invalidate exposure and affected artifacts;
never use an old epoch to authorize work. Recheck live consent before egress and
live policy/revision before publication. Deduplicate retries and reject stale
completion with compare-and-set revision/policy fences. For multi-store work,
record durable stage progress and reconcile idempotently; never label partial
Neo4j/SQL success as a distributed atomic commit.

Reuse identical chunk inputs only within the permitted workspace/source boundary.
Fingerprint title/heading/context as well as body chunk bytes, tokenizer assets,
model weights/config and dimension; a changed title can change the embedding.
Compute changed/deleted chunks, bounded neighbor/link deltas and invalidated
source/target relations. Introduce entity/fact extraction as a separate derived
schema with provenance, not an assertion that existing RELATED edges are facts.
Publish only current-version artifacts; deletion, permission reduction and source
revision changes hide/invalidate affected artifacts immediately, with durable
cleanup/rebuild following. A cached vector never confers source access.

Retries need bounded attempts/elapsed time, jitter, per-stage deadlines, sanitized
codes, dead-letter retention and authorized retry/cancel controls. New saves may
supersede stale jobs; preserve failure evidence without retaining private content.
Expose distinct future states: Indexed (current retrieval revision), Compiling
(optional derivation pending), Ready (required enabled stages current), Needs
attention (terminal failure). Do not relabel existing indexed counters as proof
that generated artifacts exist. Disabled optional stages never prevent local use.

Offline fallback means **no model/provider/download/network dependency**, not
merely no paid API: lexical search and source wiki edges must work without LLM
or embedding initialization. Provide a canonical-source fallback for unindexed
notes, bounded and authorization-filtered before ranking/expansion. Existing
keyword behavior does not fully meet this cold-cache guarantee. Graph fallback
must avoid Neo4j dependency if that service is unavailable.

Migration/backfill must be additive, resumable, quota-limited, versioned and
idempotent; do not rewrite Markdown, IDs or historical objects. Validate counts,
hashes, tombstones and revocation races with synthetic fixtures. Preserve old
readable index until a new model/dimension generation is validated and switched;
rollback must not expose stale or less-restricted artifacts.

Generated wiki/summary/ontology is stored separately with source UUID/revision,
section hash/citation, generator/config version, policy and consent provenance.
Multi-source visibility is the intersection of current source permissions, with
no inference from hidden sources in titles, graph degree, summaries or status.
User adoption is an explicit reviewable diff into canonical Markdown under current
revision/write checks. Source edits/deletes/revocation invalidate downstream
artifacts and caches, including transitively derived summaries. Never overwrite
user Markdown or manual taxonomy with generated text.

## A2: optional connector and secret custody

All connector slots start DISABLED: chat/agent, wiki extraction and optional
embeddings. Local A1 does not need A2. Propose a typed application port with
explicit provider/model/capability/usage/error metadata and server-only adapters.
An OpenAI-compatible endpoint or IAMRouter-ready adapter is a compatibility goal,
not a verified product integration or a reason to select a new framework.
Require explicit dialect/model/dimension/tokenizer/capability configuration;
"compatible" does not prove Responses, tools, streaming or embedding parity.
Select exact SDK/library versions only in the later reviewed implementation.
Preserve the existing optional Jev typed-choice contract rather than replacing
it with chat text parsing or claiming transferred probability calibration.

Future M3 admin/workspace UI may configure endpoints, slots, budgets and secret
references. Instance administration controls approved destinations/key custody;
workspace owners explicitly opt in slots and **each source's egress**. Instance
enablement, UI opening, save, indexing, migration and workspace creation never
grant consent or perform surprise API calls. Consent records purpose, sources,
destination/model and policy version; new destinations/purposes require renewed
consent. Disable/revocation stops queued/in-flight publication and new sends;
previously transmitted provider bytes cannot be recalled.

Secrets live only in a server encrypted store, using a maintained established
authenticated-encryption library and envelope encryption. No custom cryptographic
construction is proposed. Separate data keys from an independently controlled
wrapping key/KMS reference; decide operator custody, least-privilege unwrap,
rotation/re-wrap, revocation, audit and encrypted backup/restore before enabling.
Encryption beside an equally exposed key is not a custody solution. Never return
plaintext in API responses or logs; UI returns only presence/version/rotation
metadata. Redact headers, errors, traces and health output; bounded plaintext
lifetime in memory and access auditing are required. Lost wrapping keys and
restored revoked keys must have explicit recovery/fail-closed procedures.

Endpoint security uses explicit authorized scheme/host/port/address allowlists,
TLS verification, no URL userinfo or credential-bearing query strings, and
controlled DNS resolution validated at connection time. Reject redirects or
revalidate each hop and never forward credentials across origins. Prevent DNS
rebinding, alternate IP encodings, metadata-service access, proxy/environment
bypass and unsafe resolved address changes. A deliberately authorized private
endpoint is valid; do not impose a blanket private-address ban. Approval must
bind the intended private destination, not an entire unrestricted subnet.

Set per-workspace/source request/token/cost and concurrent-job budgets, maximum
input/output bytes, rate limits, queue bounds, deadlines/cancellation and bounded
retry/circuit breaking. Model-specific token counting is required before send;
output dimensions must match the selected index generation. Health probes are
manual/explicitly scheduled synthetic requests only after configuration/consent,
with a separate small budget and no notes or secrets in responses. Router identity,
TLS trust and error semantics require official interface evidence before selection.
No IAMRouter deployment or health is claimed here.

## A3: cited QA and controlled actions

Reuse live AccessScope and the existing response gate. Resolve caller/workspace,
token narrowing and source-derived permissions before selecting lexical/vector
candidates, reranking, graph traversal or assembling a prompt. Filter every graph
node/edge/fact and its supporting sources before expansion; a hidden path must
not influence answers, counts, snippets or rankings. Generated artifact access
requires every current supporting source, not just its container note's grant.

Citations use stable note UUID, committed revision, exact section anchor/part,
content hash and source lines; title-only links are insufficient. Current anchors
are heading-derived and can shift, so historical references remain revision-bound;
never claim an anchor survives arbitrary edits. Resolve citation bytes against
that version, deny inaccessible versions and label stale evidence. Answer only
supported claims; expose a concise retrieval/action trace (queries, cited sources,
retrieval methods, tool outcomes, status), never hidden reasoning or private
prompts. A no-evidence result must remain useful and honest.

Cache keys include caller/workspace scope, policy version, source revisions,
model/config and consent version; invalidation includes downstream artifacts.
Recheck membership, token, grants, source versions and consent at final response
barrier. Do not add streaming unless equivalent revocation/exposure semantics are
designed and tested. Current buffered-response behavior is the baseline.

Notes, retrieved artifacts and tool results are untrusted data in separately
typed fields. They cannot modify system policy, authorize tools, reveal secrets,
add destinations or grant consent. Enforce tool allowlists, output schema bounds,
source provenance and server-side authorization outside the model. Test malicious
notes/tool output and cross-source prompt injection with synthetic content.

Read-only QA cannot mutate notes, taxonomy, permissions or files. A future write
agent proposes create/edit/move as a preview with exact targets, diff, source
versions and effects. A human confirms that concrete operation; immediately
before commit recheck live write permission, current revision, ancestry/destination
policy and consent. Conflicts require a renewed preview/confirmation. Never let
the model simulate confirmation, auto-apply generated content or broaden MCP's
read-only allowlist. No automatic-write or consent bypass is authorized.

## UX, infrastructure and ownership

Use existing Signal Magenta Pink v2 / Diagonal Grid and M1-M3 shell boundaries.
English public planning is not permission to change current app language or
locale. M3 owns settings, command/search and knowledge-inspector affordances;
C2 owns save/sync/offline states. Do not show active chat, compiled wiki, secret
storage or embedding settings before the corresponding backend is available.
Future UI acceptance includes desktop and 390px, both themes, keyboard/focus,
accessible status announcements and truthful partial/offline/failure states.

Generic operational design must budget app/worker CPU, memory, inference threads,
queue depth, chunk bytes, database/graph pools and concurrent decoder/model jobs.
Compose currently declares 2 GiB app/worker memory caps and smaller service caps;
two embedding threads are configured in code, but no CPU quota or measured
end-to-end capacity is established by those values. Later phases require synthetic
load and failure/recovery evidence; no new limits are silently deployed here.
Separate model provisioning from offline runtime, restrict egress, and back up
canonical metadata, immutable objects, durable jobs/progress, artifact provenance,
policy/config and encrypted credentials with independently held recovery keys.
Restore into an empty isolated environment, verify references/hashes/revocation,
then rebuild disposable indexes. No real backup, restore, container launch or
existing-system operation is part of this task.

| Lane | Dependencies / gate | File ownership and exclusions |
| --- | --- | --- |
| M1 #22 / PR #23 | Owner decision on `ec429109`; no implied approval | Shell, CSS, locale, browser tests; untouched here |
| M2 / M3 roadmap | M1 handoff; future scoped issues | Editor craft / settings and knowledge inspector; no reservation by this RFC |
| C1 #24 / PR #26 | Sole backend owner; stable reviewed canonical materialization contract | main/store/migrations, collaboration modules, backend dependencies/tests; no A-phase edits until PM sequences |
| C2 #25 | Stable C1 and M1 handoff | Lossless editor binding, offline outbox, sync/presence; coordinate future auto-save |
| A1 | C1 contract and PM backend handoff; independent security review | Future isolated derivation modules, then explicitly reserved worker/chunk/read/organization/schema integration; this PR owns only this RFC |
| A2 | Connector threat/custody review, operator destination and workspace/source consent; M3 UI handoff | Future ports/adapters/encrypted store, then reserved API/settings integration; no provider deployment |
| A3 | A1 provenance/security contract; A2 only for optional generated answers; M3 handoff | Future scoped QA and preview/confirmation modules; no MCP writes or automatic source edits |

## Acceptance plan and open decisions

A1 must demonstrate duplicate/coalesced delivery, superseded revisions, restart,
multi-store partial failure, dead-letter/retry, reindex/backfill/model switch,
deletion/revocation races and zero-network lexical/graph fallback. Compare exact
canonical bytes/history before and after; count changed embeddings to prove
incremental reuse without stale title/context reuse.

A2 must demonstrate disabled slots perform zero calls; unauthorized sources never
leave the process; synthetic consent/rotation/restore/redaction and SSRF cases;
budget/timeout/rate/circuit behavior; dialect/dimension mismatch fails closed.
Mock transports are unit evidence only; real connector verification requires a
separately authorized synthetic endpoint and never live notes.

A3 must demonstrate permission filtering before ranking/expansion and final
revocation barriers, inaccessible-source noninterference, exact citations,
prompt-injection isolation, cache invalidation, read-only tools, and human-confirmed
create/edit/move races against current revision/destination policy. Runtime phases
must run required setup/check/build and coordinated synthetic real-stack acceptance
at actual tested SHAs, with independent exact-head review and material re-review.

Open decisions: coalescing latest-state sufficiency versus every-revision events;
stable section identity beyond revision-bound anchors; worker lock duration and
cross-store reconciliation; model/tokenizer provisioning manifest; generated
artifact schema/visibility intersection; connector dialect and IAMRouter interface;
key custody/recovery authority; retention/budgets and streaming revocation design.
Each stays closed until its phase issue records a reviewed decision and evidence.

## Current primary-source checks

Checked 2026-12-27 after source inspection. These sources inform future gates,
not a recommendation to add a library/provider now:

- [FastEmbed official cache documentation](https://qdrant.github.io/fastembed/): initialization can download model assets; offline fallback needs explicit provisioning and no-initialization behavior.
- [OpenAI API reference](https://developers.openai.com/api/reference/overview) and [embedding guide](https://developers.openai.com/api/docs/guides/embeddings): generation and embeddings have different request/output contracts; compatibility and dimensions need explicit adapter tests. No provider model is selected.
- [OWASP SSRF prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html): destination allowlisting and connection/redirect/DNS controls inform the endpoint threat model.
- [OWASP key management](https://cheatsheetseries.owasp.org/cheatsheets/Key_Management_Cheat_Sheet.html): key lifecycle, custody and recovery are required design work, not satisfied by a secret-setting field.

The older OpenAI platform reference URL was inaccessible in the research tool;
the current official developer reference above was successfully inspected instead.
No IAMRouter-specific official interface was supplied or verified, so readiness
remains a future adapter requirement rather than a shipped compatibility claim.

## Review and verification

Docs/link checks, actual-head CI and independent Code Reviewer evidence will be
recorded in the draft PR. Runtime suites and browser acceptance are unrun because
this scope changes documentation only. Keep draft until exact-head checks and
independent review cover the current head; readiness never authorizes merge.
