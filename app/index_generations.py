"""Durable staged model generations; one existing worker, atomic SQL publication."""
import contextlib
import re
from uuid import UUID, uuid4
from fastapi import HTTPException
from .chunking import sections
from .domain.knowledge import identity
from .workspace_migration import POLICY_LOCK
from .infra import embedding_provider as provider

TABLES = ('chunks', 'knowledge_legacy_inputs', 'retrieval_chunks', 'knowledge_state')
MAX_GENERATIONS = 4
MAX_NOTES = 5000
MAX_BYTES = 32 * 1024 * 1024


def base_schema(c):
    name = c.execute('SELECT current_schema() AS name').fetchone()['name']
    if not re.fullmatch(r'[a-z_][a-z0-9_]*', name): raise RuntimeError('unsupported_schema')
    return name


def schema(gid): return 'knowledge_gen_' + UUID(str(gid)).hex


def sources(c, workspace):
    notes = c.execute('SELECT * FROM notes WHERE workspace_id=%s ORDER BY id', (workspace,)).fetchall()
    if len(notes) > MAX_NOTES or sum(len(n['body'].encode()) for n in notes) > MAX_BYTES:
        raise HTTPException(409, 'Generation corpus capacity exceeded')
    return notes


def create_stage(c, gid):
    target = schema(gid); base = base_schema(c)
    c.execute(f'CREATE SCHEMA {target}')
    for table in TABLES:
        c.execute(f'CREATE TABLE {target}.{table} (LIKE {base}.{table} INCLUDING ALL)')
    # LIKE copies indexes/checks but not this delete-cascade dependency.
    c.execute(f'ALTER TABLE {target}.knowledge_legacy_inputs ADD FOREIGN KEY(note_id,part) REFERENCES {target}.chunks(note_id,part) ON DELETE CASCADE')


@contextlib.contextmanager
def stage_connection(c, gid):
    base = base_schema(c)
    c.execute(f'SET LOCAL search_path TO {schema(gid)},{base},public')
    try: yield c
    finally: c.execute(f'SET LOCAL search_path TO {base},public')


def record_source(c, gid, note, epoch):
    item = identity(note, epoch)
    c.execute('''INSERT INTO index_generation_sources(generation_id,workspace_id,note_id,revision,content_sha256,projection_sha256,deleted)
      VALUES(%s,%s,%s,%s,%s,%s,%s) ON CONFLICT(generation_id,note_id) DO UPDATE SET
      revision=excluded.revision,content_sha256=excluded.content_sha256,projection_sha256=excluded.projection_sha256,deleted=excluded.deleted''',
      (gid, note['workspace_id'], note['id'], note['rev'], item['content_sha256'], item['projection_sha256'], note['deleted']))


def capture_current(c, generation):
    """Snapshot current projection data for fail-closed rollback, never source writes."""
    gid = generation['id']; target = schema(gid); base = base_schema(c); wid = generation['workspace_id']
    for table in reversed(TABLES): c.execute(f'DELETE FROM {target}.{table}')
    for table in TABLES:
        c.execute(f'INSERT INTO {target}.{table} SELECT t.* FROM {base}.{table} t JOIN notes n ON n.id=t.note_id WHERE n.workspace_id=%s', (wid,))
    c.execute('DELETE FROM index_generation_sources WHERE generation_id=%s', (gid,))
    for note in sources(c, wid): record_source(c, gid, note, 0)


def active(c, workspace):
    return c.execute('''SELECT g.* FROM index_generation_heads h JOIN index_generations g ON g.id=h.generation_id
      WHERE h.workspace_id=%s''', (workspace,)).fetchone()


def ensure_active(c, workspace, model, profile=32):
    c.execute('SELECT id FROM workspaces WHERE id=%s FOR UPDATE', (workspace,))
    current = active(c, workspace)
    if not current:
        gid = str(uuid4())
        c.execute("INSERT INTO index_generations(id,workspace_id,model_version,batch_size,status) VALUES(%s,%s,%s,%s,'published')", (gid, workspace, model if model != 'none' else 'uninitialized',profile))
        create_stage(c, gid)
        c.execute('INSERT INTO index_generation_heads VALUES(%s,%s)', (workspace, gid))
        current = active(c, workspace)
    if current['model_version'] == 'uninitialized' and model not in ('none', 'uninitialized'):
        if c.execute('SELECT 1 FROM knowledge_state k JOIN notes n ON n.id=k.note_id WHERE n.workspace_id=%s AND NOT n.deleted LIMIT 1', (workspace,)).fetchone():
            raise RuntimeError('generation_transition_required')
        c.execute('UPDATE index_generations SET model_version=%s,batch_size=%s WHERE id=%s', (model, profile,current['id']))
        current = dict(current, model_version=model,batch_size=profile)
    return current


