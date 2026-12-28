"""Transactional collaboration commands. PostgreSQL, never a room cache, is truth."""
import hashlib
import time
import uuid
from contextlib import contextmanager
from psycopg.errors import LockNotAvailable, QueryCanceled

from .domain.collaboration import MAX_LOG, MAX_STATE, SyncError, decode, encode, frontier
from .infra.collaboration_codec import run_codec
from .infra.storage import db as database
from .workspace_migration import POLICY_LOCK


def db():
    return database(connect_timeout=3, options='-c statement_timeout=10000 -c lock_timeout=3000')


def checksum(value):
    return hashlib.sha256(value).hexdigest()


def session_deadline(c, scope):
    # Start the local budget BEFORE the SQL round trip: query/result delays must
    # shorten the grant, never extend it. No transaction-start timestamp/cache.
    started = time.monotonic()
    row = c.execute('''SELECT extract(epoch FROM expires-clock_timestamp()) AS remaining
      FROM sessions WHERE token=%s AND user_id=%s''',
                    (scope.state['auth_session'], scope.principal.user_id)).fetchone()
    deadline = started + float(row['remaining']) if row else started
    if time.monotonic() >= deadline:
        raise SyncError('unauthorized')
    return deadline


def authorize(c, scope, note_id, action='read'):
    # WebSocket state always carries the cookie's digest. A bare Principal or MCP
    # principal must not acquire a long-lived browser sync capability.
    if not scope.state or not scope.state.get('auth_session') or scope.principal.token_id:
        raise SyncError('unauthorized')
    scope.authenticate(c)
    scope.require(note_id, action, c)
    # Permission SQL and ancestry traversal can consume the remaining lifetime.
    # This must be the LAST authorization operation, after all slow lookups.
    return session_deadline(c, scope)


@contextmanager
def transaction(scope, note_id, action='read', exclusive=True):
    try:
        with db() as c:
            c.execute("SET LOCAL lock_timeout='3s'")
            c.execute("SET LOCAL statement_timeout='10s'")
            name = 'pg_advisory_xact_lock' if exclusive else 'pg_advisory_xact_lock_shared'
            c.execute('SELECT '+name+'(%s)', (POLICY_LOCK,))
            authorize(c, scope, note_id, action)
            yield c
            # The DB context commits synchronously immediately after this final
            # authorization. No stamp/query/await is allowed between it and commit.
            authorize(c, scope, note_id, action)
    except (LockNotAvailable, QueryCanceled):
        # Only known DB deadlines become a retryable protocol error. Never echo
        # driver text or turn contention into a grant/commit acknowledgement.
        raise SyncError('storage_unavailable') from None


def owner_preflight(scope, note_id):
    # Denial needs no mutation lock. This check is not a grant: enable repeats
    # live authorization and admin checks inside the original exclusive gate.
    try:
        with db() as c:
            authorize(c, scope, note_id, 'write')
            scope.admin(c)
    except (LockNotAvailable, QueryCanceled):
        raise SyncError('storage_unavailable') from None


def document(c, note_id, epoch=None):
    row = c.execute('SELECT * FROM collaboration_documents WHERE note_id=%s', (note_id,)).fetchone()
    if not row:
        raise SyncError('not_enabled')
    if epoch is not None and str(row['epoch']) != epoch:
        raise SyncError('epoch_changed')
    return row


def materialize(c, row, update=None):
    checkpoint = bytes(row['checkpoint'])
    if checksum(checkpoint) != row['checkpoint_hash']:
        raise SyncError('storage_unavailable')
    suffix = c.execute('SELECT seq,payload,payload_hash FROM collaboration_updates WHERE note_id=%s AND seq>%s ORDER BY seq LIMIT 65',
                       (row['note_id'], row['checkpoint_seq'])).fetchall()
    if (len(suffix) > 64 or len(suffix) != row['head'] - row['checkpoint_seq']
            or any(r['seq'] != row['checkpoint_seq'] + i + 1 for i, r in enumerate(suffix))):
        raise SyncError('storage_unavailable')
    if any(r['payload'] is None or checksum(bytes(r['payload'])) != r['payload_hash'] for r in suffix):
        raise SyncError('storage_unavailable')
    history = [encode(checkpoint)] + [encode(bytes(r['payload'])) for r in suffix]
    return run_codec({'history': history, 'update': encode(update) if update is not None else None})


