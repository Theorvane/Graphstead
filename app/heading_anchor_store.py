"""Heading anchor schema, durable reconciliation intents and lineage publishing.

Anchors are server-owned opaque UUIDs stored outside canonical Markdown. Revision
mapping is reconciled fail-closed in strict adjacent revision order from verified
immutable versions. Object-store reads and parsing happen outside exclusive
POLICY_LOCK; only short SQL-only publication transactions hold it.
"""
from __future__ import annotations

from hashlib import sha256
import uuid

from botocore.exceptions import BotoCoreError, ClientError

from .domain import heading_anchors as domain
from .domain.heading_anchors import PARSER_VERSION
from .infra.storage import db
from . import store as note_store
from .workspace_migration import POLICY_LOCK

MAX_REVISION_BYTES = 262144
DEFAULT_RECONCILE_LIMIT = 64
BACKFILL_BATCH_SIZE = 128
BACKFILL_MAX_BATCH_SIZE = 10000


class TransientStorageError(RuntimeError):
    """A retryable object-store read failure; keep intent and last state."""


def migrate_v46(c):
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    c.execute("""
CREATE TABLE IF NOT EXISTS note_heading_anchors(
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  note_id uuid NOT NULL,
  anchor_id uuid NOT NULL,
  created_rev bigint NOT NULL CHECK(created_rev > 0),
  last_evaluated_rev bigint NOT NULL CHECK(last_evaluated_rev > 0),
  state text NOT NULL CHECK(state IN ('live','deleted','ambiguous')),
  retired_rev bigint CHECK(retired_rev IS NULL OR retired_rev > 0),
  PRIMARY KEY(workspace_id,note_id,anchor_id),
  FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE,
  CHECK(last_evaluated_rev >= created_rev),
  CHECK((state='live' AND retired_rev IS NULL)
     OR (state IN ('deleted','ambiguous') AND retired_rev IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS note_heading_anchors_note_state
  ON note_heading_anchors(workspace_id,note_id,state,last_evaluated_rev);
CREATE TABLE IF NOT EXISTS note_heading_anchor_revisions(
  workspace_id uuid NOT NULL,
  note_id uuid NOT NULL,
  anchor_id uuid NOT NULL,
  rev bigint NOT NULL CHECK(rev > 0),
  source_hash text NOT NULL CHECK(source_hash ~ '^[0-9a-f]{64}$'),
  parser_version text NOT NULL CHECK(char_length(parser_version) BETWEEN 1 AND 64),
  heading_start bigint NOT NULL CHECK(heading_start >= 0),
  heading_end bigint NOT NULL CHECK(heading_end > heading_start),
  section_end bigint NOT NULL CHECK(section_end >= heading_end),
  level smallint NOT NULL CHECK(level BETWEEN 1 AND 6),
  parent_anchor_id uuid,
  subtree_digest text NOT NULL CHECK(subtree_digest ~ '^[0-9a-f]{64}$'),
  match_reason text NOT NULL CHECK(char_length(match_reason) BETWEEN 1 AND 64),
  PRIMARY KEY(workspace_id,note_id,anchor_id,rev),
  FOREIGN KEY(workspace_id,note_id,anchor_id)
    REFERENCES note_heading_anchors(workspace_id,note_id,anchor_id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,note_id,parent_anchor_id)
    REFERENCES note_heading_anchors(workspace_id,note_id,anchor_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS note_heading_anchor_revisions_start_uidx
  ON note_heading_anchor_revisions(workspace_id,note_id,rev,heading_start);
CREATE TABLE IF NOT EXISTS note_section_links(
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  link_id uuid NOT NULL,
  source_note_id uuid NOT NULL,
  target_note_id uuid NOT NULL,
  target_anchor_id uuid NOT NULL,
  label_mode text NOT NULL DEFAULT 'live' CHECK(label_mode IN ('live','static')),
  caption text,
  version bigint NOT NULL DEFAULT 1 CHECK(version BETWEEN 1 AND 2147483647),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,link_id),
  FOREIGN KEY(workspace_id,source_note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,target_note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE,
  FOREIGN KEY(workspace_id,target_note_id,target_anchor_id)
    REFERENCES note_heading_anchors(workspace_id,note_id,anchor_id) ON DELETE CASCADE,
  CHECK((label_mode='live' AND caption IS NULL)
     OR (label_mode='static' AND caption IS NOT NULL
         AND char_length(btrim(caption)) BETWEEN 1 AND 500))
);
CREATE INDEX IF NOT EXISTS note_section_links_target_idx
  ON note_section_links(workspace_id,target_note_id,target_anchor_id,source_note_id,link_id);
CREATE INDEX IF NOT EXISTS note_section_links_source_idx
  ON note_section_links(workspace_id,source_note_id,link_id);
CREATE TABLE IF NOT EXISTS note_heading_anchor_intents(
  workspace_id uuid NOT NULL,
  note_id uuid NOT NULL,
  rev bigint NOT NULL CHECK(rev > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,note_id,rev),
  FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE
);
DROP INDEX IF EXISTS note_heading_anchor_intents_order;
CREATE TABLE IF NOT EXISTS note_heading_anchor_status(
  workspace_id uuid NOT NULL,
  note_id uuid NOT NULL,
  evaluated_rev bigint NOT NULL CHECK(evaluated_rev > 0),
  parser_version text NOT NULL CHECK(char_length(parser_version) BETWEEN 1 AND 64),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,note_id),
  FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS note_heading_anchor_backfill(
  id int PRIMARY KEY CHECK(id=1),
  last_workspace_id uuid,
  last_note_id uuid,
  completed boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK((last_workspace_id IS NULL AND last_note_id IS NULL)
     OR (last_workspace_id IS NOT NULL AND last_note_id IS NOT NULL))
);
INSERT INTO note_heading_anchor_backfill(id) VALUES(1) ON CONFLICT (id) DO NOTHING;
CREATE OR REPLACE FUNCTION enqueue_heading_anchor_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' OR NEW.rev IS DISTINCT FROM OLD.rev THEN
    INSERT INTO note_heading_anchor_intents(workspace_id,note_id,rev)
    VALUES(NEW.workspace_id,NEW.id,NEW.rev)
    ON CONFLICT (workspace_id,note_id,rev) DO NOTHING;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS heading_anchor_intent_insert ON notes;
CREATE TRIGGER heading_anchor_intent_insert AFTER INSERT ON notes
  FOR EACH ROW EXECUTE FUNCTION enqueue_heading_anchor_intent();
DROP TRIGGER IF EXISTS heading_anchor_intent_update ON notes;
CREATE TRIGGER heading_anchor_intent_update AFTER UPDATE OF rev ON notes
  FOR EACH ROW EXECUTE FUNCTION enqueue_heading_anchor_intent();
""")
    # Install the trigger transactionally, then seed only one bounded, resumable
    # batch under this short migration transaction; later batches use the cursor.
    _backfill_batch(c, BACKFILL_BATCH_SIZE)


