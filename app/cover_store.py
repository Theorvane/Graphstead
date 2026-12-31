"""Locked cover asset state, quota reservations, bindings and ACL-bound resolution."""
import json
import uuid

from fastapi import HTTPException

from . import collection_store
from .domain import cover_rules
from .infra.cover_providers import safe_credit

RESERVED_BYTES = 2 * 1024 * 1024 + 256 * 1024
MAX_STAGE_PER_USER = 20
WORKSPACE_QUOTA_BYTES = 1024 * 1024 * 1024
STAGE_LEASE_HOURS = 24
ATTACHED_GRACE_DAYS = 30


def _uuid(value, *, code='cover_unavailable', status=404):
    try:
        parsed = uuid.UUID(str(value))
    except (ValueError, TypeError, AttributeError):
        raise HTTPException(status, code) from None
    if str(parsed).lower() != str(value).lower():
        raise HTTPException(status, code)
    return str(parsed)


def asset_hex_for_id(asset_id):
    return uuid.UUID(str(asset_id)).hex


def handle_for_id(asset_id):
    return 'cover:' + asset_hex_for_id(asset_id)


def _asset_id_from_handle(value):
    if not cover_rules.is_cover_handle(value):
        raise HTTPException(404, 'cover_unavailable')
    return cover_rules.asset_uuid_from_handle(value)


def _row_result(row, provider_id=None):
    return {
        'cover': handle_for_id(row['id']),
        'credit': safe_credit(row['credit']) or {},
        'width': int(row['width']),
        'height': int(row['height']),
        'provider': row['provider'],
        'source_id': row['source_id'],
    }


# ---------------------------------------------------------------------------
# Quota and staging transitions
# ---------------------------------------------------------------------------

def quota_usage(c, workspace_id, user_id):
    workspace_total = c.execute(
        """SELECT COALESCE(sum(reserved_bytes),0) AS used, count(*) AS active
             FROM cover_assets WHERE workspace_id=%s AND status IN ('pending','staged','attached')""",
        (workspace_id,),
    ).fetchone()
    stage_count = c.execute(
        """SELECT count(*) AS n FROM cover_assets
            WHERE workspace_id=%s AND creator_id=%s AND status IN ('pending','staged')
              AND (lease_expires IS NULL OR lease_expires>now())""",
        (workspace_id, user_id),
    ).fetchone()
    return int(workspace_total['used']), int(stage_count['n'])


def reserve_pending(c, *, workspace_id, user_id, request_id, request_fingerprint,
                    target_kind, target_id, collection_id, provider, source_id,
                    title, creator_name, credit):
    """Short transaction reservation. Caller holds the policy/advisory lock."""
    if c.execute('SELECT id FROM workspaces WHERE id=%s FOR UPDATE', (workspace_id,)).fetchone() is None:
        raise HTTPException(404, 'cover_unavailable')
    existing = c.execute(
        """SELECT * FROM cover_assets WHERE workspace_id=%s AND creator_id=%s
             AND request_id=%s FOR UPDATE""",
        (workspace_id, user_id, request_id),
    ).fetchone()
    if existing is not None:
        return existing, False
    used, stage_count = quota_usage(c, workspace_id, user_id)
    if stage_count >= MAX_STAGE_PER_USER:
        raise HTTPException(409, 'cover_quota_exceeded')
    if used + RESERVED_BYTES > WORKSPACE_QUOTA_BYTES:
        raise HTTPException(409, 'cover_quota_exceeded')
    asset_id = str(uuid.uuid4())
    row = c.execute(
        """INSERT INTO cover_assets(
             id, workspace_id, creator_id, request_id, request_fingerprint, status,
             target_kind, target_id, collection_id, provider, source_id, title,
             creator_name, credit, reserved_bytes, lease_expires, selection_expires)
           VALUES(%s,%s,%s,%s,%s,'pending',%s,%s,%s,%s,%s,%s,%s,%s::jsonb,%s,
                  now()+make_interval(hours=>%s),now()+make_interval(hours=>%s))
           RETURNING *""",
        (asset_id, workspace_id, user_id, request_id, request_fingerprint,
         target_kind, target_id, collection_id, provider, source_id, title,
         creator_name, json.dumps(credit or {}, ensure_ascii=False), RESERVED_BYTES,
         STAGE_LEASE_HOURS, STAGE_LEASE_HOURS),
    ).fetchone()
    return row, True


