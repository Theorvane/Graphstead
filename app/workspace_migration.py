"""Workspace schema migrations and guarded, lossless pre-adoption rollback.

Rollback refuses once multiple users/workspaces, nesting or restrictions exist:
the legacy schema cannot represent those boundaries without widening access.
"""
import os

OWNER = "00000000-0000-0000-0000-000000000001"
DEFAULT = "00000000-0000-0000-0000-000000000001"
# Arbitrary advisory-lock key. Migration 6 embeds it in database trigger
# functions, so changing it would desynchronize already migrated databases.
POLICY_LOCK = 1737001


def migrate_workspaces(c):
    c.execute("""
      CREATE TABLE app_users(id uuid PRIMARY KEY,username text UNIQUE NOT NULL,
        display_name text NOT NULL DEFAULT '',password_hash text,disabled boolean NOT NULL DEFAULT false);
      CREATE TABLE workspaces(id uuid PRIMARY KEY,name text NOT NULL);
      CREATE TABLE workspace_members(workspace_id uuid REFERENCES workspaces(id),
        user_id uuid REFERENCES app_users(id),role text NOT NULL CHECK(role IN ('owner','editor','viewer')),
        PRIMARY KEY(workspace_id,user_id));
      CREATE TABLE workspace_groups(id uuid PRIMARY KEY,workspace_id uuid NOT NULL REFERENCES workspaces(id),
        name text NOT NULL,UNIQUE(workspace_id,id),UNIQUE(workspace_id,name));
      CREATE TABLE group_members(workspace_id uuid NOT NULL,group_id uuid NOT NULL,user_id uuid NOT NULL,
        PRIMARY KEY(group_id,user_id),FOREIGN KEY(workspace_id,group_id) REFERENCES workspace_groups(workspace_id,id) ON DELETE CASCADE,
        FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id) ON DELETE CASCADE);
      CREATE TABLE access_version(id int PRIMARY KEY CHECK(id=1),version bigint NOT NULL DEFAULT 1);
      INSERT INTO access_version(id) VALUES(1);
    """)
    c.execute('INSERT INTO app_users(id,username,display_name) VALUES(%s,%s,%s)',(OWNER,os.getenv('OWNER_USERNAME','owner'),os.getenv('OWNER_USERNAME','owner')))
    c.execute('INSERT INTO workspaces(id,name) VALUES(%s,%s)',(DEFAULT,'Private workspace'))
    c.execute('INSERT INTO workspace_members VALUES(%s,%s,%s)',(DEFAULT,OWNER,'owner'))
    c.execute(f"""
      ALTER TABLE notes ADD COLUMN workspace_id uuid NOT NULL DEFAULT '{DEFAULT}' REFERENCES workspaces(id),
        ADD COLUMN parent_id uuid,ADD COLUMN restricted boolean NOT NULL DEFAULT false,
        ADD CONSTRAINT notes_workspace_id_id_key UNIQUE(workspace_id,id),
        ADD CONSTRAINT note_parent_workspace FOREIGN KEY(workspace_id,parent_id) REFERENCES notes(workspace_id,id);
      ALTER TABLE notes DROP CONSTRAINT notes_title_key;
      ALTER TABLE notes ADD CONSTRAINT notes_workspace_title_key UNIQUE(workspace_id,title);
      CREATE TABLE note_grants(note_id uuid REFERENCES notes(id) ON DELETE CASCADE,
        subject_kind text CHECK(subject_kind IN ('user','group')),subject_id uuid NOT NULL,
        PRIMARY KEY(note_id,subject_kind,subject_id));
      ALTER TABLE sessions ADD COLUMN user_id uuid NOT NULL DEFAULT '{OWNER}' REFERENCES app_users(id);
      ALTER TABLE mcp_tokens ADD COLUMN workspace_id uuid NOT NULL DEFAULT '{DEFAULT}' REFERENCES workspaces(id),
        ADD COLUMN issuer_id uuid NOT NULL DEFAULT '{OWNER}' REFERENCES app_users(id);
      CREATE FUNCTION bump_access_version() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock({POLICY_LOCK});
        UPDATE access_version SET version=version+1 WHERE id=1;
        RETURN NULL;
      END $$;
      CREATE FUNCTION validate_note_tree() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='UPDATE' AND NEW.workspace_id IS DISTINCT FROM OLD.workspace_id THEN
          RAISE EXCEPTION 'Moving notes between workspaces is not supported';
        END IF;
        IF NEW.parent_id=NEW.id OR EXISTS(
          WITH RECURSIVE parents AS (
            SELECT id,parent_id FROM notes WHERE id=NEW.parent_id
            UNION SELECT n.id,n.parent_id FROM notes n JOIN parents p ON n.id=p.parent_id
          ) SELECT 1 FROM parents WHERE id=NEW.id
        ) THEN RAISE EXCEPTION 'Invalid note ancestry'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER note_tree_guard BEFORE INSERT OR UPDATE OF parent_id,workspace_id ON notes
        FOR EACH ROW EXECUTE FUNCTION validate_note_tree();
      CREATE FUNCTION revoke_member_tokens() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE mcp_tokens SET revoked=true WHERE workspace_id=OLD.workspace_id AND issuer_id=OLD.user_id AND NOT revoked;
        RETURN OLD;
      END $$;
      CREATE TRIGGER member_token_revocation AFTER DELETE ON workspace_members
        FOR EACH ROW EXECUTE FUNCTION revoke_member_tokens();
    """)
    for table in ('app_users','workspace_members','workspace_groups','group_members','note_grants','mcp_tokens','sessions'):
        c.execute(f'CREATE TRIGGER access_changed BEFORE INSERT OR UPDATE OR DELETE ON {table} FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version()')
    c.execute('CREATE TRIGGER access_changed BEFORE INSERT OR DELETE OR UPDATE OF workspace_id,parent_id,restricted,deleted,title,body,rev ON notes FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version()')
    c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL')


