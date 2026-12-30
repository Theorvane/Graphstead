"""Migration 42: private cover assets, staging state, quota fields and reporting events."""
from .workspace_migration import POLICY_LOCK


def migrate_v42(c):
    """Additive cover tables. Historical v16/v18/v40/v41 definitions stay untouched."""
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    c.execute("""
      CREATE TABLE IF NOT EXISTS cover_assets(
        id uuid PRIMARY KEY,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        creator_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
        request_id uuid NOT NULL,
        request_fingerprint text NOT NULL DEFAULT '',
        status text NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','staged','attached','deleting')),
        target_kind text NOT NULL
          CHECK(target_kind IN ('note','item','draft')),
        target_id uuid NOT NULL,
        collection_id uuid,
        provider text NOT NULL
          CHECK(provider IN ('curated','commons','pexels','unsplash')),
        source_id text NOT NULL DEFAULT '',
        title text NOT NULL DEFAULT '',
        creator_name text NOT NULL DEFAULT '',
        credit jsonb NOT NULL DEFAULT '{}'::jsonb
          CHECK(jsonb_typeof(credit)='object'),
        width int NOT NULL DEFAULT 0 CHECK(width>=0),
        height int NOT NULL DEFAULT 0 CHECK(height>=0),
        banner_len int NOT NULL DEFAULT 0 CHECK(banner_len>=0),
        card_len int NOT NULL DEFAULT 0 CHECK(card_len>=0),
        banner_sha256 text NOT NULL DEFAULT '',
        card_sha256 text NOT NULL DEFAULT '',
        reserved_bytes bigint NOT NULL DEFAULT 0 CHECK(reserved_bytes>=0),
        lease_expires timestamptz,
        selection_expires timestamptz,
        created timestamptz NOT NULL DEFAULT now(),
        updated timestamptz NOT NULL DEFAULT now(),
        staged_at timestamptz,
        attached_at timestamptz,
        last_referenced timestamptz,
        UNIQUE(workspace_id, creator_id, request_id)
      );
      CREATE INDEX IF NOT EXISTS cover_assets_ws_status
        ON cover_assets(workspace_id, status);
      CREATE INDEX IF NOT EXISTS cover_assets_cleanup
        ON cover_assets(status, lease_expires, last_referenced);
      CREATE INDEX IF NOT EXISTS cover_assets_target
        ON cover_assets(workspace_id, target_kind, target_id, collection_id);
      CREATE INDEX IF NOT EXISTS cover_assets_creator_status
        ON cover_assets(workspace_id, creator_id, status);
      CREATE TABLE IF NOT EXISTS cover_reporting_events(
        id uuid PRIMARY KEY,
        asset_id uuid NOT NULL REFERENCES cover_assets(id) ON DELETE CASCADE,
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        provider text NOT NULL,
        event_kind text NOT NULL,
        source_id text NOT NULL,
        status text NOT NULL DEFAULT 'pending'
          CHECK(status IN ('pending','delivered','failed')),
        attempts int NOT NULL DEFAULT 0 CHECK(attempts>=0),
        created timestamptz NOT NULL DEFAULT now(),
        updated timestamptz NOT NULL DEFAULT now(),
        delivered timestamptz,
        UNIQUE(asset_id, provider, event_kind)
      );
      CREATE INDEX IF NOT EXISTS cover_reporting_pending
        ON cover_reporting_events(status, created);
    """)
