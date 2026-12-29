"""Workspace schema migrations and guarded, lossless pre-adoption rollback.

Rollback refuses once multiple users/workspaces, nesting or restrictions exist:
the legacy schema cannot represent those boundaries without widening access.
"""
import os
from uuid import UUID

from fastapi import HTTPException

OWNER = "00000000-0000-0000-0000-000000000001"
DEFAULT = "00000000-0000-0000-0000-000000000001"
# Arbitrary advisory-lock key. Migration 6 embeds it in database trigger
# functions, so changing it would desynchronize already migrated databases.
POLICY_LOCK = 1737001
CONTINUING_POLICY_DETAIL = 'Adopted note audience change requires explicit declassification'
_PRE_ATTR = '_graphstead_adoption_policy_pre'
_REDEMPTION_ATTR = '_graphstead_adoption_invite_redemption'


def migrate_workspaces(c):
    c.execute("""
      CREATE TABLE app_users(id uuid PRIMARY KEY,username text UNIQUE NOT NULL,
        display_name text NOT NULL DEFAULT '',password_hash text,disabled boolean NOT NULL DEFAULT false);
      CREATE TABLE workspaces(id uuid PRIMARY KEY,name text NOT NULL);
      CREATE TABLE workspace_members(workspace_id uuid REFERENCES workspaces(id),
        user_id uuid REFERENCES app_users(id),role text NOT NULL CHECK(role IN ('owner','editor','viewer')),
        PRIMARY KEY(workspace_id,user_id));
      CREATE TABLE workspace_groups(id uuid PRIMARY KEY,workspace_id uuid NOT NULL REFERENCES workspaces(id),
        name text NOT NULL,UNIQUE(workspace_id,id),UNIQUE(workspace_id,name));
      CREATE TABLE group_members(workspace_id uuid NOT NULL,group_id uuid NOT NULL,user_id uuid NOT NULL,
        PRIMARY KEY(group_id,user_id),FOREIGN KEY(workspace_id,group_id) REFERENCES workspace_groups(workspace_id,id) ON DELETE CASCADE,
        FOREIGN KEY(workspace_id,user_id) REFERENCES workspace_members(workspace_id,user_id) ON DELETE CASCADE);
      CREATE TABLE access_version(id int PRIMARY KEY CHECK(id=1),version bigint NOT NULL DEFAULT 1);
      INSERT INTO access_version(id) VALUES(1);
    """)
    c.execute('INSERT INTO app_users(id,username,display_name) VALUES(%s,%s,%s)',(OWNER,os.getenv('OWNER_USERNAME','owner'),os.getenv('OWNER_USERNAME','owner')))
    c.execute('INSERT INTO workspaces(id,name) VALUES(%s,%s)',(DEFAULT,'Private workspace'))
    c.execute('INSERT INTO workspace_members VALUES(%s,%s,%s)',(DEFAULT,OWNER,'owner'))
    c.execute(f"""
      ALTER TABLE notes ADD COLUMN workspace_id uuid NOT NULL DEFAULT '{DEFAULT}' REFERENCES workspaces(id),
        ADD COLUMN parent_id uuid,ADD COLUMN restricted boolean NOT NULL DEFAULT false,
        ADD CONSTRAINT notes_workspace_id_id_key UNIQUE(workspace_id,id),
        ADD CONSTRAINT note_parent_workspace FOREIGN KEY(workspace_id,parent_id) REFERENCES notes(workspace_id,id);
      ALTER TABLE notes DROP CONSTRAINT notes_title_key;
      ALTER TABLE notes ADD CONSTRAINT notes_workspace_title_key UNIQUE(workspace_id,title);
      CREATE TABLE note_grants(note_id uuid REFERENCES notes(id) ON DELETE CASCADE,
        subject_kind text CHECK(subject_kind IN ('user','group')),subject_id uuid NOT NULL,
        PRIMARY KEY(note_id,subject_kind,subject_id));
      ALTER TABLE sessions ADD COLUMN user_id uuid NOT NULL DEFAULT '{OWNER}' REFERENCES app_users(id);
      ALTER TABLE mcp_tokens ADD COLUMN workspace_id uuid NOT NULL DEFAULT '{DEFAULT}' REFERENCES workspaces(id),
        ADD COLUMN issuer_id uuid NOT NULL DEFAULT '{OWNER}' REFERENCES app_users(id);
      CREATE FUNCTION bump_access_version() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock({POLICY_LOCK});
        UPDATE access_version SET version=version+1 WHERE id=1;
        RETURN NULL;
      END $$;
      CREATE FUNCTION validate_note_tree() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP='UPDATE' AND NEW.workspace_id IS DISTINCT FROM OLD.workspace_id THEN
          RAISE EXCEPTION 'Moving notes between workspaces is not supported';
        END IF;
        IF NEW.parent_id=NEW.id OR EXISTS(
          WITH RECURSIVE parents AS (
            SELECT id,parent_id FROM notes WHERE id=NEW.parent_id
            UNION SELECT n.id,n.parent_id FROM notes n JOIN parents p ON n.id=p.parent_id
          ) SELECT 1 FROM parents WHERE id=NEW.id
        ) THEN RAISE EXCEPTION 'Invalid note ancestry'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER note_tree_guard BEFORE INSERT OR UPDATE OF parent_id,workspace_id ON notes
        FOR EACH ROW EXECUTE FUNCTION validate_note_tree();
      CREATE FUNCTION revoke_member_tokens() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE mcp_tokens SET revoked=true WHERE workspace_id=OLD.workspace_id AND issuer_id=OLD.user_id AND NOT revoked;
        RETURN OLD;
      END $$;
      CREATE TRIGGER member_token_revocation AFTER DELETE ON workspace_members
        FOR EACH ROW EXECUTE FUNCTION revoke_member_tokens();
    """)
    for table in ('app_users','workspace_members','workspace_groups','group_members','note_grants','mcp_tokens','sessions'):
        c.execute(f'CREATE TRIGGER access_changed BEFORE INSERT OR UPDATE OR DELETE ON {table} FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version()')
    c.execute('CREATE TRIGGER access_changed BEFORE INSERT OR DELETE OR UPDATE OF workspace_id,parent_id,restricted,deleted,title,body,rev ON notes FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version()')
    c.execute('INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL')


