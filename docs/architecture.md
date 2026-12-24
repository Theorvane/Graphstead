# Architecture and data boundaries

PostgreSQL stores current note metadata/body cache. Immutable Markdown revisions
are stored as separate S3-compatible objects. Durable jobs update pgvector chunks
and Neo4j links; index retries do not replace canonical bytes. Optimistic revision
checks prevent lost updates. Tombstones retain revision lineage.

Single-owner authentication uses Argon2id and random session tokens stored as
digests, with Secure/HttpOnly/SameSite cookies. Mutations require Origin and CSRF
checks. Markdown disables raw HTML and sanitizes rendered output; the preview
does not fetch external images. Imports are bounded UTF-8 Markdown/flat ZIP,
rejecting traversal and unsupported entries. Exports contain current Markdown.

Web/API, scoped read-only MCP, search, sections and graph use common server read
semantics. Authorization happens before ranking and exposure. External
classification is optional and default-off; no provider credentials are bundled.
Desktop design is a future boundary proposal, not shipped Electron packaging.

Dependency versions and container digests are pinned, not assurances of current
security. Review advisories and image licenses before deployment. This source
snapshot is not a penetration test or production capacity certification.