def capability(scope, note_id):
    with transaction(scope, note_id, exclusive=False) as c:
        row = c.execute('SELECT epoch,head,materialized_rev FROM collaboration_documents WHERE note_id=%s', (note_id,)).fetchone()
        return {'mode': 'crdt-v1', 'epoch': str(row['epoch']), 'head': row['head'],
                'revision': row['materialized_rev']} if row else {'mode': 'http'}


def enable(scope, note_id, expected):
    owner_preflight(scope, note_id)
    with transaction(scope, note_id, 'write') as c:
        scope.admin(c)
        note = c.execute('SELECT * FROM notes WHERE id=%s FOR UPDATE', (note_id,)).fetchone()
        if not note or note['rev'] != expected:
            raise SyncError('revision_conflict')
        existing = c.execute('SELECT epoch FROM collaboration_documents WHERE note_id=%s', (note_id,)).fetchone()
        if existing:
            return {'epoch': str(existing['epoch']), 'mode': 'crdt-v1'}
        state = decode(run_codec({'seed': {'body': note['body'], 'title': note['title']}})['state'], MAX_STATE)
        authorize(c, scope, note_id, 'write')
        epoch = str(uuid.uuid4())
        c.execute('''INSERT INTO collaboration_documents(note_id,workspace_id,epoch,seed_rev,
          checkpoint,checkpoint_hash,materialized_rev) VALUES(%s,%s,%s,%s,%s,%s,%s)''',
                  (note_id, note['workspace_id'], epoch, note['rev'], state, checksum(state), note['rev']))
        scope.stamp(c)
        return {'epoch': epoch, 'mode': 'crdt-v1'}


def reserve(scope, note_id, epoch, lease):
    with transaction(scope, note_id) as c:
        document(c, note_id, epoch)
        c.execute('DELETE FROM collaboration_leases WHERE expires<=clock_timestamp()')
        counts = c.execute('''SELECT count(*) AS total,
          count(*) FILTER(WHERE user_id=%s) AS actor,
          count(*) FILTER(WHERE note_id=%s) AS room FROM collaboration_leases''',
                           (scope.principal.user_id, note_id)).fetchone()
        if counts['total'] >= 32 or counts['actor'] >= 4 or counts['room'] >= 16:
            raise SyncError('capacity')
        c.execute("INSERT INTO collaboration_leases VALUES(%s,%s,%s,%s,clock_timestamp()+interval '15 seconds')",
                  (lease, note_id, scope.principal.user_id, scope.state['auth_session']))
        admission(c, scope, note_id, lease, 256)


def release(lease):
    with db() as c:
        c.execute('DELETE FROM collaboration_leases WHERE id=%s', (lease,))


def admission(c, scope, note_id, lease, size=0):
    row = c.execute('''UPDATE collaboration_leases SET expires=clock_timestamp()+interval '15 seconds'
      WHERE id=%s AND note_id=%s AND user_id=%s AND session_hash=%s AND expires>clock_timestamp() RETURNING id''',
                    (lease, note_id, scope.principal.user_id, scope.state['auth_session'])).fetchone()
    if not row:
        raise SyncError('unauthorized')
    if size:
        row = c.execute('''INSERT INTO collaboration_rates(user_id,frames,bytes) VALUES(%s,1,%s)
          ON CONFLICT(user_id) DO UPDATE SET
            frames=CASE WHEN collaboration_rates.start_time<=clock_timestamp()-interval '1 second' THEN 1 ELSE collaboration_rates.frames+1 END,
            bytes=CASE WHEN collaboration_rates.start_time<=clock_timestamp()-interval '1 second' THEN excluded.bytes ELSE collaboration_rates.bytes+excluded.bytes END,
            start_time=CASE WHEN collaboration_rates.start_time<=clock_timestamp()-interval '1 second' THEN clock_timestamp() ELSE collaboration_rates.start_time END
          RETURNING frames,bytes''', (scope.principal.user_id, size)).fetchone()
        if row['frames'] > 30 or row['bytes'] > 1024 * 1024:
            raise SyncError('rate_limited')