def _read_object_body(key):
    if not key:
        return None
    client = note_store.s3()
    try:
        response = client.get_object(Bucket='wiki', Key=key)
    except KeyError:
        raise TransientStorageError('object read failed') from None
    except ClientError as exc:
        code = str(((exc.response or {}).get('Error') or {}).get('Code', ''))
        if code == 'NoSuchKey':
            return None
        raise TransientStorageError('object read failed') from None
    except (BotoCoreError, OSError, TimeoutError):
        raise TransientStorageError('object read failed') from None
    if not isinstance(response, dict):
        raise TransientStorageError('object response invalid')
    body = response.get('Body')
    if body is None:
        raise TransientStorageError('object body unavailable')
    declared = response.get('ContentLength')
    try:
        if declared is not None and (
            type(declared) is not int
            or declared < 0
            or declared > MAX_REVISION_BYTES
        ):
            raise TransientStorageError('object length invalid')
        try:
            raw = body.read(MAX_REVISION_BYTES + 1)
        except (BotoCoreError, ClientError, OSError, TimeoutError):
            raise TransientStorageError('object read failed') from None
    finally:
        close = getattr(body, 'close', None)
        if callable(close):
            try:
                close()
            except (OSError, TimeoutError):
                pass
    if not isinstance(raw, (bytes, bytearray)):
        raise TransientStorageError('object body invalid')
    raw = bytes(raw)
    if len(raw) > MAX_REVISION_BYTES:
        raise TransientStorageError('object body too large')
    if declared is not None and len(raw) != declared:
        raise TransientStorageError('object read incomplete')
    try:
        raw.decode('utf-8')
    except UnicodeDecodeError:
        raise TransientStorageError('object body is not UTF-8') from None
    if b'\x00' in raw:
        raise TransientStorageError('object body contains NUL')
    return raw