def mark_staged(c, *, asset_id, workspace_id, creator_id, banner_len, card_len,
                banner_sha256, card_sha256, width, height):
    row = c.execute(
        """UPDATE cover_assets
              SET status='staged', banner_len=%s, card_len=%s,
                  banner_sha256=%s, card_sha256=%s, width=%s, height=%s,
                  reserved_bytes=%s, lease_expires=now()+make_interval(hours=>%s),
                  selection_expires=now()+make_interval(hours=>%s),
                  staged_at=now(), updated=now()
            WHERE id=%s AND workspace_id=%s AND creator_id=%s AND status='pending'
            RETURNING *""",
        (int(banner_len), int(card_len), banner_sha256, card_sha256, int(width), int(height),
         int(banner_len) + int(card_len), STAGE_LEASE_HOURS, STAGE_LEASE_HOURS,
         asset_id, workspace_id, creator_id),
    ).fetchone()
    if row is None:
        raise HTTPException(409, 'cover_conflict')
    return row


def fail_pending(c, *, asset_id, workspace_id=None, creator_id=None):
    row = c.execute(
        """UPDATE cover_assets SET status='deleting', reserved_bytes=0, updated=now()
            WHERE id=%s AND status='pending'
              AND (%s::uuid IS NULL OR workspace_id=%s)
              AND (%s::uuid IS NULL OR creator_id=%s)
            RETURNING id""",
        (asset_id, workspace_id, workspace_id, creator_id, creator_id),
    ).fetchone()
    return row is not None


# ---------------------------------------------------------------------------
# Reference and copy checks
# ---------------------------------------------------------------------------

def is_referenced(c, handle):
    """Check every physical reference including deleted tombstones and linked copies."""
    if not cover_rules.is_cover_handle(handle):
        return False
    if c.execute('SELECT 1 FROM notes WHERE cover=%s LIMIT 1', (handle,)).fetchone():
        return True
    if c.execute('SELECT 1 FROM collection_items WHERE cover=%s LIMIT 1', (handle,)).fetchone():
        return True
    return False


def _is_workspace_member(c, workspace_id, user_id):
    return bool(c.execute(
        'SELECT 1 FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
        (workspace_id, user_id),
    ).fetchone())


def has_readable_reference(c, scope, workspace_id, handle):
    """True if the caller can currently read a live note/item referencing handle."""
    if not cover_rules.is_cover_handle(handle):
        return False
    readable = set(scope.ids(c, 'read'))
    note_rows = c.execute(
        """SELECT id FROM notes WHERE workspace_id=%s AND cover=%s AND NOT deleted
             AND id=ANY(%s::uuid[])""",
        (workspace_id, handle, list(readable) or ['00000000-0000-0000-0000-000000000000']),
    ).fetchall()
    if note_rows:
        return True
    # Standalone collection items are visible only to workspace members.
    if _is_workspace_member(c, workspace_id, scope.principal.user_id):
        if c.execute(
            """SELECT 1 FROM collection_items i
                 JOIN collections col ON col.id=i.collection_id AND col.workspace_id=i.workspace_id
                WHERE i.workspace_id=%s AND i.cover=%s AND i.note_id IS NULL LIMIT 1""",
            (workspace_id, handle),
        ).fetchone():
            return True
    return False


