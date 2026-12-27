"""Additive artifact versions, live projections and single-use adoption intents."""


def migrate(c):
    c.execute('''
      CREATE TABLE artifact_identifiers(
        workspace_id uuid NOT NULL REFERENCES workspaces(id),artifact_id uuid NOT NULL,last_version bigint NOT NULL CHECK(last_version>0),
        PRIMARY KEY(workspace_id,artifact_id));
      CREATE TABLE artifact_versions(
        workspace_id uuid NOT NULL REFERENCES workspaces(id), artifact_id uuid NOT NULL,
        version bigint NOT NULL CHECK(version>0), kind text NOT NULL CHECK(kind IN ('wiki','summary','ontology')),
        rule_version text NOT NULL, schema_version text NOT NULL, payload jsonb NOT NULL,
        payload_sha256 text NOT NULL, intent_sha256 text NOT NULL, publisher_id uuid NOT NULL REFERENCES app_users(id),
        observed_epoch bigint NOT NULL, created timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY(workspace_id,artifact_id,version),FOREIGN KEY(workspace_id,artifact_id)
          REFERENCES artifact_identifiers(workspace_id,artifact_id));
      CREATE TABLE artifact_heads(
        workspace_id uuid NOT NULL,artifact_id uuid NOT NULL,version bigint NOT NULL,
        status text NOT NULL CHECK(status IN ('current','invalidated')),
        PRIMARY KEY(workspace_id,artifact_id),FOREIGN KEY(workspace_id,artifact_id,version)
          REFERENCES artifact_versions(workspace_id,artifact_id,version) ON DELETE CASCADE);
      CREATE TABLE artifact_sources(
        workspace_id uuid NOT NULL,artifact_id uuid NOT NULL,version bigint NOT NULL,note_id uuid NOT NULL,
        revision bigint NOT NULL,content_sha256 text NOT NULL,projection_sha256 text NOT NULL,sections jsonb NOT NULL,
        PRIMARY KEY(workspace_id,artifact_id,version,note_id),
        FOREIGN KEY(workspace_id,artifact_id,version) REFERENCES artifact_versions(workspace_id,artifact_id,version) ON DELETE CASCADE,
        FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id));
      CREATE TABLE artifact_dependencies(
        workspace_id uuid NOT NULL,artifact_id uuid NOT NULL,version bigint NOT NULL,
        dependency_id uuid NOT NULL,dependency_version bigint NOT NULL,
        PRIMARY KEY(workspace_id,artifact_id,version,dependency_id),CHECK(artifact_id<>dependency_id),
        FOREIGN KEY(workspace_id,artifact_id,version) REFERENCES artifact_versions(workspace_id,artifact_id,version) ON DELETE CASCADE,
        FOREIGN KEY(workspace_id,dependency_id,dependency_version) REFERENCES artifact_versions(workspace_id,artifact_id,version) ON DELETE CASCADE);
      CREATE TABLE artifact_publications(
        workspace_id uuid NOT NULL,request_id uuid NOT NULL,user_id uuid NOT NULL REFERENCES app_users(id),
        artifact_id uuid NOT NULL,version bigint NOT NULL,intent_sha256 text NOT NULL,
        PRIMARY KEY(workspace_id,user_id,request_id),FOREIGN KEY(workspace_id,artifact_id)
          REFERENCES artifact_identifiers(workspace_id,artifact_id));
      CREATE TABLE artifact_adoptions(
        token_sha256 text PRIMARY KEY,workspace_id uuid NOT NULL,user_id uuid NOT NULL REFERENCES app_users(id),
        session_sha256 text NOT NULL,artifact_id uuid NOT NULL,version bigint NOT NULL,
        observed_epoch bigint NOT NULL,intent jsonb NOT NULL,diff_sha256 text NOT NULL,
        expires timestamptz NOT NULL,created timestamptz NOT NULL DEFAULT clock_timestamp(),
        consumed boolean NOT NULL DEFAULT false,result jsonb,
        FOREIGN KEY(workspace_id,artifact_id,version) REFERENCES artifact_versions(workspace_id,artifact_id,version) ON DELETE CASCADE);
      CREATE INDEX artifact_adoption_budget ON artifact_adoptions(workspace_id,user_id,created);
      CREATE TABLE artifact_action_attempts(
        workspace_id uuid NOT NULL REFERENCES workspaces(id),user_id uuid NOT NULL REFERENCES app_users(id),
        action text NOT NULL CHECK(action IN ('preview','confirm')),created timestamptz NOT NULL DEFAULT clock_timestamp());
      CREATE INDEX artifact_attempt_budget ON artifact_action_attempts(workspace_id,user_id,action,created);
      CREATE FUNCTION immutable_artifact_version() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'immutable_artifact_version' USING ERRCODE='55000'; END $$;
      CREATE TRIGGER artifact_version_immutable BEFORE UPDATE ON artifact_versions
        FOR EACH ROW EXECUTE FUNCTION immutable_artifact_version();
      CREATE TRIGGER artifact_source_immutable BEFORE UPDATE ON artifact_sources
        FOR EACH ROW EXECUTE FUNCTION immutable_artifact_version();
      CREATE TRIGGER artifact_dependency_immutable BEFORE UPDATE ON artifact_dependencies
        FOR EACH ROW EXECUTE FUNCTION immutable_artifact_version();
      CREATE FUNCTION invalidate_artifact_dependents() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.version<>OLD.version THEN
          WITH RECURSIVE affected(artifact_id,version) AS (
            SELECT artifact_id,version FROM artifact_dependencies WHERE workspace_id=NEW.workspace_id
              AND dependency_id=NEW.artifact_id AND dependency_version<>NEW.version
            UNION SELECT d.artifact_id,d.version FROM artifact_dependencies d JOIN affected a
              ON d.dependency_id=a.artifact_id AND d.dependency_version=a.version WHERE d.workspace_id=NEW.workspace_id
          ) UPDATE artifact_heads h SET status='invalidated' FROM affected a
            WHERE h.workspace_id=NEW.workspace_id AND h.artifact_id=a.artifact_id AND h.version=a.version;
        END IF;
        RETURN NULL;
      END $$;
      CREATE TRIGGER artifact_head_replaced AFTER UPDATE OF version ON artifact_heads
        FOR EACH ROW EXECUTE FUNCTION invalidate_artifact_dependents();
      CREATE FUNCTION purge_deleted_artifacts() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.rev IS DISTINCT FROM OLD.rev OR NEW.body IS DISTINCT FROM OLD.body
            OR NEW.title IS DISTINCT FROM OLD.title OR NEW.deleted IS DISTINCT FROM OLD.deleted THEN
          UPDATE artifact_heads h SET status='invalidated' WHERE EXISTS(SELECT 1 FROM artifact_sources s
            WHERE s.workspace_id=h.workspace_id AND s.artifact_id=h.artifact_id
              AND s.version=h.version AND s.note_id=NEW.id);
        END IF;
        IF NEW.deleted THEN
          -- Every version stores its complete transitive canonical closure.
          DELETE FROM artifact_versions v WHERE EXISTS(SELECT 1 FROM artifact_sources s
            WHERE s.workspace_id=v.workspace_id AND s.artifact_id=v.artifact_id
              AND s.version=v.version AND s.note_id=NEW.id);
        END IF;
        RETURN NULL;
      END $$;
      CREATE TRIGGER artifact_source_deleted AFTER UPDATE OF deleted,rev,title,body ON notes
        FOR EACH ROW EXECUTE FUNCTION purge_deleted_artifacts();
    ''')


def rollback(c):
    # Never silently remove immutable provenance or adoption receipts/fences.
    raise ValueError('Artifact downgrade requires an independently reviewed backup/rollback plan; additive tables may remain')