def rollback_workspaces(c):
    # Same schema-migration lock as app.migrations.migrate.
    c.execute('SELECT pg_advisory_xact_lock(1733,1)')
    c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
    if c.execute('SELECT 1 FROM schema_migrations WHERE version=7').fetchone():
        raise ValueError('Downgrade note identity first; duplicate titles must be resolved explicitly')
    adopted=c.execute("""SELECT
      (SELECT count(*) FROM workspaces)<>1 OR (SELECT count(*) FROM app_users)<>1
      OR EXISTS(SELECT 1 FROM notes WHERE parent_id IS NOT NULL OR restricted OR workspace_id<>%s)
      OR EXISTS(SELECT 1 FROM note_grants) OR EXISTS(SELECT 1 FROM workspace_groups)
      OR EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id<>%s OR user_id<>%s OR role<>'owner') AS adopted
    """,(DEFAULT,DEFAULT,OWNER)).fetchone()['adopted']
    if adopted:
        raise ValueError('Workspace boundaries cannot be represented by legacy schema; restore a pre-adoption backup instead')
    for table in ('app_users','workspace_members','workspace_groups','group_members','note_grants','mcp_tokens','sessions','notes'):
        c.execute(f'DROP TRIGGER access_changed ON {table}')
    c.execute("""
      DROP TRIGGER note_tree_guard ON notes;
      DROP TRIGGER member_token_revocation ON workspace_members;
      DROP FUNCTION revoke_member_tokens();
      DROP FUNCTION validate_note_tree(); DROP FUNCTION bump_access_version();
      DROP TABLE note_grants,group_members,workspace_groups;
      ALTER TABLE sessions DROP COLUMN user_id;
      ALTER TABLE mcp_tokens DROP COLUMN workspace_id,DROP COLUMN issuer_id;
      ALTER TABLE notes DROP CONSTRAINT note_parent_workspace;
      ALTER TABLE notes DROP CONSTRAINT notes_workspace_id_id_key;
      ALTER TABLE notes DROP CONSTRAINT notes_workspace_title_key;
      ALTER TABLE notes DROP COLUMN parent_id,DROP COLUMN restricted,DROP COLUMN workspace_id;
      ALTER TABLE notes ADD CONSTRAINT notes_title_key UNIQUE(title);
      DROP TABLE workspace_members,workspaces,app_users,access_version;
      DELETE FROM schema_migrations WHERE version=6;
    """)