def building(c, workspace):
    return c.execute("SELECT * FROM index_generations WHERE workspace_id=%s AND status='building'", (workspace,)).fetchone()


def purge_deleted(c, note):
    for table in reversed(TABLES): c.execute(f'DELETE FROM {table} WHERE note_id=%s', (note['id'],))
    for row in c.execute('SELECT id FROM index_generations WHERE workspace_id=%s', (note['workspace_id'],)).fetchall():
        for table in reversed(TABLES): c.execute(f'DELETE FROM {schema(row["id"])}.{table} WHERE note_id=%s', (note['id'],))


def validate(c, generation):
    """Caller holds exclusive live policy gate; every canonical source must match."""
    notes = sources(c, generation['workspace_id']); target = schema(generation['id'])
    manifests = {str(x['note_id']): x for x in c.execute('SELECT * FROM index_generation_sources WHERE generation_id=%s', (generation['id'],))}
    states = {str(x['note_id']): x for x in c.execute(f'SELECT * FROM {target}.knowledge_state')}
    if set(manifests) != {str(n['id']) for n in notes}: return False
    if not set(states)<=set(manifests) or any(str(row['workspace_id'])!=str(generation['workspace_id']) for row in states.values()): return False
    # A candidate cannot cut over while any workspace source still has pending,
    # cancelled or failed projection work in the durable queue.
    if c.execute('SELECT 1 FROM jobs j JOIN notes n ON n.id=j.note_id WHERE n.workspace_id=%s LIMIT 1',
                 (generation['workspace_id'],)).fetchone(): return False
    expected_chunks = {}; expected_retrieval = {}
    for note in notes:
        nid = str(note['id']); item = identity(note, 0); saved = manifests[nid]
        if any(saved[key] != item[key] for key in ('revision', 'content_sha256', 'projection_sha256')) or saved['deleted'] != note['deleted']:
            return False
        state = states.get(nid)
        if note['deleted']:
            if state is not None: return False
            continue
        if not state or str(state['workspace_id']) != str(note['workspace_id']) or state['model_version'] != generation['model_version']:
            return False
        if any(state[key] != item[key] for key in ('revision', 'content_sha256', 'projection_sha256')): return False
        text = note['title'] + '\n' + note['body']
        expected_chunks[nid] = {i for i, _ in enumerate(range(0, max(1, len(text)), 600))}
        expected_retrieval[nid] = {i for i, _ in enumerate(sections(note['body']))}
    expected_tables = {
        'chunks': expected_chunks,
        'knowledge_legacy_inputs': expected_chunks,
        'retrieval_chunks': expected_retrieval,
    }
    for table, expected in expected_tables.items():
        actual = {}
        for row in c.execute(f'SELECT note_id,part FROM {target}.{table}'):
            actual.setdefault(str(row['note_id']), set()).add(row['part'])
        if actual != expected:return False
    if c.execute(f'SELECT 1 FROM {target}.retrieval_chunks WHERE model_version<>%s LIMIT 1', (generation['model_version'],)).fetchone(): return False
    if c.execute(f'''SELECT 1 FROM {target}.retrieval_chunks r JOIN index_generation_sources s ON s.note_id=r.note_id
      WHERE s.generation_id=%s AND r.rev<>s.revision LIMIT 1''',(generation['id'],)).fetchone():return False
    if provider.is_external_generation_model(generation['model_version']):
        if not provider.validate_generation_policy(c, generation): return False
    return True