def verify_copyable(c, scope, workspace_id, value, *, extra_note_id=None):
    """Validate a copied cover value before assigning it to a new target."""
    if not cover_rules.is_cover_handle(value):
        return value
    asset_id = _asset_id_from_handle(value)
    asset = c.execute(
        'SELECT id, workspace_id, status FROM cover_assets WHERE id=%s AND workspace_id=%s',
        (asset_id, workspace_id),
    ).fetchone()
    if not asset or asset['status'] != 'attached':
        raise HTTPException(404, 'cover_unavailable')
    if extra_note_id is not None:
        readable = set(scope.ids(c, 'read'))
        if str(extra_note_id) in readable and c.execute(
            """SELECT 1 FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted AND cover=%s""",
            (extra_note_id, workspace_id, value),
        ).fetchone():
            return value
    if has_readable_reference(c, scope, workspace_id, value):
        return value
    raise HTTPException(404, 'cover_unavailable')


def _insert_reporting_event(c, asset_row):
    if asset_row['provider'] != 'unsplash':
        return None
    event_id = str(uuid.uuid4())
    row = c.execute(
        """INSERT INTO cover_reporting_events(id,asset_id,workspace_id,provider,event_kind,source_id)
           VALUES(%s,%s,%s,%s,'download',%s)
           ON CONFLICT(asset_id,provider,event_kind) DO NOTHING
           RETURNING id, asset_id, workspace_id, provider, event_kind, source_id""",
        (event_id, asset_row['id'], asset_row['workspace_id'], asset_row['provider'], asset_row['source_id']),
    ).fetchone()
    return dict(row) if row else None


def _target_matches(row, allowed_targets, draft_nonce):
    row_kind = row['target_kind']
    row_target = str(row['target_id'])
    row_collection = str(row['collection_id']) if row['collection_id'] else None
    for kind, target_id, collection_id in allowed_targets:
        if row_kind == kind and row_target == str(target_id):
            if kind != 'item' or row_collection is None or row_collection == (str(collection_id) if collection_id else None):
                return True
    if row_kind == 'draft' and draft_nonce is not None and row_target == str(draft_nonce):
        return True
    return False


def promote_cover(c, scope, *, workspace_id, target_kind, target_id, collection_id,
                  value, allowed_targets=None, draft_nonce=None, current_cover=None):
    """Atomically bind a staged selection or verify an authorized attached copy.

    Caller holds the policy lock and has already verified target write access.
    Returns ``(cover_value, reporting_event_or_none)``.
    """
    if not cover_rules.is_cover_handle(value):
        return value, None
    asset_id = _asset_id_from_handle(value)
    row = c.execute(
        'SELECT * FROM cover_assets WHERE id=%s AND workspace_id=%s FOR UPDATE',
        (asset_id, workspace_id),
    ).fetchone()
    if not row or row['status'] not in ('staged', 'attached'):
        raise HTTPException(404, 'cover_unavailable')
    if allowed_targets is None:
        allowed_targets = [(target_kind, target_id, collection_id)]
    if row['status'] == 'staged':
        if str(row['creator_id']) != str(scope.principal.user_id):
            raise HTTPException(404, 'cover_unavailable')
        if row['target_kind'] == 'draft' and draft_nonce is not None and str(row['target_id']) == str(draft_nonce):
            if current_cover not in (None, ''):
                raise HTTPException(409, 'cover_changed')
        elif not _target_matches(row, allowed_targets, None):
            raise HTTPException(404, 'cover_unavailable')
        expired = c.execute(
            """SELECT (lease_expires IS NOT NULL AND lease_expires<=now())
                       OR (selection_expires IS NOT NULL AND selection_expires<=now()) AS expired
                 FROM cover_assets WHERE id=%s""",
            (asset_id,),
        ).fetchone()
        if expired and expired['expired']:
            raise HTTPException(410, 'cover_expired')
        updated = c.execute(
            """UPDATE cover_assets
                  SET status='attached', attached_at=now(), lease_expires=NULL,
                      selection_expires=NULL, last_referenced=now(), updated=now(),
                      target_kind=%s, target_id=%s, collection_id=%s
                WHERE id=%s AND status='staged' AND workspace_id=%s
                RETURNING *""",
            (target_kind, target_id, collection_id, asset_id, workspace_id),
        ).fetchone()
        if updated is None:
            raise HTTPException(409, 'cover_conflict')
        event = _insert_reporting_event(c, updated)
        return value, event
    # Attached asset: allowed only with a currently readable source reference.
    if not has_readable_reference(c, scope, workspace_id, value):
        raise HTTPException(404, 'cover_unavailable')
    c.execute('UPDATE cover_assets SET last_referenced=now(), updated=now() WHERE id=%s', (asset_id,))
    return value, None