def migrate_note_identity(c):
    """Stage 7: identity is the existing UUID; display titles may duplicate."""
    c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
    c.execute('ALTER TABLE notes DROP CONSTRAINT notes_workspace_title_key')
    c.execute('CREATE INDEX notes_workspace_title ON notes(workspace_id,title)')
    c.execute('UPDATE access_version SET version=version+1 WHERE id=1')


def rollback_note_identity(c):
    c.execute('SELECT pg_advisory_xact_lock(1733,1)')
    c.execute('SELECT pg_advisory_xact_lock(%s)',(POLICY_LOCK,))
    if c.execute('SELECT 1 FROM notes GROUP BY workspace_id,title HAVING count(*)>1 LIMIT 1').fetchone():
        raise ValueError('Duplicate display titles prevent lossless downgrade; resolve them explicitly before rollback')
    c.execute('DROP INDEX notes_workspace_title')
    c.execute('ALTER TABLE notes ADD CONSTRAINT notes_workspace_title_key UNIQUE(workspace_id,title)')
    c.execute('UPDATE access_version SET version=version+1 WHERE id=1')
    c.execute('DELETE FROM schema_migrations WHERE version=7')


def _policy_connection(c):
    # Real psycopg connections expose .info; disposable SQL wrappers expose
    # .connection. Minimal in-memory doubles carry no adoption schema.
    return hasattr(c, 'info') or hasattr(c, 'connection')


def _receipts_for_workspace(c, workspace_id, target_ids=None):
    sql = '''SELECT workspace_id,user_id,target_note_id,derived_artifact_id,
                    derived_artifact_version,confirmation_digest,expected_revision,
                    audience_diff_digest,audience_snapshot
             FROM knowledge_adoption_confirmations
             WHERE workspace_id=%s AND status='committed' '''
    params = [str(workspace_id)]
    if target_ids is not None:
        if not target_ids:
            return []
        sql += 'AND target_note_id=ANY(%s::uuid[]) '
        params.append([str(nid) for nid in target_ids])
    sql += 'ORDER BY target_note_id,committed_at,confirmation_digest'
    return c.execute(sql, params).fetchall()


def _receipts_for_targets(c, target_ids):
    if not target_ids:
        return []
    return c.execute(
        '''SELECT workspace_id,user_id,target_note_id,audience_snapshot
           FROM knowledge_adoption_confirmations
           WHERE status='committed' AND target_note_id=ANY(%s::uuid[])
           ORDER BY target_note_id,committed_at,confirmation_digest''',
        ([str(nid) for nid in target_ids],),
    ).fetchall()