def rollback_workspaces(c):
    # Same schema-migration lock as app.migrations.migrate.
    c.execute('SELECT pg_advisory_xact_lock(1733,1)')
    c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
    if c.execute('SELECT 1 FROM schema_migrations WHERE version=7').fetchone():
        raise ValueError('Downgrade note identity first; duplicate titles must be resolved explicitly')
    adopted=c.execute("""SELECT
      (SELECT count(*) FROM workspaces)<>1 OR (SELECT count(*) FROM app_users)<>1
      OR EXISTS(SELECT 1 FROM notes WHERE parent_id IS NOT NULL OR restricted OR workspace_id<>%s)
      OR EXISTS(SELECT 1 FROM note_grants) OR EXISTS(SELECT 1 FROM workspace_groups)
      OR EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id<>%s OR user_id<>%s OR role<>'owner') AS adopted
    """,(DEFAULT,DEFAULT,OWNER)).fetchone()['adopted']
    if adopted:
        raise ValueError('Workspace boundaries cannot be represented by legacy schema; restore a pre-adoption backup instead')
    for table in ('app_users','workspace_members','workspace_groups','group_members','note_grants','mcp_tokens','sessions','notes'):
        c.execute(f'DROP TRIGGER access_changed ON {table}')
    c.execute("""
      DROP TRIGGER note_tree_guard ON notes;
      DROP TRIGGER member_token_revocation ON workspace_members;
      DROP FUNCTION revoke_member_tokens();
      DROP FUNCTION validate_note_tree(); DROP FUNCTION bump_access_version();
      DROP TABLE note_grants,group_members,workspace_groups;
      ALTER TABLE sessions DROP COLUMN user_id;
      ALTER TABLE mcp_tokens DROP COLUMN workspace_id,DROP COLUMN issuer_id;
      ALTER TABLE notes DROP CONSTRAINT note_parent_workspace;
      ALTER TABLE notes DROP CONSTRAINT notes_workspace_id_id_key;
      ALTER TABLE notes DROP CONSTRAINT notes_workspace_title_key;
      ALTER TABLE notes DROP COLUMN parent_id,DROP COLUMN restricted,DROP COLUMN workspace_id;
      ALTER TABLE notes ADD CONSTRAINT notes_title_key UNIQUE(title);
      DROP TABLE workspace_members,workspaces,app_users,access_version;
      DELETE FROM schema_migrations WHERE version=6;
    """)


def migrate_note_identity(c):
    """Stage 7: identity is the existing UUID; display titles may duplicate."""
    c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
    c.execute('ALTER TABLE notes DROP CONSTRAINT notes_workspace_title_key')
    c.execute('CREATE INDEX notes_workspace_title ON notes(workspace_id,title)')
    c.execute('UPDATE access_version SET version=version+1 WHERE id=1')


def rollback_note_identity(c):
    c.execute('SELECT pg_advisory_xact_lock(1733,1)')
    c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
    if c.execute('SELECT 1 FROM notes GROUP BY workspace_id,title HAVING count(*)>1 LIMIT 1').fetchone():
        raise ValueError('Duplicate display titles prevent lossless downgrade; resolve them explicitly before rollback')
    c.execute('DROP INDEX notes_workspace_title')
    c.execute('ALTER TABLE notes ADD CONSTRAINT notes_workspace_title_key UNIQUE(workspace_id,title)')
    c.execute('UPDATE access_version SET version=version+1 WHERE id=1')
    c.execute('DELETE FROM schema_migrations WHERE version=7')
