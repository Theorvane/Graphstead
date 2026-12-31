"""Migration 44: shared workspace note templates and 24-hour write receipts."""
from .workspace_migration import POLICY_LOCK


def migrate_v44(c):
    """Additive template tables; historical migrations and plugin rows stay untouched."""
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    c.execute("""
      CREATE TABLE IF NOT EXISTS note_templates(
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        id uuid NOT NULL,
        name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
        description text NOT NULL DEFAULT '' CHECK (char_length(description)<=500),
        title_pattern text NOT NULL DEFAULT '' CHECK (char_length(title_pattern)<=512),
        body text NOT NULL DEFAULT '' CHECK (octet_length(body)<=262144),
        icon text NOT NULL DEFAULT '' CHECK (char_length(icon)<=16),
        cover text NOT NULL DEFAULT '' CHECK (cover IN ('','gradient-slate',
          'gradient-dawn','gradient-ocean','gradient-forest','gradient-lavender',
          'gradient-mist','gradient-aurora','solid-sand','solid-blue','solid-moss','solid-plum')),
        properties jsonb NOT NULL DEFAULT '{}'::jsonb
          CHECK (jsonb_typeof(properties)='object' AND octet_length(properties::text)<=65536),
        rev bigint NOT NULL DEFAULT 1 CHECK (rev BETWEEN 1 AND 9007199254740991),
        created_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
        created timestamptz NOT NULL DEFAULT now(),
        updated timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(workspace_id,id)
      );
      CREATE INDEX IF NOT EXISTS note_templates_order
        ON note_templates(workspace_id,updated DESC,id);
      CREATE TABLE IF NOT EXISTS note_template_collections(
        workspace_id uuid NOT NULL,
        template_id uuid NOT NULL,
        collection_id uuid NOT NULL,
        PRIMARY KEY(workspace_id,template_id,collection_id),
        FOREIGN KEY(workspace_id,template_id)
          REFERENCES note_templates(workspace_id,id) ON DELETE CASCADE,
        FOREIGN KEY(workspace_id,collection_id)
          REFERENCES collections(workspace_id,id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS note_template_by_collection
        ON note_template_collections(workspace_id,collection_id,template_id);
      CREATE TABLE IF NOT EXISTS note_template_requests(
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
        request_id uuid NOT NULL,
        fingerprint bytea NOT NULL CHECK (octet_length(fingerprint)=32),
        result_id uuid NOT NULL,
        result_rev bigint NOT NULL CHECK (result_rev>0),
        created timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(workspace_id,user_id,request_id)
      );
      CREATE INDEX IF NOT EXISTS note_template_requests_time
        ON note_template_requests(workspace_id,created);
    """)
