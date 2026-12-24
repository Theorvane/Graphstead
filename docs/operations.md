# Operator responsibilities

Keep deployment inventory, endpoints, install paths, backup destinations, schedules,
retention, credential locations and incident/recovery records in private operator
documentation. The public source contains no operational history or live targets.

For a new installation, define application-consistent encrypted backups of
canonical metadata, immutable objects, required configuration and credentials.
Use an independently protected copy and verify restoration in an isolated empty
environment before relying on backups. Example backup destination:
`/secure-backups/graphstead-example/UNIQUE-ID`.

Never delete live volumes, overwrite an active database, downgrade data formats,
restore revoked credentials into exposure, or restart an existing system without
explicit authorization and a reviewed rollback plan. Source rollback is distinct
from data rollback. A local disposable acceptance run does not verify a real
installation's disaster recovery. No backup automation or production recovery
commands are distributed in this snapshot.

Credential rotation helpers are `scripts/owner-password.py` and
`scripts/mcp-token.py`; run only in an explicitly authorized installation. Rotation
must invalidate old sessions/tokens and remove stale private access copies.
Never paste logs with credentials or configuration dumps into an issue.