def _status_tuple(row):
    if row is None:
        return None
    return (int(row['evaluated_rev']), row['parser_version'])


def _backfill_batch(c, batch_size):
    if type(batch_size) is not int or not 1 <= batch_size <= BACKFILL_MAX_BATCH_SIZE:
        raise ValueError('Invalid heading anchor backfill batch size')
    state = c.execute(
        'SELECT last_workspace_id,last_note_id,completed '
        'FROM note_heading_anchor_backfill WHERE id=1 FOR UPDATE'
    ).fetchone()
    if state is None:
        c.execute(
            'INSERT INTO note_heading_anchor_backfill(id) VALUES(1) '
            'ON CONFLICT (id) DO NOTHING'
        )
        state = c.execute(
            'SELECT last_workspace_id,last_note_id,completed '
            'FROM note_heading_anchor_backfill WHERE id=1 FOR UPDATE'
        ).fetchone()
    if state is not None and state['completed']:
        return _completed_backfill(state)
    if state is not None and state['last_workspace_id'] is not None:
        rows = c.execute(
            'SELECT workspace_id,id,rev FROM notes '
            'WHERE (workspace_id,id) > (%s,%s) '
            'ORDER BY workspace_id,id LIMIT %s',
            (state['last_workspace_id'], state['last_note_id'], batch_size),
        ).fetchall()
    else:
        rows = c.execute(
            'SELECT workspace_id,id,rev FROM notes '
            'ORDER BY workspace_id,id LIMIT %s',
            (batch_size,),
        ).fetchall()
    seeded = 0
    for row in rows:
        inserted = c.execute(
            'INSERT INTO note_heading_anchor_intents(workspace_id,note_id,rev) '
            'SELECT n.workspace_id,n.id,n.rev FROM notes n '
            'WHERE n.workspace_id=%s AND n.id=%s AND n.rev=%s '
            'AND NOT EXISTS (SELECT 1 FROM note_heading_anchor_status s '
            'WHERE s.workspace_id=n.workspace_id AND s.note_id=n.id '
            'AND s.evaluated_rev=n.rev) '
            'ON CONFLICT (workspace_id,note_id,rev) DO NOTHING',
            (row['workspace_id'], row['id'], int(row['rev'])),
        )
        if inserted.rowcount and inserted.rowcount > 0:
            seeded += inserted.rowcount
    completed = len(rows) < batch_size
    if rows:
        last = rows[-1]
        c.execute(
            'UPDATE note_heading_anchor_backfill SET last_workspace_id=%s,'
            'last_note_id=%s,completed=%s,updated_at=now() WHERE id=1',
            (last['workspace_id'], last['id'], completed),
        )
        last_workspace = str(last['workspace_id'])
        last_note = str(last['id'])
    else:
        c.execute(
            'UPDATE note_heading_anchor_backfill '
            'SET completed=true,updated_at=now() WHERE id=1'
        )
        last_workspace = (
            str(state['last_workspace_id'])
            if state is not None and state['last_workspace_id'] is not None
            else None
        )
        last_note = (
            str(state['last_note_id'])
            if state is not None and state['last_note_id'] is not None
            else None
        )
    return {
        'processed': len(rows),
        'seeded': seeded,
        'completed': completed,
        'last_workspace_id': last_workspace,
        'last_note_id': last_note,
    }


def backfill_heading_anchor_intents(batch_size=None):
    """Seed current revisions for pre-existing notes in one bounded batch."""
    with db() as c:
        return continue_backfill_in_transaction(c, batch_size)


def _completed_backfill(state):
    return {
        'processed': 0,
        'seeded': 0,
        'completed': True,
        'last_workspace_id': (
            str(state['last_workspace_id'])
            if state['last_workspace_id'] is not None else None
        ),
        'last_note_id': (
            str(state['last_note_id'])
            if state['last_note_id'] is not None else None
        ),
    }


