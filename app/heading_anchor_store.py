"""Heading anchor schema, durable reconciliation intents and lineage publishing.

Anchors are server-owned opaque UUIDs stored outside canonical Markdown. Revision
mapping is reconciled fail-closed in revision order from verified immutable
versions. Parsing and object-store reads happen outside exclusive POLICY_LOCK.
"""
from __future__ import annotations

from hashlib import sha256
import uuid

from .domain import heading_anchors as domain
from .domain.heading_anchors import PARSER_VERSION
from .infra.storage import db
from . import store as note_store
from .workspace_migration import POLICY_LOCK

MAX_REVISION_BYTES = 262144
DEFAULT_RECONCILE_LIMIT = 64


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
CREATE INDEX IF NOT EXISTS note_heading_anchor_intents_order
  ON note_heading_anchor_intents(workspace_id,note_id,rev);
CREATE TABLE IF NOT EXISTS note_heading_anchor_status(
  workspace_id uuid NOT NULL,
  note_id uuid NOT NULL,
  evaluated_rev bigint NOT NULL CHECK(evaluated_rev > 0),
  parser_version text NOT NULL CHECK(char_length(parser_version) BETWEEN 1 AND 64),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(workspace_id,note_id),
  FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE
);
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
INSERT INTO note_heading_anchor_intents(workspace_id,note_id,rev)
SELECT n.workspace_id,n.id,n.rev FROM notes n
WHERE NOT EXISTS (
  SELECT 1 FROM note_heading_anchor_status s
  WHERE s.workspace_id=n.workspace_id AND s.note_id=n.id AND s.evaluated_rev=n.rev
)
ON CONFLICT (workspace_id,note_id,rev) DO NOTHING;
""")


def _sha256(raw: bytes) -> str:
    return sha256(raw).hexdigest()


def _read_object_body(key):
    if not key:
        return None
    try:
        response = note_store.s3().get_object(Bucket='wiki', Key=key)
        body = response.get('Body')
        if body is None:
            return None
        raw = body.read(MAX_REVISION_BYTES + 1)
        if not isinstance(raw, (bytes, bytearray)) or len(raw) > MAX_REVISION_BYTES:
            return None
        raw = bytes(raw)
        raw.decode('utf-8')
        if b'\x00' in raw:
            return None
        return raw
    except Exception:
        return None


def _status_tuple(row):
    if row is None:
        return None
    return (int(row['evaluated_rev']), row['parser_version'])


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


def _ancestor_plan(new_doc):
    parents = {}
    stack = []
    for heading in new_doc.headings:
        while stack and new_doc.headings[stack[-1]].level >= heading.level:
            stack.pop()
        parents[heading.index] = stack[-1] if stack else None
        stack.append(heading.index)
    return parents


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
    note_rev = int(note['rev'])
    status = snap['status']
    if status is not None and _status_tuple(status) == (
        int(status['evaluated_rev']), PARSER_VERSION
    ) and int(status['evaluated_rev']) == note_rev and not snap['intents']:
        return 'ready'
    if not snap['intents']:
        # Trigger coverage should make this rare; repair a missing current intent.
        if status is not None and int(status['evaluated_rev']) == note_rev and status['parser_version'] != PARSER_VERSION:
            return 'pending'
        _enqueue_current(wid, note_id, note_rev)
        return 'progress'

    target_rev = int(snap['intents'][0])
    if status is not None and int(status['evaluated_rev']) >= target_rev:
        if (
            int(status['evaluated_rev']) == target_rev
            and status['parser_version'] != PARSER_VERSION
        ):
            return 'pending'
        with db() as c:
            c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            c.execute(
                'DELETE FROM note_heading_anchor_intents '
                'WHERE workspace_id=%s AND note_id=%s AND rev=%s',
                (wid, note_id, target_rev),
            )
        return 'progress'
    if target_rev > note_rev:
        return 'pending'

    if target_rev == note_rev:
        target_body = str(note['body']).encode('utf-8')
        target_key = None
    else:
        target_key = snap['keys'].get(target_rev)
        if target_key is None:
            # Stale work with missing history: skip it and retry against the head.
            with db() as c:
                c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                c.execute(
                    'DELETE FROM note_heading_anchor_intents '
                    'WHERE workspace_id=%s AND note_id=%s AND rev=%s',
                    (wid, note_id, target_rev),
                )
            return 'progress'
        target_body = _read_object_body(target_key)
        if target_body is None:
            return 'pending'

    new_doc = domain.parse_headings(target_body)
    old_anchors = list(snap['anchors'])
    prev_rev = int(status['evaluated_rev']) if status is not None else None
    prev_body = None
    if prev_rev is not None:
        if prev_rev == note_rev:
            prev_body = str(note['body']).encode('utf-8')
        else:
            prev_key = snap['keys'].get(prev_rev)
            if prev_key is not None:
                prev_body = _read_object_body(prev_key)

    continuity_gap = False
    old_doc = None
    if old_anchors:
        if prev_rev is None or prev_body is None:
            continuity_gap = True
        else:
            old_doc = domain.parse_headings(prev_body)
            for row in old_anchors:
                if (
                    row['record_rev'] is None
                    or int(row['record_rev']) != prev_rev
                    or row['parser_version'] != PARSER_VERSION
                    or row['source_hash'] != old_doc.source_hash
                    or row['heading_start'] is None
                ):
                    continuity_gap = True
                    break
    if continuity_gap or prev_rev is None:
        decision = _missing_history_decision(old_anchors, new_doc)
    elif prev_body is None:
        decision = domain.baseline_decision(new_doc, 'fresh')
    elif old_doc is None:
        old_doc = domain.parse_headings(prev_body)
        try:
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
            decision = domain.reconcile_lineage(old_doc, previous, new_doc)
        except domain.LineageGap:
            decision = _missing_history_decision(old_anchors, new_doc)
    else:
        try:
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
            decision = domain.reconcile_lineage(old_doc, previous, new_doc)
        except domain.LineageGap:
            decision = _missing_history_decision(old_anchors, new_doc)

    live_ids = {str(row['anchor_id']) for row in old_anchors}
    matched_ids = {
        match.anchor_id for match in decision.new_headings
        if match.anchor_id is not None
    }
    retired_ids = {retired.anchor_id for retired in decision.retired}
    if (
        matched_ids & retired_ids
        or (matched_ids | retired_ids) != live_ids
        or len(decision.new_headings) != len(new_doc.headings)
    ):
        raise RuntimeError('Heading lineage decision is inconsistent')

    assigned = {}
    for match in decision.new_headings:
        if match.anchor_id is not None:
            assigned[match.heading_index] = match.anchor_id
        else:
            assigned[match.heading_index] = str(uuid.uuid4())
    parents = _ancestor_plan(new_doc)
    match_by_index = {match.heading_index: match for match in decision.new_headings}
    fresh_anchors = []
    revision_rows = []
    for heading in new_doc.headings:
        match = match_by_index[heading.index]
        anchor_id = assigned[heading.index]
        if match.anchor_id is None:
            fresh_anchors.append((
                wid, note_id, anchor_id, target_rev, target_rev,
            ))
        parent_index = parents[heading.index]
        parent_anchor = assigned[parent_index] if parent_index is not None else None
        revision_rows.append((
            wid, note_id, anchor_id, target_rev, new_doc.source_hash,
            PARSER_VERSION, heading.start, heading.end, heading.section_end,
            heading.level, parent_anchor, heading.body_digest,
            match.match_reason,
        ))

    snapshot_status = _status_tuple(status)
    snapshot_note_rev = note_rev
    with db() as c:
        c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
        intent = c.execute(
            'SELECT rev FROM note_heading_anchor_intents '
            'WHERE workspace_id=%s AND note_id=%s AND rev=%s FOR UPDATE',
            (wid, note_id, target_rev),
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
        if locked_status is not None and int(locked_status['evaluated_rev']) == target_rev:
            if locked_status['parser_version'] == PARSER_VERSION:
                c.execute(
                    'DELETE FROM note_heading_anchor_intents '
                    'WHERE workspace_id=%s AND note_id=%s AND rev=%s',
                    (wid, note_id, target_rev),
                )
            return 'progress'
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
        if int(locked_note['rev']) == snapshot_note_rev:
            if _sha256(str(locked_note['body']).encode('utf-8')) != new_doc.source_hash:
                return 'retry'
        else:
            if target_rev == snapshot_note_rev:
                return 'retry'
            version_row = c.execute(
                'SELECT object_key FROM versions WHERE note_id=%s AND rev=%s',
                (note_id, target_rev),
            ).fetchone()
            if (
                version_row is None
                or target_key is None
                or version_row['object_key'] != target_key
            ):
                return 'retry'
        existing_rows = c.execute(
            'SELECT 1 FROM note_heading_anchor_revisions '
            'WHERE workspace_id=%s AND note_id=%s AND rev=%s LIMIT 1',
            (wid, note_id, target_rev),
        ).fetchone()
        if existing_rows:
            return 'retry'
        for retired in decision.retired:
            changed = c.execute(
                "UPDATE note_heading_anchors SET state=%s,last_evaluated_rev=%s,"
                "retired_rev=%s WHERE workspace_id=%s AND note_id=%s AND anchor_id=%s "
                "AND state='live'",
                (
                    retired.state, target_rev, target_rev,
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
                (target_rev, wid, note_id, match.anchor_id),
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
            (wid, note_id, target_rev, PARSER_VERSION),
        )
        c.execute(
            'DELETE FROM note_heading_anchor_intents '
            'WHERE workspace_id=%s AND note_id=%s AND rev=%s',
            (wid, note_id, target_rev),
        )
    return 'progress'


def reconcile_pending(wid, note_id, limit=DEFAULT_RECONCILE_LIMIT):
    progress = 0
    retries = 0
    while progress < limit:
        outcome = _reconcile_once(wid, note_id)
        if outcome == 'progress':
            progress += 1
            continue
        if outcome == 'retry':
            retries += 1
            if retries >= 4:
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