def publish(c, generation):
    if not validate(c, generation): raise HTTPException(409, 'Generation sources are incomplete or changed')
    target = schema(generation['id']); base = base_schema(c); wid = generation['workspace_id']
    c.execute("SELECT set_config('graphstead.index_writer',%s,true)",(str(generation['id']),))
    c.execute("SELECT set_config('graphstead.index_publication',%s,true)",(str(generation['id']),))
    # This transaction replaces the whole workspace projection and head together.
    # Readers observe the complete old or complete new SQL snapshot, never halves.
    for table in reversed(TABLES):
        c.execute(f'DELETE FROM {base}.{table} t USING notes n WHERE n.id=t.note_id AND n.workspace_id=%s', (wid,))
    for table in TABLES: c.execute(f'INSERT INTO {base}.{table} SELECT * FROM {target}.{table}')
    c.execute('''UPDATE notes n SET indexed=n.rev FROM index_generation_sources s
      WHERE s.generation_id=%s AND s.note_id=n.id AND s.revision=n.rev''', (generation['id'],))
    c.execute("UPDATE index_generations SET status='retired' WHERE workspace_id=%s AND status='published'", (wid,))
    c.execute("UPDATE index_generations SET status='published',published=clock_timestamp() WHERE id=%s", (generation['id'],))
    c.execute('UPDATE index_generation_heads SET generation_id=%s WHERE workspace_id=%s', (generation['id'], wid))
    # Also fence an A->B->A switch during a buffered response, not merely a
    # head comparison at its ends. This is invalidation, never a source grant.
    c.execute('UPDATE access_version SET version=version+1 WHERE id=1')


def migrate(c):
    c.execute('''CREATE TABLE index_generations(
      id uuid PRIMARY KEY,workspace_id uuid NOT NULL REFERENCES workspaces(id),model_version text NOT NULL,
      batch_size int NOT NULL DEFAULT 32 CHECK(batch_size IN (8,16,32)),
      status text NOT NULL CHECK(status IN ('building','published','retired')),
      created timestamptz NOT NULL DEFAULT now(),published timestamptz,UNIQUE(workspace_id,id));
      CREATE UNIQUE INDEX index_generation_build ON index_generations(workspace_id) WHERE status='building';
      CREATE UNIQUE INDEX index_generation_published ON index_generations(workspace_id) WHERE status='published';
      CREATE TABLE index_generation_heads(workspace_id uuid PRIMARY KEY REFERENCES workspaces(id),generation_id uuid NOT NULL,
        FOREIGN KEY(workspace_id,generation_id) REFERENCES index_generations(workspace_id,id));
      CREATE TABLE index_generation_sources(generation_id uuid NOT NULL,workspace_id uuid NOT NULL,note_id uuid NOT NULL,
        revision bigint NOT NULL,content_sha256 text NOT NULL,projection_sha256 text NOT NULL,deleted boolean NOT NULL,
        PRIMARY KEY(generation_id,note_id),FOREIGN KEY(workspace_id,generation_id) REFERENCES index_generations(workspace_id,id) ON DELETE CASCADE,
        FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id));''')
    for row in c.execute('SELECT id FROM workspaces ORDER BY id').fetchall():
        versions = c.execute('SELECT DISTINCT k.model_version FROM knowledge_state k JOIN notes n ON n.id=k.note_id WHERE n.workspace_id=%s AND NOT n.deleted', (row['id'],)).fetchall()
        model = versions[0]['model_version'] if len(versions) == 1 else 'uninitialized'
        ensure_active(c, row['id'], model)
    c.execute('''CREATE FUNCTION guard_index_generation() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE nid uuid; wid uuid; writer uuid; expected text;
      BEGIN
        IF TG_OP='DELETE' THEN nid=OLD.note_id; ELSE nid=NEW.note_id; END IF;
        SELECT workspace_id INTO wid FROM notes WHERE id=nid;
        IF TG_OP='DELETE' AND EXISTS(SELECT 1 FROM notes WHERE id=nid AND deleted) THEN RETURN OLD; END IF;
        writer=NULLIF(current_setting('graphstead.index_writer',true),'')::uuid;
        SELECT g.model_version INTO expected FROM index_generations g JOIN index_generation_heads h ON h.workspace_id=g.workspace_id
          WHERE g.workspace_id=wid AND g.id=writer AND (h.generation_id=g.id OR
            (current_setting('graphstead.index_publication',true)=g.id::text AND g.status IN ('building','retired')));
        IF expected IS NULL THEN RAISE EXCEPTION 'index_generation_required' USING ERRCODE='55000'; END IF;
        IF TG_OP<>'DELETE' AND TG_TABLE_NAME IN ('knowledge_state','retrieval_chunks') THEN
          IF NEW.model_version<>expected AND NOT EXISTS(SELECT 1 FROM notes WHERE id=nid AND deleted) THEN
            RAISE EXCEPTION 'index_generation_mismatch' USING ERRCODE='55000';
          END IF;
        END IF;
        IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
      END $$;''')
    for table in TABLES:
        c.execute(f'CREATE TRIGGER index_generation_guard BEFORE INSERT OR UPDATE OR DELETE ON {table} FOR EACH ROW EXECUTE FUNCTION guard_index_generation()')