def continue_backfill_in_transaction(c, batch_size=None):
    """Run one short, restartable backfill batch on an existing connection."""
    size = BACKFILL_BATCH_SIZE if batch_size is None else batch_size
    if type(size) is not int or not 1 <= size <= BACKFILL_MAX_BATCH_SIZE:
        raise ValueError('Invalid heading anchor backfill batch size')
    present = c.execute(
        "SELECT to_regclass('note_heading_anchor_backfill') AS present"
    ).fetchone()['present']
    if present is None:
        return None
    # Fast path: completed backfill reads never acquire POLICY_LOCK or row locks.
    state = c.execute(
        'SELECT last_workspace_id,last_note_id,completed '
        'FROM note_heading_anchor_backfill WHERE id=1'
    ).fetchone()
    if state is not None and state['completed']:
        return _completed_backfill(state)
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    state = c.execute(
        'SELECT last_workspace_id,last_note_id,completed '
        'FROM note_heading_anchor_backfill WHERE id=1'
    ).fetchone()
    if state is not None and state['completed']:
        return _completed_backfill(state)
    return _backfill_batch(c, size)


def _snapshot(wid, note_id, limit=DEFAULT_RECONCILE_LIMIT):
    with db() as c:
        c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        note = c.execute(
            'SELECT id,workspace_id,rev,body,deleted FROM notes '
            'WHERE workspace_id=%s AND id=%s',
            (wid, note_id),
        ).fetchone()
        if not note:
            return None
        status = c.execute(
            'SELECT evaluated_rev,parser_version FROM note_heading_anchor_status '
            'WHERE workspace_id=%s AND note_id=%s',
            (wid, note_id),
        ).fetchone()
        intents = [
            int(r['rev'])
            for r in c.execute(
                'SELECT rev FROM note_heading_anchor_intents '
                'WHERE workspace_id=%s AND note_id=%s AND rev<=%s '
                'ORDER BY rev LIMIT %s',
                (wid, note_id, int(note['rev']), limit),
            ).fetchall()
        ]
        query_revs = set(intents)
        if status is not None:
            query_revs.add(int(status['evaluated_rev']))
        keys = {}
        if query_revs:
            rows = c.execute(
                'SELECT rev,object_key FROM versions '
                'WHERE note_id=%s AND rev=ANY(%s::bigint[])',
                (note_id, sorted(query_revs)),
            ).fetchall()
            keys = {int(r['rev']): r['object_key'] for r in rows}
        anchors = c.execute(
            """SELECT a.anchor_id,a.created_rev,a.last_evaluated_rev,a.state,
                      a.retired_rev,r.rev AS record_rev,r.source_hash,r.parser_version,
                      r.heading_start,r.heading_end,r.section_end,r.level,
                      r.parent_anchor_id,r.subtree_digest,r.match_reason
                 FROM note_heading_anchors a
                 LEFT JOIN note_heading_anchor_revisions r
                   ON r.workspace_id=a.workspace_id AND r.note_id=a.note_id
                  AND r.anchor_id=a.anchor_id AND r.rev=a.last_evaluated_rev
                WHERE a.workspace_id=%s AND a.note_id=%s AND a.state='live'
                ORDER BY r.heading_start NULLS LAST,a.anchor_id""",
            (wid, note_id),
        ).fetchall()
        return {
            'note': note,
            'status': status,
            'intents': intents,
            'keys': keys,
            'anchors': anchors,
        }


def _enqueue_current(wid, note_id, rev):
    with db() as c:
        c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
        c.execute(
            'INSERT INTO note_heading_anchor_intents(workspace_id,note_id,rev) '
            'VALUES(%s,%s,%s) ON CONFLICT (workspace_id,note_id,rev) DO NOTHING',
            (wid, note_id, int(rev)),
        )


def _remove_stale_intent(wid, note_id, rev):
    with db() as c:
        c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
        c.execute(
            'DELETE FROM note_heading_anchor_intents '
            'WHERE workspace_id=%s AND note_id=%s AND rev=%s',
            (wid, note_id, int(rev)),
        )


