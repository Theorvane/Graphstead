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

## Upgrading to workspace access

Migrations 6 and 7 run automatically when the application starts. Before upgrading
an existing instance, stop writers, take a database backup and verify that it restores.

- Migration 6 adds users, workspaces, members, groups, note restrictions and token
  ownership. Existing notes, sessions and MCP tokens are assigned to the owner's
  private workspace, and all notes are queued for reindexing.
- Migration 7 removes title uniqueness, so notes may share a title.

Migrations are forward-only: there is no supported downgrade command, and older
application versions do not enforce the new boundaries. Never run an older version
against a migrated database. To go back, restore the pre-upgrade backup with the
matching application version; later changes are lost. The guarded rollback functions
in `app/workspace_migration.py` exist for tests and refuse duplicate titles, extra
users or workspaces, nesting and restrictions.

The owner login name is copied from `OWNER_USERNAME` when migration 6 runs. Changing
that variable afterwards does not rename the account. The owner password still comes
from `OWNER_PASSWORD_HASH_B64`.

## Credentials

Credential rotation helpers are `scripts/owner-password.py` and
`scripts/mcp-token.py`; run only in an explicitly authorized installation. Rotation
must invalidate old sessions/tokens and remove stale private access copies.
Never paste logs with credentials or configuration dumps into an issue.
