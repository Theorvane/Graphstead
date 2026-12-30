# Architecture and data boundaries

PostgreSQL stores current note metadata/body cache. Immutable Markdown revisions
are stored as separate S3-compatible objects. Durable jobs update pgvector chunks
and Neo4j links; index retries do not replace canonical bytes. Optimistic revision
checks prevent lost updates. Tombstones retain revision lineage.

Authentication uses Argon2id and random session tokens stored as
digests, with Secure/HttpOnly/SameSite cookies. Mutations require Origin and CSRF
checks. Markdown disables raw HTML and sanitizes rendered output; the preview
does not fetch external images. Imports are bounded UTF-8 Markdown/flat ZIP,
rejecting traversal and unsupported entries. Exports contain current Markdown.

Web/API, scoped read-only MCP, search, sections and graph use common server read
semantics. Authorization happens before ranking and exposure. External
classification is optional and default-off; no provider credentials are bundled.
Desktop design is a future boundary proposal, not shipped Electron packaging.

## Workspace access

Access is denied by default. Every read resolves live membership, group and note
grants; a role alone does not open a restricted note, except that workspace owners
can read all notes in their own workspace. Restrictions intersect down the parent
chain, so a child grant cannot reopen a restricted parent. Editors may write the
notes they can read; viewers are read-only.

Requests select a workspace with the `X-Workspace-ID` header and otherwise use the
default workspace. The web client always uses the default one. Workspace owners use
`/api/workspace/*` for members and groups, and `/api/notes/{id}/permissions` for
restrictions. New accounts receive a generated `member-…` login name. Automatic
organization and external classification settings are instance-wide and remain with
the original owner; additional workspaces do not inherit classification consent.

API and MCP responses are buffered and rechecked against a policy version before
they are sent. A change during a request returns `409 Access changed; retry request`.
Bytes already sent cannot be recalled. The single exception is `POST /api/agent/run`
with the exact single `Accept: application/x-ndjson` value: `PolicyBoundary` issues a
private capability, consumes only the typed `AgentRunStream` plus its empty 200 NDJSON
placeholder, preserves the final security headers and delegates to one writer. Before
every frame the writer serializes the immutable candidate, rechecks identity, session
expiry, config, graph/source authorization and deletion markers in a fresh short
transaction under the shared `POLICY_LOCK`, closes the connection, then hands bytes to
a 5 second-bounded outer send. No database connection or advisory lock is held across
provider calls, queue waits, backpressure or stream lifetime. Idle frames recheck every
second with a gated heartbeat after 15 seconds of quiet; a denial or transport failure
atomically stops publisher/producer work and emits one canonical error when writable.
There remains an unavoidable interval between releasing the lock and network delivery;
bytes already handed off cannot be recalled against a later revocation.

Note identity is its UUID, so titles may repeat. `[[Title]]` resolves only when
exactly one visible note matches; `[[id:UUID|Label]]` is always exact. Missing,
hidden and ambiguous titles look the same in previews. Following an unresolved title
in the web client prepares a new unsaved note, unless a visible note already has
that title. An unresolved ID opens nothing.

Dependency versions and container digests are pinned, not assurances of current
security. Review advisories and image licenses before deployment. This source
snapshot is not a penetration test or production capacity certification.