def receive(scope, note_id, epoch, lease, size):
    with transaction(scope, note_id) as c:
        document(c, note_id, epoch)
        admission(c, scope, note_id, lease, size)


def snapshot(scope, note_id, epoch, lease, known):
    with transaction(scope, note_id) as c:
        row = document(c, note_id, epoch)
        admission(c, scope, note_id, lease)
        writable = note_id in scope.ids(c, 'write')
        if known == row['head']:
            return None
        if known < -1 or known > row['head']:
            raise SyncError('resync_required')
        result = materialize(c, row)
        return {'state': result['state'], 'head': row['head'],
                'revision': row['materialized_rev'], 'writable': writable}


def append(scope, note_id, epoch, lease, operation, payload):
    from .store import save, _COLLABORATION_WRITER
    digest = checksum(payload)
    with transaction(scope, note_id, 'write') as c:
        note = c.execute('SELECT * FROM notes WHERE id=%s FOR UPDATE', (note_id,)).fetchone()
        row = document(c, note_id, epoch)
        admission(c, scope, note_id, lease)
        old = c.execute('SELECT seq,payload_hash,revision FROM collaboration_updates WHERE note_id=%s AND operation=%s',
                        (note_id, operation)).fetchone()
        if old:
            if old['payload_hash'] != digest:
                raise SyncError('operation_conflict')
            return {'type': 'ack', 'operation': operation, 'epoch': epoch,
                    'seq': old['seq'], 'revision': old['revision']}
        if row['head'] >= 100000 or row['log_bytes'] + len(payload) > MAX_LOG:
            raise SyncError('capacity')
        result = materialize(c, row, payload)
        # Expiry is wall-clock driven and does not wait for the policy lock.
        # Recheck after decode and again after external writes before commit.
        authorize(c, scope, note_id, 'write')
        # Refuse storage divergence instead of overwriting a surprise direct edit.
        if note['rev'] != row['materialized_rev']:
            raise SyncError('storage_unavailable')
        revision = note['rev']
        if (result['body'], result['title']) != (note['body'], note['title']):
            save(result['title'], result['body'], note_id, revision, connection=c,
                 scope=scope, _source_writer=_COLLABORATION_WRITER)
            revision += 1
        seq = row['head'] + 1
        c.execute('''INSERT INTO collaboration_updates(note_id,epoch,seq,operation,actor,payload,payload_hash,revision)
          VALUES(%s,%s,%s,%s,%s,%s,%s,%s)''',
                  (note_id, epoch, seq, operation, scope.principal.user_id, payload, digest, revision))
        c.execute('UPDATE collaboration_documents SET head=%s,materialized_rev=%s,log_bytes=log_bytes+%s WHERE note_id=%s',
                  (seq, revision, len(payload), note_id))
        if seq - row['checkpoint_seq'] >= 64:
            checkpoint(c, note_id, seq, result)
        scope.stamp(c)
    # Exiting db() has committed; failures here can only lose the ack, not data.
    return {'type': 'ack', 'operation': operation, 'epoch': epoch,
            'seq': seq, 'revision': revision}


def checkpoint(c, note_id, seq, result):
    state = decode(result['state'], MAX_STATE)
    verified = run_codec({'history': [result['state']]})
    if ((verified['body'], verified['title']) != (result['body'], result['title'])
            or frontier(decode(verified['vector'])) != frontier(decode(result['vector']))):
        raise SyncError('storage_unavailable')
    c.execute('UPDATE collaboration_documents SET checkpoint_seq=%s,checkpoint=%s,checkpoint_hash=%s WHERE note_id=%s',
              (seq, state, checksum(state), note_id))
    # Retain all immutable update payloads and deduplication receipts. Physical
    # pruning requires separately verified backup/retention acceptance (C3).


def compact(scope, note_id, epoch):
    """Explicit checkpoint for recovery tests/operator tooling; no HTTP prune API."""
    with transaction(scope, note_id, 'write') as c:
        scope.admin(c)
        row = document(c, note_id, epoch)
        result = materialize(c, row)
        authorize(c, scope, note_id, 'write')
        checkpoint(c, note_id, row['head'], result)
