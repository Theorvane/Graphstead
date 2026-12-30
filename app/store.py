import contextlib, logging, time, uuid
from botocore.config import Config
from .markdown import targets
from .domain.titles import normalize, title_ok
from .infra.storage import db, graph, s3, embed, embed_many, vector, embedding_version, MODEL

# Internal identity capability: never populated from request data.
_COLLABORATION_WRITER = object()

logger = logging.getLogger('graphstead.store')

S3_CONNECT_TIMEOUT = 3
S3_READ_TIMEOUT = 5
S3_MAX_ATTEMPTS = 2
SLOW_TIMING_MS = 250.0

# Same-revision fanout must leave an in-flight external projection in charge.
REQUEUE_IF_UNCLAIMED = """ WHERE jobs.wanted<>excluded.wanted OR jobs.next_try<=clock_timestamp()
    OR NOT starts_with(coalesce(jobs.error,''),'claim:')"""

_DEFAULT_S3_CONFIG = Config(
    connect_timeout=S3_CONNECT_TIMEOUT,
    read_timeout=S3_READ_TIMEOUT,
    retries={'max_attempts': S3_MAX_ATTEMPTS, 'mode': 'standard'},
)
_COLLABORATION_S3_CONFIG = Config(
    connect_timeout=2,
    read_timeout=2,
    retries={'total_max_attempts': 1},
)


def log_storage_timing(operation, started):
    elapsed_ms = (time.monotonic() - started) * 1000.0
    if elapsed_ms >= SLOW_TIMING_MS:
        logger.warning('storage_timing operation=%s elapsed_ms=%.2f', operation, elapsed_ms)
    else:
        logger.debug('storage_timing operation=%s elapsed_ms=%.2f', operation, elapsed_ms)


def log_ambiguous_commit(operation):
    logger.warning('storage_cleanup_skipped operation=%s reason=ambiguous_commit', operation)


def s3_client(_source_writer=None):
    config = _COLLABORATION_S3_CONFIG if _source_writer is _COLLABORATION_WRITER else _DEFAULT_S3_CONFIG
    return s3(config=config)


def _cleanup_orphan_object(client, key):
    if not key:
        return
    started = time.monotonic()
    try:
        delete_object = getattr(client, 'delete_object', None)
        if delete_object is not None:
            delete_object(Bucket='wiki', Key=key)
    except Exception:
        # Best-effort cleanup must never mask the original authorization,
        # conflict, or database error.
        logger.warning('storage_cleanup_failed operation=s3_orphan_cleanup')
    finally:
        log_storage_timing('s3_orphan_cleanup', started)


def cleanup_note_objects(uploads):
    """Best-effort deletion of orphan S3 objects outside any DB transaction."""
    for client, key in uploads:
        _cleanup_orphan_object(client, key)


def _validate_note_input(title, body):
    if '\x00' in title or '\x00' in body:
        raise ValueError('Invalid character in note')
    title = title_ok(title)
    # Markdown is canonical source. Preserve Unicode composition and line endings.
    if len(body.encode()) > 262144:
        raise ValueError('Note exceeds 256 KiB')
    return title


def upload_note_object(note_id, rev, body, _source_writer=None, client=None, ledger=None):
    """Upload immutable note content to a unique S3 key outside any DB lock.

    When `ledger` is provided, `(target_client, key)` is appended BEFORE calling
    `put_object` so callers retain key ownership if `put_object` raises after
    the server accepted the write (e.g. read timeout / dropped response).
    """
    payload = body.encode()
    if len(payload) > 262144:
        raise ValueError('Note exceeds 256 KiB')
    key = f'notes/{note_id}/{rev}-{uuid.uuid4()}.md'
    target_client = client if client is not None else s3_client(_source_writer)
    if ledger is not None:
        ledger.append((target_client, key))
    started = time.monotonic()
    try:
        target_client.put_object(Bucket='wiki', Key=key, Body=payload, ContentType='text/markdown; charset=utf-8')
    except BaseException:
        if ledger is None:
            _cleanup_orphan_object(target_client, key)
        raise
    finally:
        log_storage_timing('s3_put_object', started)
    return target_client, key


