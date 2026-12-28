"""Additive A1 metadata. Canonical notes/objects/history are never rewritten."""


def migrate(c):
    c.execute('''
      ALTER TABLE jobs ADD COLUMN cancelled boolean NOT NULL DEFAULT false;
      CREATE TABLE knowledge_failures(
        id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        note_id uuid NOT NULL REFERENCES notes(id), wanted bigint NOT NULL,
        attempts int NOT NULL, code text NOT NULL CHECK(code='projection_failed'),
        created timestamptz NOT NULL DEFAULT now());
      CREATE INDEX knowledge_failures_note ON knowledge_failures(note_id,id DESC);
      CREATE TABLE knowledge_state(
        note_id uuid PRIMARY KEY, workspace_id uuid NOT NULL,
        revision bigint NOT NULL, content_sha256 text NOT NULL,
        projection_sha256 text NOT NULL, model_version text NOT NULL,
        policy_epoch bigint NOT NULL, embedded int NOT NULL, reused int NOT NULL,
        completed timestamptz NOT NULL DEFAULT now(),
        FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id));
      ALTER TABLE retrieval_chunks ADD COLUMN input_sha256 text;
      CREATE TABLE knowledge_legacy_inputs(
        note_id uuid REFERENCES notes(id), part int, input_sha256 text NOT NULL,
        PRIMARY KEY(note_id,part), FOREIGN KEY(note_id,part) REFERENCES chunks(note_id,part) ON DELETE CASCADE);
      CREATE TABLE knowledge_artifacts(
        id uuid PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces(id),
        kind text NOT NULL CHECK(kind IN ('wiki','summary','ontology')),
        status text NOT NULL DEFAULT 'invalidated' CHECK(status IN ('pending','current','invalidated')),
        generator_version text NOT NULL, policy_epoch bigint NOT NULL,
        payload jsonb NOT NULL, UNIQUE(workspace_id,id));
      CREATE TABLE knowledge_artifact_sources(
        artifact_id uuid NOT NULL, workspace_id uuid NOT NULL, note_id uuid NOT NULL,
        revision bigint NOT NULL, content_sha256 text NOT NULL, section_sha256 text NOT NULL,
        PRIMARY KEY(artifact_id,note_id),
        FOREIGN KEY(workspace_id,artifact_id) REFERENCES knowledge_artifacts(workspace_id,id) ON DELETE CASCADE,
        FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id));
      CREATE TABLE knowledge_artifact_dependencies(
        workspace_id uuid NOT NULL, artifact_id uuid NOT NULL, source_artifact_id uuid NOT NULL,
        PRIMARY KEY(artifact_id,source_artifact_id), CHECK(artifact_id<>source_artifact_id),
        FOREIGN KEY(workspace_id,artifact_id) REFERENCES knowledge_artifacts(workspace_id,id) ON DELETE CASCADE,
        FOREIGN KEY(workspace_id,source_artifact_id) REFERENCES knowledge_artifacts(workspace_id,id) ON DELETE CASCADE);
      CREATE FUNCTION invalidate_knowledge() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        -- Global access_version includes source edits, membership and revocation.
        -- Fail closed transitively, including artifacts whose source is an artifact.
        UPDATE knowledge_artifacts SET status='invalidated' WHERE status<>'invalidated';
        RETURN NULL;
      END $$;
      CREATE TRIGGER knowledge_policy_changed AFTER UPDATE ON access_version
        FOR EACH STATEMENT EXECUTE FUNCTION invalidate_knowledge();
      CREATE FUNCTION reset_knowledge_job() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.attempts=0 AND NEW.error IS NULL THEN
          NEW.cancelled=false;
          NEW.next_try=GREATEST(NEW.next_try,clock_timestamp()+interval '500 milliseconds');
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER knowledge_job_reset BEFORE INSERT OR UPDATE ON jobs
        FOR EACH ROW EXECUTE FUNCTION reset_knowledge_job();
    ''')
    # Resume through the existing outbox, without touching history or source bytes.
    c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes ON CONFLICT(note_id) DO NOTHING')


def rollback(c):
    c.execute('SELECT pg_advisory_xact_lock(1733,1)')
    # Never silently discard adopted provenance or downgrade permission fences.
    if c.execute('SELECT 1 FROM knowledge_artifacts LIMIT 1').fetchone():
        raise ValueError('Adopted artifact provenance prevents A1 downgrade')
    raise ValueError('A1 downgrade requires an independently reviewed backup/rollback plan; additive tables may remain')
