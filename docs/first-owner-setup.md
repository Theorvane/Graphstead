# First owner setup

Fresh installations may omit `OWNER_PASSWORD_HASH_B64`. Keep the installation on
a trusted private ingress until its intended owner completes setup over HTTPS:
the first visitor with access can claim an unconfigured installation. No default
password or public ongoing signup is provided.

The initial form asks for a username (1–64 ASCII letters, digits, dots,
underscores or hyphens, starting with a letter or digit), a password of at least
12 and at most 1024 characters, and confirmation. Passwords are hashed with the
existing Argon2id profile (64 MiB, three iterations, four lanes, 16-byte salt,
32-byte hash). Setup reuses the default private workspace and owner identity and
creates a normal authenticated session. The password is never written to an
access file or logged. Use a password manager; there is no password recovery UI.

`GET /api/setup/status` is read-only and returns exactly
`{ "enabled": boolean, "signup_enabled": boolean }` with status200 and
`Cache-Control: no-store`. These are public enrollment choices, not account,
workspace, session or credential metadata. While initial owner setup is open,
`signup_enabled` is always false; after closure it follows the admin signup
setting (default false). Issue #59 tracks exact contract acceptance and preserves
the earlier M3 failure whose actual response body/header were not logged.

## Setup contract acceptance (#59)

The staged harness requires status200, exactly `no-store`, and exactly the two
boolean fields at its fresh/legacy and all post-enrollment/latch status checks.
Missing/extra keys, numeric boolean substitutes, wrong state values, invalid JSON,
wrong HTTP status or caching fail. Failure output includes only fixed schema and
cache classifications, HTTP status and an expected-value match flag; raw response
bodies, unknown key names, headers and cookies are never printed by this helper.
The original M3 `boolean_only_no_store` failure remains undiagnosed at runtime:
the old one-key assertion disagrees with approved source, but its actual response
was not retained. New evidence must not be labeled as that missing response.

Static audit and dedicated test mapping:

| Harness stage | Retained checks and evidence |
| --- | --- |
| Fresh | Public schema/no-store and private notes denial; challenge/session cookie flags; malformed credential/JSON log redaction; Host/Origin/CSRF; 11-character rejection, confirmation mismatch and shared rate budgets; four parallel contenders/one winner; Argon2 profile, default owner membership and session; closed status, repeat denial, DB login; durable latch after credential deletion/reinitialization and SQL mutation guards |
| Legacy | Exact closed status; NULL placeholder and existing 11-character environment-password login; no bootstrap and durable closure after environment removal |
| Failed startup | Database/latch commit before optional S3 failure; retry without environment never reopens setup |
| Malformed state | Canonical PHC inner fields rejected before initialization and subprocess startup without echo; invalid input never opens/closes the wrong latch and existing closure persists |
| Signup states | Actual anonymous production ASGI status with real PostgreSQL: fresh setup hides a true stored signup setting; closed setup returns each false/true setting; status reads leave setup/auth/users/sessions/challenges/notes/revisions/jobs unchanged |

`tests/test_owner_setup_contract.py` executes the standalone harness's scenario
function itself, loading definitions without its database-creating entrypoint.
Production main routes, security middleware, policy boundary and setup SQL run
against a new private Unix-socket PostgreSQL cluster. SQL is real; vector columns
are text and the vector extension is skipped. Optional S3/Neo4j adapters are
injected, static-directory existence checking bypassed, and each isolated app gets
a fresh unused MCP lifecycle manager. These are explicit source-fixture limits,
not real pgvector/S3/Neo4j/MCP/TLS service acceptance. The independent top-level
real-service database-creation/cleanup orchestration and invalid-environment loop
remain unchanged; existing configuration tests cover those invalid formats.
No CSRF, origin, throttle, enrollment, authentication or privacy mechanism changes.
No new runtime stack or model call is authorized by these tests.
The same-origin setup form obtains a short-lived HttpOnly Secure SameSite=Strict
control cookie and CSRF challenge from `POST /api/setup/bootstrap`. Enrollment
requires exact Origin/Host and matching CSRF. Login and setup share a serialized
database rate budget of ten attempts per client IP per ten minutes; challenge
issuance has its own equal budget. Run behind the existing trusted proxy, which
overwrites `X-Real-IP`, and do not expose the internal app port directly.

A transaction under the access advisory lock rechecks the durable setup latch
and configured accounts, consumes the challenge, writes the owner hash and
membership, closes setup and creates the session atomically. Exactly one
concurrent request may win. Rejected validation or rolled-back enrollment does
not create an account. Once committed, the database latch cannot be reset,
deleted or truncated through normal SQL; credential deletion, disablement,
password clearing, restarts or a failed later request never reopen it. An absent
latch fails closed. A storage failure never grants enrollment or a session.

Existing environment installations remain compatible: a NULL-password legacy
owner row plus a valid `OWNER_PASSWORD_HASH_B64` is initialized and uses the
same environment login. Startup validates the entire strict Base64-encoded
Argon2id record using the existing profile before serving requests; an explicitly
empty, partial or malformed value stops startup rather than enabling setup.
Presence alone is never considered valid configuration. Once that installation
has booted successfully with this version, removing the environment hash does
not reopen setup. Database-backed accounts use their stored hash for login.
Any stored non-NULL credential conservatively closes setup, including disabled
or malformed credentials, so invalid credential data requires operator recovery.

Environment validation checks canonical inner salt/hash Base64 and uses the
existing Argon2 library to reject undecodable records before any ownership-state
transition. Authentication/setup request validation returns fixed errors without
raw JSON input, passwords or confirmation values, including malformed top-level
or nested bodies rejected by the framework before route admission.

Migration 8 adds the permanent latch and short-lived challenge table. Back up the
database before upgrading. Do not downgrade or remove migration state to recover
an account; restore a reviewed backup or use an explicit operator recovery plan.
The existing deployment/bootstrap scripts remain unchanged and still provision
environment credentials. To use web setup on a manually provisioned fresh stack,
omit the owner hash entirely rather than setting it to an empty string. This
document does not authorize deployment or changes to an existing installation.