def _missing_history_decision(old_anchors, new_doc):
    old_ids = [str(row['anchor_id']) for row in old_anchors]
    return domain.LineageDecision(
        new_headings=tuple(
            domain.NewHeadingMatch(heading.index, None, 'baseline')
            for heading in new_doc.headings
        ),
        retired=tuple(
            domain.RetiredAnchor(anchor_id, 'ambiguous', 'missing_history')
            for anchor_id in old_ids
        ),
    )


def _reconcile_once(wid, note_id):
    snap = _snapshot(wid, note_id)
    if snap is None:
        return 'stop'
    note = snap['note']
    head_rev = int(note['rev'])
    status = snap['status']
    intents = snap['intents']
    if (
        status is not None
        and int(status['evaluated_rev']) == head_rev
        and status['parser_version'] == PARSER_VERSION
        and not intents
    ):
        return 'ready'
    if not intents:
        # Trigger coverage should make this rare; repair a missing current intent.
        if (
            status is not None
            and int(status['evaluated_rev']) == head_rev
            and status['parser_version'] != PARSER_VERSION
        ):
            return 'pending'
        _enqueue_current(wid, note_id, head_rev)
        return 'progress'

    work_rev = int(intents[0])
    if status is not None and int(status['evaluated_rev']) >= work_rev:
        if (
            int(status['evaluated_rev']) == work_rev
            and status['parser_version'] != PARSER_VERSION
        ):
            return 'pending'
        _remove_stale_intent(wid, note_id, work_rev)
        return 'progress'
    if work_rev > head_rev:
        return 'pending'

    if work_rev == head_rev:
        work_body = str(note['body']).encode('utf-8')
        work_key = None
    else:
        work_key = snap['keys'].get(work_rev)
        if work_key is None:
            # Confirmed historical version row loss; skip stale work and let
            # the gap or head establish an unresolved fresh baseline.
            _remove_stale_intent(wid, note_id, work_rev)
            return 'progress'
        try:
            work_body = _read_object_body(work_key)
        except (TransientStorageError, TimeoutError, OSError):
            return 'pending'
        if work_body is None:
            _remove_stale_intent(wid, note_id, work_rev)
            return 'progress'

    work_doc = domain.parse_headings(work_body)
    old_anchors = list(snap['anchors'])
    prev_rev = int(status['evaluated_rev']) if status is not None else None
    prev_body = None
    if prev_rev is not None and prev_rev != head_rev:
        prev_key = snap['keys'].get(prev_rev)
        if prev_key is not None:
            try:
                prev_body = _read_object_body(prev_key)
            except (TransientStorageError, TimeoutError, OSError):
                return 'pending'

    decision = None
    if prev_rev is None:
        if old_anchors:
            decision = _missing_history_decision(old_anchors, work_doc)
        else:
            decision = domain.baseline_decision(work_doc, 'baseline')
    elif work_rev != prev_rev + 1:
        # Strict adjacency is required before carrying any predecessor IDs.
        decision = _missing_history_decision(old_anchors, work_doc)
    elif old_anchors:
        if prev_body is None:
            decision = _missing_history_decision(old_anchors, work_doc)
        else:
            old_doc = domain.parse_headings(prev_body)
            continuity_gap = any(
                row['record_rev'] is None
                or int(row['record_rev']) != prev_rev
                or row['parser_version'] != PARSER_VERSION
                or row['source_hash'] != old_doc.source_hash
                or row['heading_start'] is None
                for row in old_anchors
            )
            if continuity_gap:
                decision = _missing_history_decision(old_anchors, work_doc)
            else:
                previous = [
                    domain.PreviousAnchor(
                        anchor_id=str(row['anchor_id']),
                        heading_start=int(row['heading_start']),
                        heading_end=int(row['heading_end']),
                        section_end=int(row['section_end']),
                        level=int(row['level']),
                    )
                    for row in old_anchors
                ]
                try:
                    decision = domain.reconcile_lineage(old_doc, previous, work_doc)
                except domain.LineageGap:
                    decision = _missing_history_decision(old_anchors, work_doc)
    else:
        if prev_body is None:
            decision = domain.baseline_decision(work_doc, 'baseline')
        else:
            old_doc = domain.parse_headings(prev_body)
            try:
                decision = domain.reconcile_lineage(old_doc, [], work_doc)
            except domain.LineageGap:
                decision = domain.baseline_decision(work_doc, 'baseline')

    live_ids = {str(row['anchor_id']) for row in old_anchors}
    matched_ids = {
        match.anchor_id for match in decision.new_headings
        if match.anchor_id is not None
    }
    retired_ids = {retired.anchor_id for retired in decision.retired}
    if (
        matched_ids & retired_ids
        or (matched_ids | retired_ids) != live_ids
        or len(decision.new_headings) != len(work_doc.headings)
    ):
        raise RuntimeError('Heading lineage decision is inconsistent')

    assigned = {}
    for match in decision.new_headings:
        if match.anchor_id is not None:
            assigned[match.heading_index] = match.anchor_id
        else:
            assigned[match.heading_index] = str(uuid.uuid4())
    parents = domain.ancestor_plan(work_doc)
    match_by_index = {match.heading_index: match for match in decision.new_headings}
    fresh_anchors = []
    revision_rows = []
    for heading in work_doc.headings:
        match = match_by_index[heading.index]
        anchor_id = assigned[heading.index]
        if match.anchor_id is None:
            fresh_anchors.append((
                wid, note_id, anchor_id, work_rev, work_rev,
            ))
        parent_index = parents[heading.index]
        parent_anchor = assigned[parent_index] if parent_index is not None else None
        revision_rows.append((
            wid, note_id, anchor_id, work_rev, work_doc.source_hash,
            PARSER_VERSION, heading.start, heading.end, heading.section_end,
            heading.level, parent_anchor, heading.body_digest,
            match.match_reason,
        ))

    snapshot_status = _status_tuple(status)
    with db() as c:
        c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
        intent = c.execute(
            'SELECT rev FROM note_heading_anchor_intents '
            'WHERE workspace_id=%s AND note_id=%s AND rev=%s FOR UPDATE',
            (wid, note_id, work_rev),
        ).fetchone()
        if not intent:
            return 'retry'
        locked_note = c.execute(
            'SELECT rev,body FROM notes WHERE workspace_id=%s AND id=%s FOR UPDATE',
            (wid, note_id),
        ).fetchone()
        if not locked_note:
            return 'retry'
        locked_status = c.execute(
            'SELECT evaluated_rev,parser_version FROM note_heading_anchor_status '
            'WHERE workspace_id=%s AND note_id=%s FOR UPDATE',
            (wid, note_id),
        ).fetchone()
        if _status_tuple(locked_status) != snapshot_status:
            return 'retry'
        if locked_status is not None and int(locked_status['evaluated_rev']) >= work_rev:
            if (
                int(locked_status['evaluated_rev']) == work_rev
                and locked_status['parser_version'] == PARSER_VERSION
            ):
                c.execute(
                    'DELETE FROM note_heading_anchor_intents '
                    'WHERE workspace_id=%s AND note_id=%s AND rev=%s',
                    (wid, note_id, work_rev),
                )
                return 'progress'
            return 'retry'
        locked_live = {
            str(row['anchor_id'])
            for row in c.execute(
                "SELECT anchor_id FROM note_heading_anchors "
                "WHERE workspace_id=%s AND note_id=%s AND state='live'",
                (wid, note_id),
            ).fetchall()
        }
        if locked_live != live_ids:
            return 'retry'
        locked_head_rev = int(locked_note['rev'])
        if locked_head_rev < work_rev:
            return 'retry'
        if work_rev == locked_head_rev:
            if (
                sha256(str(locked_note['body']).encode('utf-8')).hexdigest()
                != work_doc.source_hash
            ):
                return 'retry'
        else:
            if work_key is None:
                return 'retry'
            version_row = c.execute(
                'SELECT object_key FROM versions WHERE note_id=%s AND rev=%s',
                (note_id, work_rev),
            ).fetchone()
            if (
                version_row is None
                or version_row['object_key'] != work_key
            ):
                return 'retry'
        existing_rows = c.execute(
            'SELECT 1 FROM note_heading_anchor_revisions '
            'WHERE workspace_id=%s AND note_id=%s AND rev=%s LIMIT 1',
            (wid, note_id, work_rev),
        ).fetchone()
        if existing_rows:
            return 'retry'
        for retired in decision.retired:
            changed = c.execute(
                "UPDATE note_heading_anchors SET state=%s,last_evaluated_rev=%s,"
                "retired_rev=%s WHERE workspace_id=%s AND note_id=%s AND anchor_id=%s "
                "AND state='live'",
                (
                    retired.state, work_rev, work_rev,
                    wid, note_id, retired.anchor_id,
                ),
            )
            if changed.rowcount != 1:
                raise RuntimeError('Heading anchor state diverged')
        for match in decision.new_headings:
            if match.anchor_id is None:
                continue
            changed = c.execute(
                "UPDATE note_heading_anchors SET state='live',last_evaluated_rev=%s,"
                "retired_rev=NULL WHERE workspace_id=%s AND note_id=%s AND anchor_id=%s "
                "AND state='live'",
                (work_rev, wid, note_id, match.anchor_id),
            )
            if changed.rowcount != 1:
                raise RuntimeError('Heading anchor state diverged')
        for row in fresh_anchors:
            c.execute(
                "INSERT INTO note_heading_anchors("
                "workspace_id,note_id,anchor_id,created_rev,last_evaluated_rev,state,retired_rev) "
                "VALUES(%s,%s,%s,%s,%s,'live',NULL)",
                row,
            )
        for row in revision_rows:
            c.execute(
                "INSERT INTO note_heading_anchor_revisions("
                "workspace_id,note_id,anchor_id,rev,source_hash,parser_version,"
                "heading_start,heading_end,section_end,level,parent_anchor_id,"
                "subtree_digest,match_reason) "
                "VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)",
                row,
            )
        c.execute(
            "INSERT INTO note_heading_anchor_status("
            "workspace_id,note_id,evaluated_rev,parser_version,updated_at) "
            "VALUES(%s,%s,%s,%s,now()) ON CONFLICT (workspace_id,note_id) DO UPDATE "
            "SET evaluated_rev=EXCLUDED.evaluated_rev,parser_version=EXCLUDED.parser_version,"
            "updated_at=now()",
            (wid, note_id, work_rev, PARSER_VERSION),
        )
        c.execute(
            'DELETE FROM note_heading_anchor_intents '
            'WHERE workspace_id=%s AND note_id=%s AND rev=%s',
            (wid, note_id, work_rev),
        )
    return 'progress'