def commit_uploaded_note(
    title,
    body,
    key,
    *,
    connection,
    note_id=None,
    expected=None,
    deleted=False,
    scope=None,
    parent_id=None,
    _source_writer=None,
    new_note_id=None,
    acquire_lock=True,
    verify_scope=True,
    run_org_fanout=True,
    stamp_scope=True,
    has_external_connection=False,
):
    """Commit already-uploaded note metadata using SQL only."""
    title = _validate_note_input(title, body)
    c = connection
    if acquire_lock and (note_id or scope is not None):
        from .workspace_migration import POLICY_LOCK
        c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    if verify_scope and scope is not None:
        scope.authenticate(c)
        if note_id:
            scope.require(note_id, 'write', c)
        else:
            scope.can_create(c)
            if parent_id:
                scope.require(parent_id, 'write', c)
    if note_id:
        n = c.execute('SELECT * FROM notes WHERE id=%s FOR UPDATE', (note_id,)).fetchone()
        if not n or n['deleted']:
            raise LookupError('Note not found')
        if c.execute('SELECT 1 FROM collaboration_documents WHERE note_id=%s', (note_id,)).fetchone():
            if _source_writer is not _COLLABORATION_WRITER or not has_external_connection or deleted:
                raise RuntimeError('collaboration_required')
            c.execute("SELECT set_config('graphstead.collaboration_note',%s,true)", (str(note_id),))
        if expected is None or int(expected) != n['rev']:
            raise RuntimeError('Revision conflict; reload before saving')
        rev = n['rev'] + 1
        target_id = str(note_id)
        c.execute('UPDATE notes SET title=%s,body=%s,rev=%s,deleted=%s,updated=now() WHERE id=%s', (title, body, rev, deleted, target_id))
    else:
        target_id = str(new_note_id or uuid.uuid4())
        rev = 1
        if scope is not None:
            from .workspace_migration import DEFAULT
            # New workspaces must not inherit legacy local-wiki egress
            # consent. No source_egress row is created for this source;
            # supported workspace-owned consent is a later explicit gate.
            source_id = 'local-wiki' if scope.principal.workspace_id == DEFAULT else 'workspace:' + scope.principal.workspace_id
            c.execute('INSERT INTO notes(id,title,body,workspace_id,parent_id,source_id) VALUES(%s,%s,%s,%s,%s,%s)',
                      (target_id, title, body, scope.principal.workspace_id, parent_id, source_id))
        else:
            c.execute('INSERT INTO notes(id,title,body) VALUES(%s,%s,%s)', (target_id, title, body))
    record_version(c, target_id, rev, title, key, deleted, scope=scope)
    c.execute('INSERT INTO jobs(note_id,wanted) VALUES(%s,%s) ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL', (target_id, rev))
    if run_org_fanout and c.execute('SELECT enabled FROM organization_settings WHERE id=1').fetchone()['enabled']:
        c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes WHERE NOT deleted ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,next_try=now(),error=NULL' + REQUEUE_IF_UNCLAIMED)
    if stamp_scope and scope is not None:
        scope.stamp(c)
    return target_id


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
    client=s3_client()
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
    title = _validate_note_input(title, body)
    custom_client = s3(config=_s3_config) if _s3_config is not None else None
    if connection is not None:
        # Preserve exact transactional collaboration writer behavior on caller-owned connections.
        with contextlib.nullcontext(connection) as c:
            if note_id or scope is not None:
                from .workspace_migration import POLICY_LOCK
                c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            if scope is not None:
                scope.authenticate(c)
                if note_id:
                    scope.require(note_id, 'write', c)
                else:
                    scope.can_create(c)
                    if parent_id:
                        scope.require(parent_id, 'write', c)
            if note_id:
                n = c.execute('SELECT * FROM notes WHERE id=%s FOR UPDATE', (note_id,)).fetchone()
                if not n or n['deleted']:
                    raise LookupError('Note not found')
                if c.execute('SELECT 1 FROM collaboration_documents WHERE note_id=%s', (note_id,)).fetchone():
                    if _source_writer is not _COLLABORATION_WRITER or deleted:
                        raise RuntimeError('collaboration_required')
                    c.execute("SELECT set_config('graphstead.collaboration_note',%s,true)", (str(note_id),))
                if expected is None or int(expected) != n['rev']:
                    raise RuntimeError('Revision conflict; reload before saving')
                target_id = str(note_id)
                rev = n['rev'] + 1
            else:
                target_id = str(uuid.uuid4())
                rev = 1
            uploaded_client, key = upload_note_object(target_id, rev, body, _source_writer=_source_writer, client=custom_client)
            try:
                if rev == 1:
                    if scope is not None:
                        from .workspace_migration import DEFAULT
                        source_id = 'local-wiki' if scope.principal.workspace_id == DEFAULT else 'workspace:' + scope.principal.workspace_id
                        c.execute('INSERT INTO notes(id,title,body,workspace_id,parent_id,source_id) VALUES(%s,%s,%s,%s,%s,%s)',
                                  (target_id, title, body, scope.principal.workspace_id, parent_id, source_id))
                    else:
                        c.execute('INSERT INTO notes(id,title,body) VALUES(%s,%s,%s)', (target_id, title, body))
                else:
                    c.execute('UPDATE notes SET title=%s,body=%s,rev=%s,deleted=%s,updated=now() WHERE id=%s', (title, body, rev, deleted, target_id))
                record_version(c, target_id, rev, title, key, deleted, scope=scope)
                c.execute('INSERT INTO jobs(note_id,wanted) VALUES(%s,%s) ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL', (target_id, rev))
                if c.execute('SELECT enabled FROM organization_settings WHERE id=1').fetchone()['enabled']:
                    c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes WHERE NOT deleted ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,next_try=now(),error=NULL' + REQUEUE_IF_UNCLAIMED)
                if scope is not None:
                    scope.stamp(c)
            except BaseException:
                _cleanup_orphan_object(uploaded_client, key)
                raise
        return target_id

    # Phase 1: Preflight authorization and precondition read without POLICY_LOCK.
    if note_id or scope is not None:
        with db() as c:
            if scope is not None:
                scope.authenticate(c)
                if note_id:
                    scope.require(note_id, 'write', c)
                else:
                    scope.can_create(c)
                    if parent_id:
                        scope.require(parent_id, 'write', c)
            if note_id:
                n = c.execute('SELECT rev, deleted FROM notes WHERE id=%s', (note_id,)).fetchone()
                if not n or n['deleted']:
                    raise LookupError('Note not found')
                if c.execute('SELECT 1 FROM collaboration_documents WHERE note_id=%s', (note_id,)).fetchone():
                    raise RuntimeError('collaboration_required')
                if expected is None or int(expected) != n['rev']:
                    raise RuntimeError('Revision conflict; reload before saving')
                target_id = str(note_id)
                planned_rev = n['rev'] + 1
            else:
                target_id = str(uuid.uuid4())
                planned_rev = 1
    else:
        target_id = str(uuid.uuid4())
        planned_rev = 1

    # Phase 2: Write immutable content to a unique key outside any DB transaction/lock.
    # Register key in ledger BEFORE put_object so accepted-then-timed-out writes
    # are still cleaned up on certain rollback, while ambiguous COMMIT failures
    # never delete potentially live committed objects.
    uploaded_ledger = []
    commit_attempted = False
    try:
        _uploaded_client, uploaded_key = upload_note_object(
            target_id, planned_rev, body, _source_writer=_source_writer, client=custom_client, ledger=uploaded_ledger
        )

        # Phase 3: Short SQL-only commit transaction under ExclusiveLock(POLICY_LOCK).
        lock_started = None
        try:
            with db() as c:
                if note_id or scope is not None:
                    from .workspace_migration import POLICY_LOCK
                    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                    lock_started = time.monotonic()
                saved_id = commit_uploaded_note(
                    title,
                    body,
                    uploaded_key,
                    connection=c,
                    note_id=note_id,
                    expected=expected,
                    deleted=deleted,
                    scope=scope,
                    parent_id=parent_id,
                    _source_writer=_source_writer,
                    new_note_id=target_id,
                    acquire_lock=False,
                    has_external_connection=False,
                )
                commit_attempted = True
            return saved_id
        finally:
            if lock_started is not None:
                log_storage_timing('policy_lock_save', lock_started)
    except BaseException:
        if commit_attempted:
            log_ambiguous_commit('policy_lock_save')
        else:
            cleanup_note_objects(uploaded_ledger)
        raise
def reindex():
    with db() as c:
        c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL' + REQUEUE_IF_UNCLAIMED)
