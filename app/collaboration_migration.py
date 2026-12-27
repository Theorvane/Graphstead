"""Additive, default-off collaboration storage; no note is opted in by migration."""


def migrate(c):
    c.execute('''
      CREATE TABLE collaboration_documents(
        note_id uuid PRIMARY KEY REFERENCES notes(id),
        workspace_id uuid NOT NULL,
        epoch uuid NOT NULL UNIQUE,
        protocol int NOT NULL DEFAULT 1 CHECK(protocol=1),
        seed_rev bigint NOT NULL,
        head bigint NOT NULL DEFAULT 0 CHECK(head>=0),
        checkpoint_seq bigint NOT NULL DEFAULT 0 CHECK(checkpoint_seq<=head),
        checkpoint bytea NOT NULL CHECK(octet_length(checkpoint)<=8388608),
        checkpoint_hash text NOT NULL,
        materialized_rev bigint NOT NULL,
        log_bytes bigint NOT NULL DEFAULT 0 CHECK(log_bytes BETWEEN 0 AND 16777216),
        UNIQUE(note_id,epoch),
        FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id));
      CREATE TABLE collaboration_updates(
        note_id uuid NOT NULL REFERENCES collaboration_documents(note_id),
        epoch uuid NOT NULL,
        seq bigint NOT NULL CHECK(seq>0),
        operation uuid NOT NULL,
        actor uuid NOT NULL REFERENCES app_users(id),
        payload bytea CHECK(octet_length(payload)<=393216),
        payload_hash text NOT NULL,
        revision bigint NOT NULL,
        created timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY(note_id,seq), UNIQUE(note_id,operation),
        FOREIGN KEY(note_id,epoch) REFERENCES collaboration_documents(note_id,epoch));
      CREATE FUNCTION collaboration_log_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Collaboration log is append-only' USING ERRCODE='55000'; END $$;
      CREATE TRIGGER collaboration_log_immutable BEFORE UPDATE OR DELETE ON collaboration_updates
        FOR EACH ROW EXECUTE FUNCTION collaboration_log_immutable();
      CREATE TABLE collaboration_leases(
        id uuid PRIMARY KEY, note_id uuid NOT NULL REFERENCES collaboration_documents(note_id),
        user_id uuid NOT NULL REFERENCES app_users(id), session_hash text NOT NULL,
        expires timestamptz NOT NULL);
      CREATE INDEX collaboration_lease_expiry ON collaboration_leases(expires);
      CREATE TABLE collaboration_rates(
        user_id uuid PRIMARY KEY REFERENCES app_users(id),
        start_time timestamptz NOT NULL DEFAULT now(), frames int NOT NULL DEFAULT 0,
        bytes bigint NOT NULL DEFAULT 0);
      CREATE FUNCTION collaboration_write_fence() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF EXISTS(SELECT 1 FROM collaboration_documents WHERE note_id=OLD.id)
           AND current_setting('graphstead.collaboration_note',true) IS DISTINCT FROM OLD.id::text THEN
          RAISE EXCEPTION 'collaboration_required' USING ERRCODE='55000';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER collaboration_write_fence BEFORE UPDATE OF title,body,rev,deleted ON notes
        FOR EACH ROW EXECUTE FUNCTION collaboration_write_fence();
    ''')