def reconcile_pending(wid, note_id, limit=DEFAULT_RECONCILE_LIMIT):
    # Supported application continuation path: each request advances at most
    # one bounded global backfill batch in its own short transaction.
    try:
        backfill_heading_anchor_intents()
    except (TransientStorageError, TimeoutError, OSError, ValueError):
        pass
    progress = 0
    retries = 16
    while progress < limit:
        outcome = _reconcile_once(wid, note_id)
        if outcome == 'progress':
            progress += 1
            continue
        if outcome == 'retry':
            retries -= 1
            if retries <= 0:
                break
            continue
        break
    return reconciliation_status(wid, note_id)


def reconciliation_status(wid, note_id):
    with db() as c:
        c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
        note = c.execute(
            'SELECT rev FROM notes WHERE workspace_id=%s AND id=%s',
            (wid, note_id),
        ).fetchone()
        if not note:
            return {
                'exists': False, 'ready': False, 'pending': True,
                'note_id': note_id, 'rev': None, 'evaluated_rev': None,
            }
        status = c.execute(
            'SELECT evaluated_rev,parser_version FROM note_heading_anchor_status '
            'WHERE workspace_id=%s AND note_id=%s',
            (wid, note_id),
        ).fetchone()
        pending_count = int(c.execute(
            'SELECT count(*) AS n FROM note_heading_anchor_intents '
            'WHERE workspace_id=%s AND note_id=%s AND rev<=%s',
            (wid, note_id, int(note['rev'])),
        ).fetchone()['n'])
        evaluated = int(status['evaluated_rev']) if status is not None else None
        ready = bool(
            status is not None
            and evaluated == int(note['rev'])
            and status['parser_version'] == PARSER_VERSION
            and pending_count == 0
        )
        return {
            'exists': True,
            'ready': ready,
            'pending': not ready,
            'note_id': note_id,
            'rev': int(note['rev']),
            'evaluated_rev': evaluated,
        }
