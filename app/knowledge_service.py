"""Scoped status/control for the existing outbox. No artifact payload exposure."""
from fastapi import HTTPException
from .store import db
from .workspace_migration import POLICY_LOCK
from .domain.knowledge import state, MAX_ATTEMPTS


def status(nid, scope):
    with db() as c:
        # Reauthorization and the response stamp must describe one live policy
        # snapshot. Stamping after an intervening revocation would bless stale
        # metadata with the new epoch and bypass the buffered response barrier.
        c.execute('SELECT pg_advisory_xact_lock_shared(%s)', (POLICY_LOCK,))
        scope.require(nid, connection=c)
        note = c.execute('SELECT rev,indexed FROM notes WHERE id=%s AND NOT deleted', (nid,)).fetchone()
        if not note:
            raise HTTPException(404, 'Note not found or outside permitted scope')
        job = c.execute('SELECT wanted,attempts,cancelled,next_try FROM jobs WHERE note_id=%s', (nid,)).fetchone()
        projection = c.execute('SELECT revision,content_sha256,model_version,embedded,reused,completed FROM knowledge_state WHERE note_id=%s', (nid,)).fetchone()
        failures = c.execute('SELECT wanted,attempts,code,created FROM knowledge_failures WHERE note_id=%s ORDER BY id DESC LIMIT 10', (nid,)).fetchall()
        scope.stamp(c)
        return {'revision': note['rev'], 'indexed': note['indexed'] == note['rev'],
                'state': state(note, job, projection), 'job': job,
                'projection': projection if projection and projection['revision'] == note['rev'] else None,
                'failures': failures, 'max_attempts': MAX_ATTEMPTS,
                'derived': {'enabled': False, 'state': 'disabled'}}


def control(nid, action, expected, scope):
    if action not in ('retry', 'cancel') or type(expected) is not int:
        raise ValueError('Expected revision and retry/cancel action required')
    with db() as c:
        c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
        scope.authenticate(c)
        scope.require(nid, 'write', c)
        note = c.execute('SELECT rev FROM notes WHERE id=%s AND NOT deleted FOR UPDATE', (nid,)).fetchone()
        if not note or note['rev'] != expected:
            raise HTTPException(409, 'Revision changed; retry request')
        if action == 'retry':
            c.execute('''INSERT INTO jobs(note_id,wanted) VALUES(%s,%s) ON CONFLICT(note_id)
              DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL,cancelled=false
              WHERE jobs.wanted<>excluded.wanted OR jobs.next_try<=clock_timestamp() OR NOT starts_with(coalesce(jobs.error,''),'claim:')''', (nid, expected))
        else:
            c.execute("UPDATE jobs SET cancelled=true,error='cancelled' WHERE note_id=%s AND wanted=%s", (nid, expected))
        scope.stamp(c)
    return {'ok': True}