def touch_release(c, workspace_id, old_value):
    """Start the 30-day unreferenced grace when a target drops a photo cover."""
    if not cover_rules.is_cover_handle(old_value):
        return
    asset_id = _asset_id_from_handle(old_value)
    c.execute(
        """UPDATE cover_assets SET last_referenced=now(), updated=now()
            WHERE id=%s AND workspace_id=%s AND status='attached'""",
        (asset_id, workspace_id),
    )


# ---------------------------------------------------------------------------
# Media authorization and batch resolve
# ---------------------------------------------------------------------------

def load_media(c, scope, workspace_id, kind, target_id, asset_hex):
    """Authorize a media read for the exact current binding; generic 404 otherwise."""
    if kind not in ('note', 'item', 'draft'):
        raise HTTPException(404, 'cover_unavailable')
    if not isinstance(asset_hex, str) or len(asset_hex) != 32:
        raise HTTPException(404, 'cover_unavailable')
    try:
        asset_uuid = str(uuid.UUID(hex=asset_hex))
    except ValueError:
        raise HTTPException(404, 'cover_unavailable') from None
    if asset_hex != asset_hex.lower():
        raise HTTPException(404, 'cover_unavailable')
    handle = 'cover:' + asset_hex
    asset = c.execute(
        'SELECT * FROM cover_assets WHERE id=%s AND workspace_id=%s',
        (asset_uuid, workspace_id),
    ).fetchone()
    if not asset or asset['status'] == 'deleting':
        raise HTTPException(404, 'cover_unavailable')
    if kind == 'note':
        readable = set(scope.ids(c, 'read'))
        if str(target_id) not in readable:
            raise HTTPException(404, 'cover_unavailable')
        note = c.execute(
            'SELECT id, workspace_id, cover FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted',
            (target_id, workspace_id),
        ).fetchone()
        if (not note or note['cover'] != handle or asset['status'] != 'attached'):
            raise HTTPException(404, 'cover_unavailable')
        return asset
    if kind == 'item':
        if not _is_workspace_member(c, workspace_id, scope.principal.user_id):
            raise HTTPException(404, 'cover_unavailable')
        # target_id for media path is the item id; resolve its collection from the scoped item.
        item_col = c.execute(
            """SELECT i.collection_id FROM collection_items i
                 JOIN collections col ON col.id=i.collection_id AND col.workspace_id=i.workspace_id
                WHERE i.id=%s AND i.workspace_id=%s""",
            (target_id, workspace_id),
        ).fetchone()
        if not item_col:
            raise HTTPException(404, 'cover_unavailable')
        readable = set(collection_store.readable_note_ids(scope, c))
        eff = collection_store.load_effective_item(c, workspace_id, str(item_col['collection_id']), str(target_id), readable)
        if not eff or (eff.get('cover') or '') != handle or asset['status'] != 'attached':
            raise HTTPException(404, 'cover_unavailable')
        return asset
    # draft: only its creator, while an unexpired staged selection exists.
    if str(asset['creator_id']) != str(scope.principal.user_id):
        raise HTTPException(404, 'cover_unavailable')
    if asset['target_kind'] != 'draft' or str(asset['target_id']) != str(target_id):
        raise HTTPException(404, 'cover_unavailable')
    if asset['status'] != 'staged':
        raise HTTPException(404, 'cover_unavailable')
    scope.can_create(c)
    active = c.execute(
        """SELECT (lease_expires IS NOT NULL AND lease_expires<=now())
                   OR (selection_expires IS NOT NULL AND selection_expires<=now()) AS expired
             FROM cover_assets WHERE id=%s""",
        (asset['id'],),
    ).fetchone()
    if active and active['expired']:
        raise HTTPException(404, 'cover_unavailable')
    return asset