def _canonical_snapshot_id(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = str(UUID(value))
    except (ValueError, TypeError, AttributeError):
        return None
    return parsed if parsed == value else None


def _snapshot_sources(snapshot):
    if not isinstance(snapshot, dict):
        return None
    raw = snapshot.get('source_note_ids')
    if not isinstance(raw, list) or not raw:
        return None
    result = []
    for item in raw:
        parsed = _canonical_snapshot_id(item)
        if parsed is None or parsed in result:
            return None
        result.append(parsed)
    return result


def _snapshot_id_set(value):
    if not isinstance(value, list):
        return None
    result = set()
    for item in value:
        parsed = _canonical_snapshot_id(item)
        if parsed is None:
            return None
        result.add(parsed)
    return result


def _snapshot_target_baseline(snapshot):
    empty = {'readers': set(), 'writers': set(), 'channels': {}}
    if not isinstance(snapshot, dict):
        return empty
    target = snapshot.get('target')
    if not isinstance(target, dict):
        return empty
    readers = set()
    writers = set()
    details = target.get('readers')
    if not isinstance(details, list):
        return empty
    for detail in details:
        if not isinstance(detail, dict):
            continue
        uid = _canonical_snapshot_id(detail.get('user_id'))
        if uid is None:
            continue
        readers.add(uid)
        role = detail.get('role')
        if role in ('editor', 'owner') or detail.get('workspace_role') in ('editor', 'owner') or detail.get('direct_share_role') == 'editor':
            writers.add(uid)
    from .adoption_audience import channels_by_key
    channels = channels_by_key(target.get('channels'))
    if channels is None:
        channels = {}
    return {'readers': readers, 'writers': writers, 'channels': channels}


def _common_audience(audience, source_ids):
    from .adoption_audience import channel_within
    if not source_ids:
        return set(), set(), {}
    reader_sets = []
    writer_sets = []
    channel_maps = []
    for sid in source_ids:
        info = audience.get(sid)
        if not isinstance(info, dict):
            return set(), set(), {}
        reader_sets.append(info.get('readers') or set())
        writer_sets.append(info.get('writers') or set())
        channel_maps.append(info.get('channels') or {})
    common_readers = set.intersection(*reader_sets)
    common_writers = set.intersection(*writer_sets)
    common_channels = {}
    if channel_maps:
        first = channel_maps[0]
        for key, cap in first.items():
            if all(
                key in mapping
                and channel_within(mapping[key], cap)
                and channel_within(cap, mapping[key])
                for mapping in channel_maps[1:]
            ):
                common_channels[key] = cap
    return common_readers, common_writers, common_channels


def _workspace_owner_ids(c, workspace_id):
    return {
        str(row['user_id'])
        for row in c.execute(
            "SELECT user_id FROM workspace_members WHERE workspace_id=%s AND role='owner'",
            (str(workspace_id),),
        ).fetchall()
    }


def remember_continuing_state(scope, c):
    """Capture the pre-mutation adopted-target audience under POLICY_LOCK."""
    if not _policy_connection(c):
        return
    if hasattr(c, _PRE_ATTR):
        return
    try:
        wid = str(scope.principal.workspace_id)
        receipts = _receipts_for_workspace(c, wid)
        if not receipts:
            setattr(c, _PRE_ATTR, None)
            return
        target_ids = sorted({str(row['target_note_id']) for row in receipts})
        from .adoption_audience import live_audience
        audience = live_audience(c, wid, target_ids)
        setattr(c, _PRE_ATTR, {'workspace_id': wid, 'targets': audience})
    except AttributeError:
        return


def _receipt_invalid(snapshot):
    return not isinstance(snapshot, dict) or _snapshot_sources(snapshot) is None


def validate_continuing_mutation(scope, c):
    """Reject widening an adopted target beyond common plus confirmed additions."""
    if not _policy_connection(c):
        return
    if not hasattr(c, _PRE_ATTR):
        return
    pre = getattr(c, _PRE_ATTR)
    try:
        delattr(c, _PRE_ATTR)
    except AttributeError:
        pass
    if not pre:
        return
    wid = str(scope.principal.workspace_id)
    receipts = _receipts_for_workspace(c, wid)
    if not receipts:
        return
    from .adoption_audience import (
        channel_within,
        channels_by_key,
        live_audience,
    )
    focus = set()
    for row in receipts:
        target = str(row['target_note_id'])
        focus.add(target)
        snap = row['audience_snapshot']
        sources = _snapshot_sources(snap)
        if sources is not None:
            focus.update(sources)
    audience = live_audience(c, wid, sorted(focus))
    owners = _workspace_owner_ids(c, wid)
    pre_targets = pre.get('targets') if isinstance(pre, dict) else {}
    pre_targets = pre_targets if isinstance(pre_targets, dict) else {}
    redemption = getattr(c, _REDEMPTION_ATTR, {})
    redeemed_readers = (
        redemption.get('readers', set()) if isinstance(redemption, dict) else set()
    )
    redeemed_writers = (
        redemption.get('writers', set()) if isinstance(redemption, dict) else set()
    )
    for row in receipts:
        target = str(row['target_note_id'])
        snap = row['audience_snapshot']
        post = audience.get(target) or {
            'readers': set(), 'writers': set(), 'channels': {}, 'share_roles': {},
        }
        pre_target = pre_targets.get(target)
        if pre_target is None:
            pre_target = _snapshot_target_baseline(snap)
        sources = _snapshot_sources(snap)
        confirmed_readers = _snapshot_id_set(snap.get('added_reader_ids')) if isinstance(snap, dict) else None
        confirmed_editors = _snapshot_id_set(snap.get('added_editor_ids')) if isinstance(snap, dict) else None
        confirmed_channels = channels_by_key(snap.get('added_channels')) if isinstance(snap, dict) else None
        if sources is None or confirmed_readers is None or confirmed_editors is None or confirmed_channels is None:
            common_readers, common_writers, common_channels = set(), set(), {}
            confirmed_readers, confirmed_editors, confirmed_channels = set(), set(), {}
        else:
            common_readers, common_writers, common_channels = _common_audience(audience, sources)
        newly_readers = set(post['readers']) - set(pre_target['readers'])
        if newly_readers - (common_readers | confirmed_readers | owners | redeemed_readers):
            raise HTTPException(409, CONTINUING_POLICY_DETAIL)
        newly_writers = set(post['writers']) - set(pre_target['writers'])
        if newly_writers - (common_writers | confirmed_editors | owners | redeemed_writers):
            raise HTTPException(409, CONTINUING_POLICY_DETAIL)
        for key, cap in (post.get('channels') or {}).items():
            pre_cap = (pre_target.get('channels') or {}).get(key)
            if pre_cap is not None and channel_within(cap, pre_cap):
                continue
            common_cap = common_channels.get(key)
            if common_cap is not None and channel_within(cap, common_cap):
                continue
            confirmed_cap = confirmed_channels.get(key)
            if confirmed_cap is not None and channel_within(cap, confirmed_cap):
                continue
            raise HTTPException(409, CONTINUING_POLICY_DETAIL)


def _receipt_allows_principal(c, audience, receipt, uid, action, token_id, owners):
    from .adoption_audience import channel_within, channels_by_key
    if uid in owners and not token_id:
        return True
    snap = receipt['audience_snapshot']
    if _receipt_invalid(snap):
        return False
    sources = _snapshot_sources(snap)
    confirmed_readers = _snapshot_id_set(snap.get('added_reader_ids'))
    confirmed_editors = _snapshot_id_set(snap.get('added_editor_ids'))
    confirmed_channels = channels_by_key(snap.get('added_channels'))
    if confirmed_readers is None or confirmed_editors is None or confirmed_channels is None:
        return False
    common_readers, common_writers, common_channels = _common_audience(audience, sources)
    target_id = str(receipt['target_note_id'])
    target_info = audience.get(target_id) or {
        'readers': set(), 'writers': set(), 'channels': {}, 'share_roles': {},
    }
    readers_allowed = uid in common_readers or uid in confirmed_readers
    writers_allowed = uid in common_writers or uid in confirmed_editors
    if not readers_allowed or (action == 'write' and not writers_allowed):
        share_role = (target_info.get('share_roles') or {}).get(uid)
        if share_role in ('viewer', 'editor'):
            needed_rank = 2 if share_role == 'editor' else 1
            for key, cap in (target_info.get('channels') or {}).items():
                if (
                    cap.get('kind') != 'share_link'
                    or cap.get('access_mode') != 'invite'
                    or cap.get('scope_type') != 'note'
                    or cap.get('role') not in ('viewer', 'editor')
                    or (2 if cap.get('role') == 'editor' else 1) < needed_rank
                ):
                    continue
                allowed_channel = (
                    key in common_channels
                    and channel_within(cap, common_channels[key])
                ) or (
                    key in confirmed_channels
                    and channel_within(cap, confirmed_channels[key])
                )
                if allowed_channel:
                    readers_allowed = True
                    if share_role == 'editor' and cap.get('role') == 'editor':
                        writers_allowed = True
                    break
    if not readers_allowed:
        return False
    if action == 'write' and not writers_allowed:
        return False
    if token_id:
        token_key = ('mcp_delegation', str(token_id))
        target_channel = (target_info.get('channels') or {}).get(token_key)
        if target_channel is None:
            return False
        token_allowed = (
            token_key in common_channels
            and channel_within(target_channel, common_channels[token_key])
        ) or (
            token_key in confirmed_channels
            and channel_within(target_channel, confirmed_channels[token_key])
        )
        if not token_allowed:
            return False
    return True


def filter_adopted_targets(c, principal, candidate_ids, action):
    """Fail-closed read/write quarantine for adopted targets."""
    targets = [str(nid) for nid in candidate_ids]
    if not targets or not _policy_connection(c):
        return targets
    receipts = _receipts_for_targets(c, targets)
    if not receipts:
        return targets
    from .adoption_audience import live_audience
    uid = str(principal.user_id)
    token_id = principal.token_id
    owners_by_workspace = {}
    by_target = {}
    by_workspace = {}
    for row in receipts:
        target = str(row['target_note_id'])
        wid = str(row['workspace_id'])
        by_target.setdefault(target, []).append(row)
        by_workspace.setdefault(wid, {}).setdefault(target, []).append(row)
    for wid in by_workspace:
        owners_by_workspace[wid] = _workspace_owner_ids(c, wid)
    audiences = {}
    for wid, target_map in by_workspace.items():
        if uid in owners_by_workspace[wid] and not token_id:
            continue
        focus = set(target_map)
        for target, rows in target_map.items():
            for row in rows:
                sources = _snapshot_sources(row['audience_snapshot'])
                if sources is not None:
                    focus.update(sources)
        audiences[wid] = live_audience(c, wid, sorted(focus))
    result = []
    for target in targets:
        rows = by_target.get(target)
        if not rows:
            result.append(target)
            continue
        if all(
            _receipt_allows_principal(
                c,
                audiences.get(str(row['workspace_id']), {}),
                row,
                uid,
                action,
                token_id,
                owners_by_workspace.get(str(row['workspace_id']), set()),
            )
            for row in rows
        ):
            result.append(target)
    return result


def public_link_allowed_targets(c, workspace_id, link_row, candidate_ids):
    """Filter candidate notes exposed by a live share link through adoption policy."""
    candidates = [str(nid) for nid in candidate_ids]
    if not candidates or not _policy_connection(c):
        return candidates
    if not isinstance(link_row, dict) or link_row.get('revoked'):
        return []
    link_id = str(link_row['id'])
    wid = str(workspace_id)
    receipts = _receipts_for_workspace(c, wid, tuple(candidates))
    if not receipts:
        return candidates
    from .adoption_audience import (
        channel_within,
        channels_by_key,
        live_audience,
    )
    receipts_by_target = {}
    focus = set()
    for row in receipts:
        target = str(row['target_note_id'])
        receipts_by_target.setdefault(target, []).append(row)
        focus.add(target)
        sources = _snapshot_sources(row['audience_snapshot'])
        if sources is not None:
            focus.update(sources)
    audience = live_audience(c, wid, sorted(focus))
    key = ('share_link', link_id)
    result = []
    for candidate in candidates:
        rows = receipts_by_target.get(candidate)
        if not rows:
            result.append(candidate)
            continue
        allowed = True
        target_info = audience.get(candidate) or {
            'readers': set(), 'writers': set(), 'channels': {}, 'share_roles': {},
        }
        target_cap = (target_info.get('channels') or {}).get(key)
        for row in rows:
            snap = row['audience_snapshot']
            if _receipt_invalid(snap) or target_cap is None:
                allowed = False
                break
            sources = _snapshot_sources(snap)
            confirmed_channels = channels_by_key(snap.get('added_channels'))
            if sources is None or confirmed_channels is None:
                allowed = False
                break
            _, _, common_channels = _common_audience(audience, sources)
            if not (
                (key in common_channels and channel_within(target_cap, common_channels[key]))
                or (key in confirmed_channels and channel_within(target_cap, confirmed_channels[key]))
            ):
                allowed = False
                break
        if allowed:
            result.append(candidate)
    return result


def redeemable_invite_link(c, workspace_id, link_row, target_note_id):
    """Return whether an invite link's channel is authorized for an adopted target."""
    if not _policy_connection(c):
        return True
    if not isinstance(link_row, dict):
        return False
    if link_row.get('scope_type') != 'note':
        # Workspace invite acceptance is checked by mutation validation and reads.
        return True
    allowed = public_link_allowed_targets(
        c, workspace_id, link_row, [str(target_note_id)],
    )
    return str(target_note_id) in allowed


def remember_redeemed_invite(c, user_id, role):
    if not _policy_connection(c):
        return
    current = getattr(c, _REDEMPTION_ATTR, None)
    if not isinstance(current, dict):
        current = {'readers': set(), 'writers': set()}
    current.setdefault('readers', set()).add(str(user_id))
    if role == 'editor':
        current.setdefault('writers', set()).add(str(user_id))
    try:
        setattr(c, _REDEMPTION_ATTR, current)
    except AttributeError:
        return
