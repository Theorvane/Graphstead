import contextlib, uuid
from .markdown import targets
from .domain.titles import normalize, title_ok
from .infra.storage import db, graph, s3, embed, embed_many, vector, embedding_version, MODEL

# Internal identity capability: never populated from request data.
_COLLABORATION_WRITER = object()

def links(body):
    return targets(body)
def initialize():
    from .owner_setup import environment_hash, initialize_setup
    owner_hash=environment_hash()
    with db() as c:
        c.execute('CREATE EXTENSION IF NOT EXISTS vector')
        c.execute('CREATE EXTENSION IF NOT EXISTS pg_trgm')
        c.execute('''CREATE TABLE IF NOT EXISTS notes(id uuid PRIMARY KEY,title text UNIQUE NOT NULL,body text NOT NULL,rev bigint NOT NULL DEFAULT 1,deleted boolean NOT NULL DEFAULT false,updated timestamptz NOT NULL DEFAULT now(),indexed bigint NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS versions(note_id uuid NOT NULL,rev bigint NOT NULL,title text NOT NULL,object_key text NOT NULL,deleted boolean NOT NULL,PRIMARY KEY(note_id,rev));
        CREATE TABLE IF NOT EXISTS jobs(note_id uuid PRIMARY KEY REFERENCES notes(id),wanted bigint NOT NULL,attempts int NOT NULL DEFAULT 0,next_try timestamptz NOT NULL DEFAULT now(),error text);
        CREATE TABLE IF NOT EXISTS chunks(note_id uuid REFERENCES notes(id),part int,embedding vector(384) NOT NULL,PRIMARY KEY(note_id,part));
        CREATE TABLE IF NOT EXISTS sessions(token text PRIMARY KEY,csrf text NOT NULL,expires timestamptz NOT NULL);
        CREATE TABLE IF NOT EXISTS attempts(ip text,at timestamptz NOT NULL DEFAULT now());
        CREATE INDEX IF NOT EXISTS notes_trgm ON notes USING gin ((title || ' ' || body) gin_trgm_ops);''')
        from .migrations import migrate
        migrate(c)
        # Record ownership in the migration transaction, before optional stores
        # can fail startup. A retry without env credentials cannot reopen setup.
        initialize_setup(owner_hash,c)
    client=s3()
    try: client.head_bucket(Bucket='wiki')
    except client.exceptions.ClientError: client.create_bucket(Bucket='wiki')
    client.put_bucket_versioning(Bucket='wiki',VersioningConfiguration={'Status':'Enabled'})
    with graph() as g:
        g.execute_query('CREATE CONSTRAINT note_id IF NOT EXISTS FOR (n:Note) REQUIRE n.id IS UNIQUE')
def record_version(c, note_id, rev, title, key, deleted, scope=None):
    actor_id = scope.principal.user_id if scope is not None else None
    c.execute('INSERT INTO versions VALUES(%s,%s,%s,%s,%s)', (note_id, rev, title, key, deleted))
    c.execute('INSERT INTO version_metadata(note_id,rev,actor_id) VALUES(%s,%s,%s)', (note_id, rev, actor_id))


def save(title, body, note_id=None, expected=None, deleted=False, connection=None, scope=None, parent_id=None, _source_writer=None, _s3_config=None):
    if '\x00' in title or '\x00' in body:
        raise ValueError('Invalid character in note')
    title=title_ok(title)
    # Markdown is canonical source. Preserve Unicode composition and line endings.
    if len(body.encode())>262144: raise ValueError('Note exceeds 256 KiB')
    with (contextlib.nullcontext(connection) if connection is not None else db()) as c:
        # Every existing-ID writer shares opt-in's lock order, including internal
        # callers without an HTTP scope. The DB trigger also fences older binaries.
        if note_id:
            from .workspace_migration import POLICY_LOCK
            c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
        if scope is not None:
            from .workspace_migration import POLICY_LOCK
            c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
            scope.authenticate(c)
            if note_id:scope.require(note_id,'write',c)
            else:
                scope.can_create(c)
                if parent_id:scope.require(parent_id,'write',c)
        if note_id:
            note_id=str(uuid.UUID(str(note_id)))
            n=c.execute('SELECT * FROM notes WHERE id=%s FOR UPDATE',(note_id,)).fetchone()
            if not n or n['deleted']: raise LookupError('Note not found')
            if c.execute('SELECT 1 FROM collaboration_documents WHERE note_id=%s',(note_id,)).fetchone():
                if _source_writer is not _COLLABORATION_WRITER or connection is None or deleted:
                    raise RuntimeError('collaboration_required')
                c.execute("SELECT set_config('graphstead.collaboration_note',%s,true)",(str(note_id),))
            if expected is None or int(expected)!=n['rev']: raise RuntimeError('Revision conflict; reload before saving')
            rev=n['rev']+1
        else:
            note_id=str(uuid.uuid4()); rev=1
        # Write immutable content first. A failed metadata commit can only leave
        # an orphan object, never a metadata revision with missing content.
        key=f'notes/{note_id}/{rev}-{uuid.uuid4()}.md'
        if _s3_config is not None:
            client=s3(config=_s3_config)
        elif _source_writer is _COLLABORATION_WRITER:
            from botocore.config import Config
            client=s3(config=Config(connect_timeout=2,read_timeout=2,retries={'total_max_attempts':1}))
        else:client=s3()
        client.put_object(Bucket='wiki',Key=key,Body=body.encode(),ContentType='text/markdown; charset=utf-8')
        if rev==1:
            if scope is not None:
                from .workspace_migration import DEFAULT
                # New workspaces must not inherit legacy local-wiki egress
                # consent. No source_egress row is created for this source;
                # supported workspace-owned consent is a later explicit gate.
                source_id='local-wiki' if scope.principal.workspace_id==DEFAULT else 'workspace:'+scope.principal.workspace_id
                c.execute('INSERT INTO notes(id,title,body,workspace_id,parent_id,source_id) VALUES(%s,%s,%s,%s,%s,%s)',(note_id,title,body,scope.principal.workspace_id,parent_id,source_id))
            else:c.execute('INSERT INTO notes(id,title,body) VALUES(%s,%s,%s)',(note_id,title,body))
        else:
            c.execute('UPDATE notes SET title=%s,body=%s,rev=%s,deleted=%s,updated=now() WHERE id=%s',(title,body,rev,deleted,note_id))
        record_version(c, note_id, rev, title, key, deleted, scope=scope)
        c.execute('INSERT INTO jobs(note_id,wanted) VALUES(%s,%s) ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL',(note_id,rev))
        if c.execute('SELECT enabled FROM organization_settings WHERE id=1').fetchone()['enabled']:
            c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes WHERE NOT deleted ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,next_try=now(),error=NULL')
        if scope is not None:scope.stamp(c)
    return str(note_id)
def reindex():
    with db() as c:
        c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL')