def draft_asset_for(c, scope, workspace_id, nonce, asset_hex):
    """Resolve a still-owned staged draft selection for draft media/display."""
    return load_media(c, scope, workspace_id, 'draft', nonce, asset_hex)


def _media_paths(workspace_id, kind, target_id, asset_hex):
    base = f'/api/covers/media/{workspace_id}/{kind}/{target_id}/{asset_hex}'
    return {'card': f'{base}/card', 'banner': f'{base}/banner'}


def resolve_entries(c, scope, entries):
    """Authorize up to 50 current (target, cover) handles with no external I/O."""
    output = []
    for entry in entries:
        target = entry['target']
        cover = entry['cover']
        if not cover_rules.is_cover_handle(cover):
            continue
        asset_hex = cover_rules.asset_hex_from_handle(cover)
        try:
            asset_uuid = str(uuid.UUID(hex=asset_hex))
        except ValueError:
            continue
        kind = target['kind']
        if kind == 'note':
            nid = target['id']
            row = c.execute(
                'SELECT id, workspace_id, cover FROM notes WHERE id=%s AND NOT deleted',
                (nid,),
            ).fetchone()
            if not row or row['cover'] != cover:
                continue
            if nid not in set(scope.ids(c, 'read')):
                continue
            wid = str(row['workspace_id'])
            target_id = nid
        elif kind == 'item':
            wid = scope.principal.workspace_id
            if not _is_workspace_member(c, wid, scope.principal.user_id):
                continue
            cid, iid = target['collection_id'], target['id']
            if not c.execute('SELECT 1 FROM collections WHERE id=%s AND workspace_id=%s', (cid, wid)).fetchone():
                continue
            readable = set(collection_store.readable_note_ids(scope, c))
            eff = collection_store.load_effective_item(c, wid, cid, iid, readable)
            if not eff or (eff.get('cover') or '') != cover:
                continue
            target_id = iid
        elif kind == 'draft':
            wid = scope.principal.workspace_id
            nonce = target['nonce']
            staged_asset = c.execute(
                'SELECT * FROM cover_assets WHERE id=%s AND workspace_id=%s',
                (asset_uuid, wid),
            ).fetchone()
            if (not staged_asset or str(staged_asset['creator_id']) != str(scope.principal.user_id)
                    or staged_asset['target_kind'] != 'draft' or str(staged_asset['target_id']) != nonce
                    or staged_asset['status'] != 'staged'):
                continue
            expired = c.execute(
                """SELECT (lease_expires IS NOT NULL AND lease_expires<=now())
                           OR (selection_expires IS NOT NULL AND selection_expires<=now()) AS expired
                     FROM cover_assets WHERE id=%s""",
                (asset_uuid,),
            ).fetchone()
            if expired and expired['expired']:
                continue
            try:
                scope.can_create(c)
            except HTTPException:
                continue
            target_id = nonce
        else:
            continue
        if kind == 'draft':
            asset = staged_asset
        else:
            asset = c.execute(
                """SELECT id, workspace_id, status, credit, width, height
                     FROM cover_assets WHERE id=%s AND workspace_id=%s AND status='attached'""",
                (asset_uuid, wid),
            ).fetchone()
        if not asset:
            continue
        credit = safe_credit(asset['credit'])
        if credit is None:
            continue
        output.append({
            'target': target,
            'cover': cover,
            'credit': credit,
            'width': int(asset['width']),
            'height': int(asset['height']),
            'media': _media_paths(wid, kind, target_id, asset_hex),
        })
    return output


def public_credit(c, workspace_id, cover_value):
    """Safe stored credit for a published note cover handle, if attached."""
    if not cover_rules.is_cover_handle(cover_value):
        return None
    asset_id = _asset_id_from_handle(cover_value)
    row = c.execute(
        """SELECT credit, width, height FROM cover_assets
            WHERE id=%s AND workspace_id=%s AND status='attached'""",
        (asset_id, workspace_id),
    ).fetchone()
    if not row:
        return None
    credit = safe_credit(row['credit'])
    if credit is None:
        return None
    return {'credit': credit, 'width': int(row['width']), 'height': int(row['height'])}


