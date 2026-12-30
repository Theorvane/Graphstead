"""Additive, sequenced migrations. Legacy chunks remain usable for rollback."""
def migrate(c):
    c.execute('SELECT pg_advisory_xact_lock(1733,1)')
    c.execute('CREATE TABLE IF NOT EXISTS schema_migrations(version int PRIMARY KEY,applied timestamptz NOT NULL DEFAULT now())')
    done={r['version'] for r in c.execute('SELECT version FROM schema_migrations')}
    if 1 not in done:
        c.execute('''CREATE TABLE IF NOT EXISTS mcp_tokens(id uuid PRIMARY KEY,label text NOT NULL,token_hash text UNIQUE NOT NULL,note_ids uuid[] NOT NULL,scopes text[] NOT NULL,expires timestamptz NOT NULL,revoked boolean NOT NULL DEFAULT false,created timestamptz NOT NULL DEFAULT now())''')
        c.execute('INSERT INTO schema_migrations(version) VALUES(1)')
    if 2 not in done:
        c.execute('''CREATE TABLE IF NOT EXISTS retrieval_chunks(
          note_id uuid REFERENCES notes(id),part int,rev bigint NOT NULL,anchor text NOT NULL,
          heading text NOT NULL,start_line int NOT NULL,end_line int NOT NULL,content text NOT NULL,
          content_hash text NOT NULL,citation_id text NOT NULL UNIQUE,model_version text NOT NULL,
          embedding vector(384) NOT NULL,PRIMARY KEY(note_id,part));
          CREATE INDEX IF NOT EXISTS retrieval_text ON retrieval_chunks USING gin(content gin_trgm_ops);
          CREATE INDEX IF NOT EXISTS retrieval_version ON retrieval_chunks(note_id,rev,model_version);''')
        c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL')
        c.execute('INSERT INTO schema_migrations(version) VALUES(2)')
    if 3 not in done:
        c.execute('''ALTER TABLE notes ADD COLUMN IF NOT EXISTS source_id text NOT NULL DEFAULT 'local-wiki';
          CREATE TABLE IF NOT EXISTS organization_settings(id int PRIMARY KEY CHECK(id=1),enabled boolean NOT NULL DEFAULT false,rev bigint NOT NULL DEFAULT 1);
          INSERT INTO organization_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
          CREATE TABLE IF NOT EXISTS manual_annotations(note_id uuid PRIMARY KEY REFERENCES notes(id),tags text[] NOT NULL DEFAULT '{}',categories text[] NOT NULL DEFAULT '{}',related uuid[] NOT NULL DEFAULT '{}',suppressions jsonb NOT NULL DEFAULT '{}',rev bigint NOT NULL DEFAULT 1);
          CREATE TABLE IF NOT EXISTS derived_annotations(note_id uuid PRIMARY KEY REFERENCES notes(id),source_rev bigint NOT NULL,policy_rev bigint NOT NULL,provider text NOT NULL,rule_version text NOT NULL,tags text[] NOT NULL,categories text[] NOT NULL);
          CREATE TABLE IF NOT EXISTS derived_relations(source uuid REFERENCES notes(id),target uuid REFERENCES notes(id),source_rev bigint NOT NULL,target_rev bigint NOT NULL,policy_rev bigint NOT NULL,provider text NOT NULL,rule_version text NOT NULL,PRIMARY KEY(source,target));
          CREATE TABLE IF NOT EXISTS source_egress(source_id text PRIMARY KEY,enabled boolean NOT NULL DEFAULT false,rev bigint NOT NULL DEFAULT 1);
          INSERT INTO source_egress(source_id) VALUES('local-wiki') ON CONFLICT DO NOTHING;''')
        c.execute('INSERT INTO schema_migrations(version) VALUES(3)')
    if 4 not in done:
        c.execute('''CREATE TABLE IF NOT EXISTS jev_settings(id int PRIMARY KEY CHECK(id=1),enabled boolean NOT NULL DEFAULT false,blocked boolean NOT NULL DEFAULT false,rev bigint NOT NULL DEFAULT 1);
          INSERT INTO jev_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
          ALTER TABLE derived_annotations ADD COLUMN IF NOT EXISTS provenance jsonb NOT NULL DEFAULT '{}';
          ALTER TABLE derived_relations ADD COLUMN IF NOT EXISTS provenance jsonb NOT NULL DEFAULT '{}';''')
        c.execute('INSERT INTO schema_migrations(version) VALUES(4)')
    if 5 not in done:
        c.execute('''ALTER TABLE derived_annotations ADD COLUMN IF NOT EXISTS applied timestamptz NOT NULL DEFAULT now();
          ALTER TABLE derived_relations ADD COLUMN IF NOT EXISTS applied timestamptz NOT NULL DEFAULT now();
          ALTER TABLE manual_annotations ADD COLUMN IF NOT EXISTS updated timestamptz NOT NULL DEFAULT now();''')
        c.execute('INSERT INTO schema_migrations(version) VALUES(5)')
    if 6 not in done:
        from .workspace_migration import migrate_workspaces
        migrate_workspaces(c)
        c.execute('INSERT INTO schema_migrations(version) VALUES(6)')
    if 7 not in done:
        from .workspace_migration import migrate_note_identity
        migrate_note_identity(c)
        c.execute('INSERT INTO schema_migrations(version) VALUES(7)')
    if 8 not in done:
        from .owner_setup import migrate_owner_setup
        migrate_owner_setup(c)
        c.execute('INSERT INTO schema_migrations(version) VALUES(8)')
    if 9 not in done:
        from .collaboration_migration import migrate as migrate_collaboration
        migrate_collaboration(c)
        c.execute('INSERT INTO schema_migrations(version) VALUES(9)')
    if 10 not in done:
        from .knowledge_migration import migrate as migrate_knowledge
        migrate_knowledge(c)
        c.execute('INSERT INTO schema_migrations(version) VALUES(10)')
    # Earlier workspace previews used version 11 for sharing instead of indexes.
    if 17 not in done:
        if not c.execute("SELECT to_regclass('index_generations') AS present").fetchone()['present']:
            from .index_generations import migrate as migrate_generations
            migrate_generations(c)
        if 11 not in done:
            c.execute('INSERT INTO schema_migrations(version) VALUES(11)')
        from .auth_settings import migrate_auth_and_sharing
        migrate_auth_and_sharing(c)
        c.execute('INSERT INTO schema_migrations(version) VALUES(17)')
    # Version 12 belongs to artifacts on dev. Older workspace previews
    # recorded 12 for note appearance, without creating artifact tables.
    if 12 not in done or 18 not in done:
        if not c.execute("SELECT to_regclass('artifact_identifiers') AS present").fetchone()['present']:
            from .artifact_migration import migrate as migrate_artifacts
            migrate_artifacts(c)
        if 12 not in done:
            c.execute('INSERT INTO schema_migrations(version) VALUES(12)')
    if 13 not in done:
        from .share_links import migrate_share_links
        migrate_share_links(c)
        c.execute('INSERT INTO schema_migrations(version) VALUES(13)')
    if 14 not in done:
        from .plugins_api import migrate_plugins
        migrate_plugins(c)
        c.execute('INSERT INTO schema_migrations(version) VALUES(14)')
    if 15 not in done:
        from .agent_api import migrate_agent_settings
        migrate_agent_settings(c)
        c.execute('INSERT INTO schema_migrations(version) VALUES(15)')
    if 16 not in done:
        from .databases_api import migrate_databases
        migrate_databases(c)
        c.execute('INSERT INTO schema_migrations(version) VALUES(16)')
    if 18 not in done:
        c.execute("""
          ALTER TABLE notes ADD COLUMN IF NOT EXISTS icon text NOT NULL DEFAULT '';
          ALTER TABLE notes ADD COLUMN IF NOT EXISTS cover text NOT NULL DEFAULT '';
        """)
        c.execute('INSERT INTO schema_migrations(version) VALUES(18)')
    if 19 not in done:
        c.execute('''ALTER TABLE auth_settings ALTER COLUMN signup_enabled SET DEFAULT false;
          UPDATE auth_settings SET signup_enabled=false WHERE rev=1 AND signup_enabled;
          CREATE TABLE workspace_plugin_initialization(workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE);
          INSERT INTO workspace_plugin_initialization SELECT DISTINCT workspace_id FROM workspace_plugins;''')
        c.execute('INSERT INTO schema_migrations(version) VALUES(19)')
    if 20 not in done:
        # Remember the exact invite IDs already issued at removal or demotion.
        # A reset creates a fresh ID. Other recipients can still use the old link.
        c.execute("""
          CREATE TABLE blocked_invite_recipients(
            link_id uuid REFERENCES share_links(id) ON DELETE CASCADE,
            user_id uuid REFERENCES app_users(id) ON DELETE CASCADE,
            PRIMARY KEY(link_id,user_id)
          );
        """)
    if 20 not in done or 21 not in done or 22 not in done or 26 not in done:
        c.execute("""
          CREATE OR REPLACE FUNCTION block_previous_invites() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            -- ON DELETE CASCADE from app_users has no remaining recipient.
            IF NOT EXISTS(SELECT 1 FROM app_users WHERE id=OLD.user_id) THEN
              RETURN NULL;
            END IF;
            IF TG_OP='UPDATE' THEN
              IF NEW.role=OLD.role OR NEW.role='owner' OR OLD.role='viewer' THEN
                RETURN NULL;
              END IF;
            END IF;
            IF TG_TABLE_NAME='workspace_members' THEN
              INSERT INTO blocked_invite_recipients
                SELECT id,OLD.user_id FROM share_links WHERE workspace_id=OLD.workspace_id
                  AND access_mode='invite' AND NOT revoked
                ON CONFLICT DO NOTHING;
            ELSE
              INSERT INTO blocked_invite_recipients
                SELECT id,OLD.user_id FROM share_links WHERE note_id=OLD.note_id
                  AND access_mode='invite' AND NOT revoked
                ON CONFLICT DO NOTHING;
            END IF;
            RETURN NULL;
          END $$;
        """)
    if 20 not in done:
        c.execute("""
          CREATE TRIGGER block_old_workspace_invites AFTER DELETE OR UPDATE OF role ON workspace_members
            FOR EACH ROW EXECUTE FUNCTION block_previous_invites();
          CREATE TRIGGER block_old_page_invites AFTER DELETE OR UPDATE OF role ON note_shares
            FOR EACH ROW EXECUTE FUNCTION block_previous_invites();
          INSERT INTO schema_migrations(version) VALUES(20);
        """)
    if 21 not in done:
        c.execute('INSERT INTO schema_migrations(version) VALUES(21)')
    if 22 not in done:
        # Additive trash metadata. Older deleted rows keep NULL actor/date.
        c.execute("""
          ALTER TABLE notes ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
          ALTER TABLE notes ADD COLUMN IF NOT EXISTS deleted_by uuid REFERENCES app_users(id) ON DELETE SET NULL;
          CREATE INDEX IF NOT EXISTS notes_trash ON notes(workspace_id,deleted_at DESC) WHERE deleted;
          INSERT INTO schema_migrations(version) VALUES(22);
        """)
    if 23 not in done:
        c.execute("""
          CREATE TABLE IF NOT EXISTS version_metadata(
            note_id uuid NOT NULL,
            rev bigint NOT NULL,
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            actor_id uuid REFERENCES app_users(id) ON DELETE SET NULL,
            PRIMARY KEY(note_id,rev),
            FOREIGN KEY(note_id,rev) REFERENCES versions(note_id,rev) ON DELETE CASCADE
          );
          INSERT INTO schema_migrations(version) VALUES(23);
        """)
    if 24 not in done:
        c.execute("""
          CREATE TABLE IF NOT EXISTS workspace_navigation(
            user_id uuid NOT NULL,
            workspace_id uuid NOT NULL,
            pinned_note_ids uuid[] NOT NULL DEFAULT '{}' CHECK(cardinality(pinned_note_ids)<=100),
            recent_note_ids uuid[] NOT NULL DEFAULT '{}' CHECK(cardinality(recent_note_ids)<=50),
            recent_enabled boolean NOT NULL DEFAULT true,
            section_order text[] NOT NULL DEFAULT ARRAY['favorites','recent','shared','databases','pages']
              CHECK(cardinality(section_order)=5),
            section_collapsed text[] NOT NULL DEFAULT '{}' CHECK(cardinality(section_collapsed)<=5),
            section_hidden text[] NOT NULL DEFAULT '{}' CHECK(cardinality(section_hidden)<=5),
            landing_note_id uuid,
            rev bigint NOT NULL DEFAULT 0 CHECK(rev>=0),
            updated_at timestamptz NOT NULL DEFAULT now(),
            PRIMARY KEY(user_id,workspace_id),
            FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id)
              ON DELETE CASCADE
          );
          INSERT INTO schema_migrations(version) VALUES(24);
        """)
    if 25 not in done:
        c.execute("""
          CREATE TABLE IF NOT EXISTS user_agent_settings(
            user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
            base_url text NOT NULL CHECK(length(btrim(base_url)) BETWEEN 1 AND 256),
            model text NOT NULL CHECK(length(btrim(model)) BETWEEN 1 AND 128),
            api_key text NOT NULL DEFAULT '' CHECK(api_key='' OR api_key LIKE 'enc:v1:%'),
            reasoning_effort text CHECK(reasoning_effort IN ('low','medium','high','xhigh','max')),
            config_id uuid NOT NULL DEFAULT gen_random_uuid(),
            updated timestamptz NOT NULL DEFAULT now(),
            CHECK(base_url<>'codex://desktop' OR
                  (api_key='' AND user_id='00000000-0000-0000-0000-000000000001'::uuid))
          );
          INSERT INTO schema_migrations(version) VALUES(25);
        """)
    if 26 not in done:
        c.execute("""
          ALTER TABLE user_agent_settings ALTER COLUMN model DROP NOT NULL;
          DO $$
          BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint
              WHERE conrelid = 'user_agent_settings'::regclass
                AND conname = 'user_agent_effort_requires_model'
            ) THEN
              ALTER TABLE user_agent_settings ADD CONSTRAINT user_agent_effort_requires_model
                CHECK (model IS NOT NULL OR reasoning_effort IS NULL);
            END IF;
          END $$;
          INSERT INTO schema_migrations(version) VALUES (26);
        """)
    if 27 not in done:
        c.execute("""
          CREATE TABLE IF NOT EXISTS chat_turn_commits(
            turn_id uuid PRIMARY KEY,
            user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
            workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
            session_id uuid NOT NULL,
            expected_rev bigint NOT NULL CHECK(expected_rev >= 1),
            committed_rev bigint NOT NULL CHECK(committed_rev = expected_rev + 1),
            created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
            UNIQUE(user_id, workspace_id, session_id, expected_rev)
          );
          INSERT INTO schema_migrations(version) VALUES (27);
        """)
    if 28 not in done:
        c.execute("""
          ALTER TABLE chat_turn_commits
            ADD COLUMN IF NOT EXISTS request_hash bytea,
            ADD COLUMN IF NOT EXISTS payload bytea,
            ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'legacy',
            ADD COLUMN IF NOT EXISTS settled_at timestamptz;
          UPDATE chat_turn_commits SET settled_at=created_at
           WHERE status='legacy' AND settled_at IS NULL;
          ALTER TABLE chat_turn_commits ALTER COLUMN status DROP DEFAULT;
          DO $$
          BEGIN
            IF EXISTS (SELECT 1 FROM pg_constraint
                WHERE conrelid='chat_turn_commits'::regclass AND contype='p'
                  AND pg_get_constraintdef(oid)='PRIMARY KEY (turn_id)') THEN
              ALTER TABLE chat_turn_commits DROP CONSTRAINT chat_turn_commits_pkey;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='chat_turn_commits'::regclass AND contype='p') THEN
              ALTER TABLE chat_turn_commits ADD PRIMARY KEY(user_id,workspace_id,session_id,turn_id);
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='chat_turn_commits'::regclass AND conname='chat_turn_state_ck') THEN
              ALTER TABLE chat_turn_commits ADD CONSTRAINT chat_turn_state_ck CHECK (
                (status='legacy' AND request_hash IS NULL AND payload IS NULL AND settled_at IS NOT NULL)
                OR (status='deleted' AND payload IS NULL AND settled_at IS NOT NULL)
                OR (status IN ('pending_projection','projected')
                    AND request_hash IS NOT NULL AND octet_length(request_hash)=32
                    AND payload IS NOT NULL AND octet_length(payload) BETWEEN 1 AND 262144
                    AND (status='projected')=(settled_at IS NOT NULL)));
            END IF;
          END $$;
          CREATE INDEX IF NOT EXISTS chat_turn_settled_idx ON chat_turn_commits(settled_at)
           WHERE settled_at IS NOT NULL;
          CREATE INDEX IF NOT EXISTS chat_turn_pending_idx ON chat_turn_commits(created_at)
           WHERE status='pending_projection';
          CREATE TABLE IF NOT EXISTS chat_session_deletions(
           user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
           workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
           session_id uuid NOT NULL, deleted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
           PRIMARY KEY(user_id,workspace_id,session_id));
          CREATE INDEX IF NOT EXISTS chat_deletions_idx ON chat_session_deletions(deleted_at);
          INSERT INTO schema_migrations(version) VALUES(28) ON CONFLICT DO NOTHING;
        """)
    if 29 not in done:
        c.execute("""
          ALTER TABLE chat_session_deletions ADD COLUMN IF NOT EXISTS redis_cleaned_at timestamptz;
          CREATE INDEX IF NOT EXISTS chat_deletions_uncleaned_idx
            ON chat_session_deletions(deleted_at) WHERE redis_cleaned_at IS NULL;
          INSERT INTO schema_migrations(version) VALUES(29) ON CONFLICT DO NOTHING;
        """)
    if 30 not in done:
        c.execute("""
          DO $$
          DECLARE con record;
          BEGIN
            -- Drop only the original four-column unique constraint by lookup;
            -- its generated name may be truncated. Deleted rows must free the rev.
            FOR con IN
              SELECT conname FROM pg_constraint
              WHERE conrelid='chat_turn_commits'::regclass
                AND contype='u'
                AND conkey = ARRAY(
                  SELECT a.attnum
                  FROM unnest(ARRAY['user_id','workspace_id','session_id','expected_rev'])
                    WITH ORDINALITY AS cols(name, ord)
                  JOIN pg_attribute a
                    ON a.attrelid='chat_turn_commits'::regclass AND a.attname=cols.name
                  ORDER BY cols.ord
                )
            LOOP
              EXECUTE format('ALTER TABLE chat_turn_commits DROP CONSTRAINT %I', con.conname);
            END LOOP;
          END $$;
          CREATE UNIQUE INDEX IF NOT EXISTS chat_turn_active_rev_uq
            ON chat_turn_commits(user_id, workspace_id, session_id, expected_rev)
            WHERE status IN ('pending_projection', 'projected', 'legacy');
          ALTER TABLE chat_session_deletions ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz;
          INSERT INTO schema_migrations(version) VALUES (30) ON CONFLICT DO NOTHING;
        """)
    if 31 not in done:
        c.execute(r"""
CREATE TABLE IF NOT EXISTS user_agent_providers (
    user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    provider_id uuid NOT NULL DEFAULT gen_random_uuid(),
    kind text NOT NULL CHECK (kind IN
        ('openai','gemini','ollama','lmstudio','codex','custom')),
    name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
    base_url text NOT NULL CHECK (length(btrim(base_url)) BETWEEN 1 AND 256),
    api_key text NOT NULL DEFAULT '' CHECK (api_key='' OR api_key LIKE 'enc:v1:%'),
    provider_rev uuid NOT NULL DEFAULT gen_random_uuid(),
    updated timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, provider_id),
    CHECK (kind <> 'openai' OR base_url='https://api.openai.com/v1'),
    CHECK (kind <> 'gemini' OR base_url='https://generativelanguage.googleapis.com/v1beta/openai'),
    CHECK ((kind='codex') = (base_url='codex://desktop')),
    CHECK (kind <> 'codex' OR api_key=''),
    CHECK (kind NOT IN ('codex','ollama','lmstudio') OR
           user_id='00000000-0000-0000-0000-000000000001'::uuid)
);
CREATE UNIQUE INDEX IF NOT EXISTS user_agent_builtin_idx
    ON user_agent_providers(user_id, kind) WHERE kind <> 'custom';
CREATE UNIQUE INDEX IF NOT EXISTS user_agent_custom_name_idx
    ON user_agent_providers(user_id, lower(btrim(name))) WHERE kind='custom';

ALTER TABLE user_agent_settings ADD COLUMN IF NOT EXISTS provider_id uuid;
UPDATE user_agent_settings SET provider_id=gen_random_uuid() WHERE provider_id IS NULL;

WITH legacy AS (
    SELECT s.*,
           CASE
             WHEN base_url='https://api.openai.com/v1' THEN 'openai'
             WHEN base_url='https://generativelanguage.googleapis.com/v1beta/openai' THEN 'gemini'
             WHEN base_url='codex://desktop' THEN 'codex'
             WHEN user_id='00000000-0000-0000-0000-000000000001'::uuid AND
                  base_url ~* '^https?://(localhost|127[.]0[.]0[.]1|host[.]docker[.]internal|\[::1\]):11434(/|$)'
               THEN 'ollama'
             WHEN user_id='00000000-0000-0000-0000-000000000001'::uuid AND
                  base_url ~* '^https?://(localhost|127[.]0[.]0[.]1|host[.]docker[.]internal|\[::1\]):1234(/|$)'
               THEN 'lmstudio'
             ELSE 'custom'
           END AS provider_kind
      FROM user_agent_settings s
)
INSERT INTO user_agent_providers(user_id,provider_id,kind,name,base_url,api_key,updated)
SELECT user_id,provider_id,provider_kind,
       CASE provider_kind
         WHEN 'openai' THEN 'OpenAI' WHEN 'gemini' THEN 'Gemini'
         WHEN 'codex' THEN 'ChatGPT' WHEN 'ollama' THEN 'Ollama'
         WHEN 'lmstudio' THEN 'LM Studio' ELSE 'Custom 1'
       END,base_url,api_key,updated
  FROM legacy
ON CONFLICT (user_id,provider_id) DO NOTHING;

ALTER TABLE user_agent_settings ALTER COLUMN provider_id SET NOT NULL;
DO $$
BEGIN
  IF NOT EXISTS (
      SELECT 1 FROM pg_constraint WHERE conrelid='user_agent_settings'::regclass
      AND conname='user_agent_selected_provider_fk'
  ) THEN
    ALTER TABLE user_agent_settings ADD CONSTRAINT user_agent_selected_provider_fk
      FOREIGN KEY (user_id,provider_id)
      REFERENCES user_agent_providers(user_id,provider_id);
  END IF;
END $$;
INSERT INTO schema_migrations(version) VALUES(31) ON CONFLICT DO NOTHING;
""")
    if 32 not in done:
        c.execute("""
CREATE TABLE IF NOT EXISTS agent_action_proposals (
  proposal_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  workspace_id uuid NOT NULL,
  session_id uuid NOT NULL,
  turn_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','rejected','expired','cancelled')),
  payload bytea,
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  UNIQUE (user_id,workspace_id,session_id,turn_id),
  FOREIGN KEY (user_id,workspace_id,session_id,turn_id)
    REFERENCES chat_turn_commits(user_id,workspace_id,session_id,turn_id)
    ON DELETE CASCADE,
  CHECK (expires_at = created_at + interval '15 minutes'),
  CHECK ((status='pending' AND decided_at IS NULL AND payload IS NOT NULL
          AND octet_length(payload) BETWEEN 1 AND 131072)
      OR (status<>'pending' AND decided_at IS NOT NULL AND payload IS NULL))
);
CREATE INDEX IF NOT EXISTS agent_action_expiry_idx
  ON agent_action_proposals(user_id,workspace_id,expires_at)
  WHERE status='pending';
INSERT INTO schema_migrations(version) VALUES(32) ON CONFLICT DO NOTHING;
""")
    if 33 not in done:
        c.execute("""
ALTER TABLE workspace_databases
  ADD COLUMN IF NOT EXISTS rev bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS content_rev bigint NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS views jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS default_view_id text;
ALTER TABLE database_rows
  ADD COLUMN IF NOT EXISTS rev bigint NOT NULL DEFAULT 1;
INSERT INTO schema_migrations(version) VALUES (33) ON CONFLICT DO NOTHING;
""")
    if 34 not in done:
        c.execute("""
SELECT pg_advisory_xact_lock(1737001);
CREATE TABLE IF NOT EXISTS embedding_settings(
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  backend text NOT NULL DEFAULT 'minilm' CHECK(backend IN ('minilm','external_api')),
  external_enabled boolean NOT NULL DEFAULT false,
  provider text NOT NULL DEFAULT 'minilm' CHECK(length(provider) BETWEEN 1 AND 64),
  base_url text NOT NULL DEFAULT '' CHECK(length(base_url) <= 2048),
  model text NOT NULL DEFAULT 'sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2' CHECK(length(model) BETWEEN 1 AND 128),
  dimension int NOT NULL DEFAULT 384 CHECK(dimension BETWEEN 1 AND 16384),
  api_key_ciphertext text NOT NULL DEFAULT '' CHECK(api_key_ciphertext='' OR api_key_ciphertext LIKE 'enc:v1:%'),
  api_key_version int CHECK(api_key_version IS NULL OR api_key_version >= 1),
  api_key_key_id text NOT NULL DEFAULT '' CHECK(api_key_key_id='' OR api_key_key_id ~ '^sha256:[0-9a-f]{16}$'),
  api_key_present boolean NOT NULL DEFAULT false,
  allow_loopback boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  CHECK ((backend='minilm' AND external_enabled=false AND provider='minilm'
          AND base_url='' AND model='sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2'
          AND dimension=384 AND api_key_ciphertext='' AND api_key_version IS NULL
          AND api_key_key_id='' AND api_key_present=false AND allow_loopback=false)
      OR (backend='external_api' AND external_enabled=true AND provider<>'minilm'
          AND base_url<>'' AND api_key_ciphertext<>'' AND api_key_version IS NOT NULL
          AND api_key_key_id<>'' AND api_key_present=true))
);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname='access_changed' AND tgrelid='embedding_settings'::regclass
  ) THEN
    CREATE TRIGGER access_changed BEFORE INSERT OR UPDATE OR DELETE ON embedding_settings
      FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version();
  END IF;
END $$;
INSERT INTO schema_migrations(version) VALUES (34) ON CONFLICT DO NOTHING;
""")
    if 35 not in done:
        c.execute("""
CREATE TABLE IF NOT EXISTS user_awareness_preferences(
  user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  opt_out boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO schema_migrations(version) VALUES (35) ON CONFLICT DO NOTHING;
""")
    if 36 not in done:
        c.execute("""
CREATE TABLE IF NOT EXISTS knowledge_adoption_confirmations (
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  target_note_id uuid NOT NULL,
  derived_artifact_id uuid NOT NULL,
  derived_artifact_version bigint NOT NULL CHECK (derived_artifact_version > 0),
  confirmation_digest text NOT NULL CHECK (confirmation_digest ~ '^[0-9a-f]{64}$'),
  expected_revision bigint NOT NULL CHECK (expected_revision > 0),
  mode text NOT NULL CHECK (mode IN ('append','replace_body')),
  request_sha256 text NOT NULL CHECK (request_sha256 ~ '^[0-9a-f]{64}$'),
  status text NOT NULL CHECK (status IN ('committed')),
  result jsonb NOT NULL,
  committed_revision bigint NOT NULL CHECK (committed_revision = expected_revision + 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (user_id, target_note_id, derived_artifact_id, confirmation_digest, expected_revision)
);
CREATE INDEX IF NOT EXISTS knowledge_adoption_confirmations_target
  ON knowledge_adoption_confirmations(workspace_id, target_note_id, committed_at DESC);
INSERT INTO schema_migrations(version) VALUES (36) ON CONFLICT DO NOTHING;
""")
    if 37 not in done:
        c.execute("""
SELECT pg_advisory_xact_lock(1737001);
CREATE TABLE IF NOT EXISTS voice_settings(
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  base_url text NOT NULL DEFAULT '' CHECK(length(base_url) <= 2048),
  model text NOT NULL DEFAULT '' CHECK(model='' OR model ~ '^[A-Za-z0-9_./:-]{1,128}$'),
  language text NOT NULL DEFAULT 'auto' CHECK(language IN ('auto','ko','en')),
  api_key_ciphertext text NOT NULL DEFAULT '' CHECK(api_key_ciphertext='' OR api_key_ciphertext LIKE 'enc:v1:%'),
  api_key_version int CHECK(api_key_version IS NULL OR api_key_version >= 1),
  api_key_key_id text NOT NULL DEFAULT '' CHECK(api_key_key_id='' OR api_key_key_id ~ '^sha256:[0-9a-f]{16}$'),
  api_key_present boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  CHECK ((api_key_present AND api_key_ciphertext<>'' AND api_key_version IS NOT NULL
          AND api_key_key_id<>'' AND base_url<>'' AND model<>'')
      OR (NOT api_key_present AND api_key_ciphertext='' AND api_key_version IS NULL
          AND api_key_key_id='')),
  CHECK (NOT enabled OR api_key_present)
);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname='access_changed' AND tgrelid='voice_settings'::regclass
  ) THEN
    CREATE TRIGGER access_changed BEFORE INSERT OR UPDATE OR DELETE ON voice_settings
      FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version();
  END IF;
END $$;
INSERT INTO schema_migrations(version) VALUES (37) ON CONFLICT DO NOTHING;
""")
    if 38 not in done:
        c.execute("""
SELECT pg_advisory_xact_lock(1737001);
ALTER TABLE knowledge_adoption_confirmations
  ADD COLUMN IF NOT EXISTS declassification_confirmed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS audience_diff_digest text CHECK (audience_diff_digest IS NULL OR audience_diff_digest ~ '^[0-9a-f]{64}$'),
  ADD COLUMN IF NOT EXISTS audience_snapshot jsonb;
ALTER TABLE knowledge_adoption_confirmations
  DROP CONSTRAINT IF EXISTS knowledge_adoption_confirmations_audience_pair_check;
ALTER TABLE knowledge_adoption_confirmations
  ADD CONSTRAINT knowledge_adoption_confirmations_audience_pair_check
  CHECK ((audience_diff_digest IS NULL) = (audience_snapshot IS NULL));
ALTER TABLE knowledge_adoption_confirmations
  DROP CONSTRAINT IF EXISTS knowledge_adoption_confirmations_declassification_check;
ALTER TABLE knowledge_adoption_confirmations
  ADD CONSTRAINT knowledge_adoption_confirmations_declassification_check
  CHECK (
    audience_snapshot IS NULL OR (
      audience_snapshot ? 'declassification_required'
      AND jsonb_typeof(audience_snapshot->'declassification_required') = 'boolean'
      AND declassification_confirmed = (audience_snapshot->>'declassification_required')::boolean
    )
  );
INSERT INTO schema_migrations(version) VALUES (38) ON CONFLICT DO NOTHING;
""")
    if 39 not in done:
        c.execute("""
SELECT pg_advisory_xact_lock(1737001);
CREATE TABLE IF NOT EXISTS embedding_approvals(
  id uuid PRIMARY KEY,
  destination_url text NOT NULL UNIQUE
    CHECK(destination_url LIKE 'https://%/v1/embeddings'
          AND destination_url NOT LIKE '%?%' AND destination_url NOT LIKE '%#%'
          AND destination_url NOT LIKE '%@%' AND destination_url NOT LIKE '% %'),
  provider text NOT NULL CHECK(provider ~ '^[a-z0-9][a-z0-9._-]{1,63}$' AND provider<>'minilm'),
  model text NOT NULL CHECK(model ~ '^[A-Za-z0-9_./:-]{1,128}$'),
  tokenizer_sha256 text NOT NULL CHECK(tokenizer_sha256 ~ '^[0-9a-f]{64}$'),
  policy_version bigint NOT NULL DEFAULT 1 CHECK(policy_version > 0),
  approved boolean NOT NULL DEFAULT false,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '1 day'),
  revoked_at timestamptz,
  requests_per_minute int NOT NULL DEFAULT 60 CHECK(requests_per_minute > 0),
  bytes_per_day bigint NOT NULL DEFAULT 10485760 CHECK(bytes_per_day > 0),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE embedding_settings
  ADD COLUMN IF NOT EXISTS approval_id uuid REFERENCES embedding_approvals(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS config_version bigint NOT NULL DEFAULT 1 CHECK(config_version > 0);
CREATE TABLE IF NOT EXISTS embedding_consents(
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  note_id uuid NOT NULL,
  revision bigint NOT NULL CHECK(revision > 0),
  content_sha256 text NOT NULL CHECK(content_sha256 ~ '^[0-9a-f]{64}$'),
  approval_id uuid NOT NULL REFERENCES embedding_approvals(id),
  model text NOT NULL CHECK(model ~ '^[A-Za-z0-9_./:-]{1,128}$'),
  policy_version bigint NOT NULL CHECK(policy_version > 0),
  config_version bigint NOT NULL CHECK(config_version > 0),
  consent_version bigint NOT NULL CHECK(consent_version > 0),
  granted_by uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  explicit_confirmation text NOT NULL
    CHECK(explicit_confirmation IN ('ALLOW_SOURCE_EGRESS','REVOKE_SOURCE_EGRESS')),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(workspace_id,note_id,consent_version),
  FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS embedding_consents_note
  ON embedding_consents(workspace_id,note_id,consent_version DESC);
CREATE TABLE IF NOT EXISTS embedding_egress_events(
  id uuid PRIMARY KEY,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  approval_id uuid REFERENCES embedding_approvals(id) ON DELETE SET NULL,
  source_ids uuid[] NOT NULL DEFAULT '{}',
  policy_version bigint NOT NULL CHECK(policy_version > 0),
  consent_version bigint CHECK(consent_version IS NULL OR consent_version > 0),
  bytes bigint NOT NULL CHECK(bytes >= 0),
  at timestamptz NOT NULL DEFAULT clock_timestamp(),
  outcome text NOT NULL CHECK(outcome IN ('reserved','allow','error','deny')),
  reason text NOT NULL CHECK(reason ~ '^[a-z0-9_]{1,64}$')
);
CREATE INDEX IF NOT EXISTS embedding_egress_events_quota
  ON embedding_egress_events(workspace_id,approval_id,at DESC);
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname='access_changed' AND tgrelid='embedding_approvals'::regclass
  ) THEN
    CREATE TRIGGER access_changed BEFORE INSERT OR UPDATE OR DELETE ON embedding_approvals
      FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname='access_changed' AND tgrelid='embedding_consents'::regclass
  ) THEN
    CREATE TRIGGER access_changed BEFORE INSERT OR UPDATE OR DELETE ON embedding_consents
      FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version();
  END IF;
END $$;
INSERT INTO schema_migrations(version) VALUES (39) ON CONFLICT DO NOTHING;
""")
    if 40 not in done:
        c.execute(r"""
SELECT pg_advisory_xact_lock(1737001);
CREATE TABLE IF NOT EXISTS meeting_settings(
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  provider text NOT NULL DEFAULT 'deepgram_nova3_ko'
    CHECK(provider='deepgram_nova3_ko'),
  language text NOT NULL DEFAULT 'ko' CHECK(language='ko'),
  config_version bigint NOT NULL DEFAULT 1 CHECK(config_version > 0),
  api_key_ciphertext text NOT NULL DEFAULT ''
    CHECK(api_key_ciphertext='' OR api_key_ciphertext LIKE 'enc:v1:%'),
  api_key_version int CHECK(api_key_version IS NULL OR api_key_version >= 1),
  api_key_key_id text NOT NULL DEFAULT ''
    CHECK(api_key_key_id='' OR api_key_key_id ~ '^sha256:[0-9a-f]{16}$'),
  api_key_present boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES app_users(id) ON DELETE SET NULL,
  CHECK ((api_key_present AND api_key_ciphertext<>'' AND api_key_version IS NOT NULL
          AND api_key_key_id<>'')
      OR (NOT api_key_present AND api_key_ciphertext='' AND api_key_version IS NULL
          AND api_key_key_id='')),
  CHECK (NOT enabled OR api_key_present)
);
CREATE TABLE IF NOT EXISTS meeting_recordings(
  workspace_id uuid NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  note_id uuid NOT NULL,
  creator_id uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'uploading'
    CHECK(state IN ('uploading','sealed','queued','processing','ready',
                    'cancelled','failed','outcome_unknown','expired')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  draft_expires_at timestamptz NOT NULL DEFAULT (now() + interval '7 days'),
  config_version bigint NOT NULL CHECK(config_version > 0),
  consent_version bigint NOT NULL DEFAULT 1 CHECK(consent_version > 0),
  consent_at timestamptz NOT NULL DEFAULT now(),
  consent_by uuid NOT NULL REFERENCES app_users(id) ON DELETE RESTRICT,
  consent_purpose text NOT NULL DEFAULT 'meeting_recording'
    CHECK(consent_purpose='meeting_recording'),
  send_consent_at timestamptz,
  send_consent_by uuid REFERENCES app_users(id) ON DELETE RESTRICT,
  send_consent_manifest_sha256 text
    CHECK(send_consent_manifest_sha256 IS NULL
          OR send_consent_manifest_sha256 ~ '^[0-9a-f]{64}$'),
  send_consent_config_version bigint
    CHECK(send_consent_config_version IS NULL OR send_consent_config_version > 0),
  format text NOT NULL DEFAULT 'webm' CHECK(format IN ('webm','ogg','mp4','wav')),
  diarize boolean NOT NULL DEFAULT true,
  total_bytes bigint NOT NULL DEFAULT 0
    CHECK(total_bytes BETWEEN 0 AND 41943040),
  duration_ms bigint NOT NULL DEFAULT 0
    CHECK(duration_ms BETWEEN 0 AND 7200000),
  manifest_sha256 text CHECK(manifest_sha256 IS NULL OR manifest_sha256 ~ '^[0-9a-f]{64}$'),
  wrapped_audio_key text NOT NULL DEFAULT ''
    CHECK(wrapped_audio_key='' OR wrapped_audio_key LIKE 'enc:v1:%'),
  wrapped_audio_key_id text NOT NULL DEFAULT ''
    CHECK(wrapped_audio_key_id='' OR wrapped_audio_key_id ~ '^sha256:[0-9a-f]{16}$'),
  wrapped_audio_key_version int
    CHECK(wrapped_audio_key_version IS NULL OR wrapped_audio_key_version >= 1),
  revision bigint NOT NULL DEFAULT 1 CHECK(revision > 0),
  segments jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK(jsonb_typeof(segments)='array' AND pg_column_size(segments) <= 2097152),
  speaker_labels jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK(jsonb_typeof(speaker_labels)='object' AND pg_column_size(speaker_labels) <= 65536),
  sending_started_at timestamptz,
  next_try timestamptz NOT NULL DEFAULT now(),
  attempts int NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  claim_token uuid,
  lease_until timestamptz,
  error_code text CHECK(error_code IS NULL OR error_code ~ '^[a-z0-9_]{1,64}$'),
  idempotency_key text CHECK(idempotency_key IS NULL
    OR idempotency_key ~ '^[A-Za-z0-9._:-]{1,128}$'),
  PRIMARY KEY(workspace_id,id),
  FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE,
  CHECK ((wrapped_audio_key='' AND wrapped_audio_key_id=''
          AND wrapped_audio_key_version IS NULL)
      OR (wrapped_audio_key<>'' AND wrapped_audio_key_id<>''
          AND wrapped_audio_key_version IS NOT NULL)),
  CHECK ((send_consent_at IS NULL AND send_consent_by IS NULL
          AND send_consent_manifest_sha256 IS NULL
          AND send_consent_config_version IS NULL)
      OR (send_consent_at IS NOT NULL AND send_consent_by IS NOT NULL
          AND send_consent_manifest_sha256 IS NOT NULL
          AND send_consent_config_version IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS meeting_recordings_idempotency_idx
  ON meeting_recordings(workspace_id, creator_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS meeting_recordings_note
  ON meeting_recordings(workspace_id, note_id, created_at DESC);
CREATE INDEX IF NOT EXISTS meeting_recordings_due
  ON meeting_recordings(next_try, lease_until)
  WHERE state IN ('queued','processing');
CREATE INDEX IF NOT EXISTS meeting_recordings_audio_expiry
  ON meeting_recordings(expires_at) WHERE wrapped_audio_key <> '';
CREATE INDEX IF NOT EXISTS meeting_recordings_draft_expiry
  ON meeting_recordings(draft_expires_at) WHERE state='ready';
CREATE TABLE IF NOT EXISTS meeting_parts(
  workspace_id uuid NOT NULL,
  recording_id uuid NOT NULL,
  ordinal int NOT NULL CHECK(ordinal >= 0 AND ordinal < 8192),
  object_key text NOT NULL UNIQUE
    CHECK(length(object_key) BETWEEN 1 AND 512 AND object_key NOT LIKE '%..%'),
  bytes int NOT NULL CHECK(bytes BETWEEN 1 AND 1048576),
  sha256 text NOT NULL CHECK(sha256 ~ '^[0-9a-f]{64}$'),
  encryption_meta jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK(jsonb_typeof(encryption_meta)='object' AND pg_column_size(encryption_meta) <= 4096),
  cleanup_state text NOT NULL DEFAULT 'active'
    CHECK(cleanup_state IN ('active','pending_delete','deleted')),
  attached boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,recording_id,ordinal),
  FOREIGN KEY(workspace_id,recording_id)
    REFERENCES meeting_recordings(workspace_id,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS meeting_parts_cleanup
  ON meeting_parts(cleanup_state, created_at) WHERE cleanup_state <> 'deleted';
CREATE TABLE IF NOT EXISTS meeting_cleanup_ledger(
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  object_key text NOT NULL UNIQUE,
  workspace_id uuid NOT NULL,
  reason text NOT NULL
    CHECK(reason IN ('commit','expired','cancelled','manual_delete','failed','orphan')),
  attempts int NOT NULL DEFAULT 0 CHECK(attempts >= 0),
  next_try timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE meeting_cleanup_ledger ADD COLUMN IF NOT EXISTS cleanup_token uuid;
ALTER TABLE meeting_cleanup_ledger ADD COLUMN IF NOT EXISTS reconcile_until timestamptz;
-- An unattached reservation may still have an outstanding PUT, even when the
-- uploader disappeared before reporting its timeout. Fence older cleanup claims.
CREATE OR REPLACE FUNCTION meeting_queue_cleanup(text, uuid, text, boolean)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO meeting_cleanup_ledger(object_key, workspace_id, reason, reconcile_until)
  VALUES($1, $2, $3, CASE WHEN NOT $4 THEN clock_timestamp()+interval '24 hours' END)
  ON CONFLICT(object_key) DO UPDATE SET
    deleted_at=NULL, cleanup_token=NULL, next_try=clock_timestamp(),
    reconcile_until=excluded.reconcile_until
  WHERE excluded.reconcile_until IS NOT NULL
    AND meeting_cleanup_ledger.reconcile_until IS NULL;
$$;
CREATE OR REPLACE FUNCTION meeting_preserve_object() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM meeting_queue_cleanup(OLD.object_key, OLD.workspace_id, 'orphan', OLD.attached);
  RETURN OLD;
END $$;
CREATE OR REPLACE TRIGGER meeting_preserve_object
  BEFORE DELETE ON meeting_parts FOR EACH ROW EXECUTE FUNCTION meeting_preserve_object();
CREATE INDEX IF NOT EXISTS meeting_cleanup_due
  ON meeting_cleanup_ledger(next_try) WHERE deleted_at IS NULL;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname='access_changed' AND tgrelid='meeting_settings'::regclass
  ) THEN
    CREATE TRIGGER access_changed BEFORE INSERT OR UPDATE OR DELETE ON meeting_settings
      FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version();
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname='access_changed'
      AND tgrelid='meeting_recordings'::regclass
  ) THEN
    CREATE TRIGGER access_changed
      BEFORE DELETE ON meeting_recordings
      FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version();
  END IF;
END $$;
INSERT INTO schema_migrations(version) VALUES (40) ON CONFLICT DO NOTHING;
""")