# ---------------------------------------------------------------------------
# Cleanup claims
# ---------------------------------------------------------------------------

def claim_deletions(c, *, limit=100):
    """Mark expired stages and long-unreferenced attached rows deleting under lock."""
    rows = c.execute(
        """SELECT * FROM cover_assets
            WHERE (status IN ('pending','staged')
                   AND lease_expires IS NOT NULL AND lease_expires<now())
               OR (status='attached'
                   AND COALESCE(last_referenced, attached_at, updated) < now()-make_interval(days=>%s))
            ORDER BY updated, id LIMIT %s FOR UPDATE SKIP LOCKED""",
        (ATTACHED_GRACE_DAYS, limit),
    ).fetchall()
    claimed = []
    for row in rows:
        if row['status'] == 'attached':
            if is_referenced(c, handle_for_id(row['id'])):
                c.execute('UPDATE cover_assets SET last_referenced=now() WHERE id=%s', (row['id'],))
                continue
        updated = c.execute(
            """UPDATE cover_assets SET status='deleting', reserved_bytes=0, updated=now()
                WHERE id=%s AND status=%s RETURNING *""",
            (row['id'], row['status']),
        ).fetchone()
        if updated:
            claimed.append(dict(updated))
    return claimed


def deleting_assets(c, *, limit=100):
    return [dict(row) for row in c.execute(
        """SELECT * FROM cover_assets WHERE status='deleting'
            ORDER BY updated, id LIMIT %s""",
        (limit,),
    ).fetchall()]


def remove_deleted_row(c, asset_id):
    row = c.execute(
        "DELETE FROM cover_assets WHERE id=%s AND status='deleting' RETURNING id",
        (asset_id,),
    ).fetchone()
    return row is not None


def claim_reporting_event(c, event_id, *, max_attempts=3, lease_seconds=60):
    """Atomically reserve one delivery attempt for a pending reporting event.

    A fresh event (attempts=0) is claimable immediately; later claims require
    the lease to have expired so concurrent API/worker instances skip actively
    leased events. The attempt is reserved before any external I/O.
    """
    row = c.execute(
        """UPDATE cover_reporting_events
              SET attempts = attempts + 1, updated = clock_timestamp()
            WHERE id=%s AND status='pending' AND attempts < %s
              AND (attempts = 0
                   OR updated <= clock_timestamp() - make_interval(secs => %s))
            RETURNING *""",
        (event_id, int(max_attempts), int(lease_seconds)),
    ).fetchone()
    return dict(row) if row else None


def expire_exhausted_reporting_events(c, *, max_attempts=3, lease_seconds=60):
    """Terminalize abandoned final-attempt events after their lease expires."""
    c.execute(
        """UPDATE cover_reporting_events
              SET status='failed',
                  updated=clock_timestamp()
            WHERE status='pending'
              AND attempts >= %s
              AND updated <= clock_timestamp() - make_interval(secs => %s)""",
        (int(max_attempts), int(lease_seconds)),
    )


def pending_reporting_events(c, *, limit=100, max_attempts=3, due_only=False,
                             lease_seconds=60):
    where = [
        "e.status='pending'",
        'e.attempts < %s',
        "(e.attempts = 0 OR e.updated <= clock_timestamp() - make_interval(secs => %s))",
    ]
    params = [int(max_attempts), int(lease_seconds)]
    if due_only:
        # Exponential retry backoff: immediate on first attempt, then 60s, 120s, ...
        where.append(
            "(e.attempts = 0 OR e.updated <= clock_timestamp() - make_interval("
            "secs => LEAST(3600, 60 * power(2, LEAST(GREATEST(e.attempts - 1, 0), 5)))))"
        )
    params.append(int(limit))
    return [dict(row) for row in c.execute(
        f"""SELECT e.*, a.workspace_id FROM cover_reporting_events e
             JOIN cover_assets a ON a.id=e.asset_id
            WHERE {' AND '.join(where)} ORDER BY e.created, e.id LIMIT %s""",
        params,
    ).fetchall()]
