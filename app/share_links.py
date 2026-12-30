"""Notion-style share links: public read-only publishing and scoped invite links."""
import re
import secrets
import uuid

from fastapi import Depends, HTTPException, Response

from .domain.preview import render_preview
from .domain import cover_rules
from . import cover_store
from .infra import cover_storage
from .infra.storage import db
from .adoption_audience import (
    CONTINUING_POLICY_DETAIL,
    capture_direct_mutation_state,
    public_link_allowed_targets,
    redeemable_invite_link,
    remember_redeemed_invite,
    validate_continuing_mutation,
)
from .workspace_api import identifier, mutation
from .workspace_migration import POLICY_LOCK

TOKEN_PATTERN = re.compile(r'^[A-Za-z0-9_-]{16,128}$')
ROLE_RANK = {'viewer': 1, 'editor': 2, 'owner': 3}


def migrate_share_links(c):
    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
    c.execute("""
      CREATE TABLE IF NOT EXISTS share_links(
        id uuid PRIMARY KEY,
        token text UNIQUE NOT NULL,
        scope_type text NOT NULL CHECK(scope_type IN ('note','workspace')),
        workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        note_id uuid REFERENCES notes(id) ON DELETE CASCADE,
        access_mode text NOT NULL CHECK(access_mode IN ('public_read','invite')),
        role text NOT NULL CHECK(role IN ('viewer','editor')),
        revoked boolean NOT NULL DEFAULT false,
        expires timestamptz NULL,
        created_by uuid NOT NULL REFERENCES app_users(id),
        created timestamptz NOT NULL DEFAULT now(),
        CHECK((scope_type='note' AND note_id IS NOT NULL) OR (scope_type='workspace' AND note_id IS NULL))
      );
      CREATE INDEX IF NOT EXISTS share_links_scope_idx
        ON share_links(workspace_id, note_id) WHERE NOT revoked;
    """)
    if not c.execute(
        "SELECT 1 FROM pg_trigger WHERE tgname='access_changed' AND tgrelid='share_links'::regclass"
    ).fetchone():
        c.execute(
            "CREATE TRIGGER access_changed BEFORE INSERT OR UPDATE OR DELETE ON share_links "
            "FOR EACH STATEMENT EXECUTE FUNCTION bump_access_version()"
        )


def is_valid_share_token(token: str) -> bool:
    return isinstance(token, str) and bool(TOKEN_PATTERN.fullmatch(token))


def merge_role(existing: str | None, granted: str) -> str:
    if existing in ROLE_RANK and ROLE_RANK[existing] >= ROLE_RANK.get(granted, 0):
        return existing
    return granted


def validate_share_link_request(body: dict):
    if not isinstance(body, dict):
        raise ValueError('Invalid share link payload')
    allowed = {'access_mode', 'role', 'expires_days', 'reset'}
    if set(body) - allowed:
        raise ValueError('Unknown share link field')
    access_mode = body.get('access_mode')
    if access_mode not in {'public_read', 'invite'}:
        raise ValueError('access_mode must be public_read or invite')
    role = body.get('role', 'viewer')
    if role not in {'viewer', 'editor'}:
        raise ValueError('role must be viewer or editor')
    if access_mode == 'public_read' and role != 'viewer':
        raise ValueError('Public web share links are read-only (viewer)')
    expires_days = body.get('expires_days', None)
    if expires_days is not None:
        if type(expires_days) is not int or not 1 <= expires_days <= 365:
            raise ValueError('expires_days must be an integer between 1 and 365')
    reset = body.get('reset', False)
    if type(reset) is not bool:
        raise ValueError('reset must be a boolean')
    return access_mode, role, expires_days, reset


def filter_public_workspace_notes(rows: list[dict]) -> list[dict]:
    """Keep only notes whose full ancestry within the workspace is unrestricted."""
    # Traverse only from live public roots. Orphans, cycles and descendants
    # of unavailable parents never acquire visibility.
    children = {}
    pending = []
    for row in rows:
        if row.get('restricted') or row.get('deleted'):
            continue
        if row['parent_id'] is None:
            pending.append(str(row['id']))
        else:
            children.setdefault(str(row['parent_id']), []).append(str(row['id']))
    allowed = set()
    while pending:
        nid = pending.pop()
        if nid not in allowed:
            allowed.add(nid)
            pending.extend(children.get(nid, ()))
    return [row for row in rows if str(row['id']) in allowed]


def _format_link(row: dict, origin: str) -> dict:
    return {
        'id': str(row['id']),
        'token': row['token'],
        'scope_type': row['scope_type'],
        'workspace_id': str(row['workspace_id']),
        'note_id': str(row['note_id']) if row['note_id'] else None,
        'access_mode': row['access_mode'],
        'role': row['role'],
        'expires': row['expires'],
        'created': row['created'],
        'url': f"{origin}/s/{row['token']}",
    }


def _upsert_link(c, scope, scope_type: str, note_id: str | None, body: dict, origin: str) -> dict:
    access_mode, role, expires_days, reset = validate_share_link_request(body)
    wid = scope.principal.workspace_id
    direct = (
        False
        if getattr(c, '_graphstead_policy_managed', False)
        else capture_direct_mutation_state(scope, c)
    )
    if scope_type == 'note':
        note = c.execute(
            'SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted',
            (note_id,),
        ).fetchone()
        if not note or str(note['workspace_id']) != wid:
            raise HTTPException(404, 'Note not found')
        existing = c.execute(
            """SELECT * FROM share_links
               WHERE scope_type='note' AND workspace_id=%s AND note_id=%s
                 AND access_mode=%s AND NOT revoked AND (expires IS NULL OR expires>now())
               ORDER BY created DESC LIMIT 1""",
            (wid, note_id, access_mode),
        ).fetchone()
    else:
        existing = c.execute(
            """SELECT * FROM share_links
               WHERE scope_type='workspace' AND workspace_id=%s AND note_id IS NULL
                 AND access_mode=%s AND NOT revoked AND (expires IS NULL OR expires>now())
               ORDER BY created DESC LIMIT 1""",
            (wid, access_mode),
        ).fetchone()

    if existing and not reset:
        if expires_days is None:
            row = c.execute(
                'UPDATE share_links SET role=%s WHERE id=%s RETURNING *',
                (role, existing['id']),
            ).fetchone()
        else:
            row = c.execute(
                'UPDATE share_links SET role=%s, expires=now()+make_interval(days=>%s) WHERE id=%s RETURNING *',
                (role, expires_days, existing['id']),
            ).fetchone()
        result = _format_link(row, origin)
        if direct:
            validate_continuing_mutation(scope, c)
        return result

    if existing and reset:
        c.execute('UPDATE share_links SET revoked=true WHERE id=%s', (existing['id'],))

    lid = str(uuid.uuid4())
    token = secrets.token_urlsafe(24)
    if expires_days is None:
        row = c.execute(
            """INSERT INTO share_links(id,token,scope_type,workspace_id,note_id,access_mode,role,expires,created_by)
               VALUES(%s,%s,%s,%s,%s,%s,%s,NULL,%s) RETURNING *""",
            (lid, token, scope_type, wid, note_id, access_mode, role, scope.principal.user_id),
        ).fetchone()
    else:
        row = c.execute(
            """INSERT INTO share_links(id,token,scope_type,workspace_id,note_id,access_mode,role,expires,created_by)
               VALUES(%s,%s,%s,%s,%s,%s,%s,now()+make_interval(days=>%s),%s) RETURNING *""",
            (lid, token, scope_type, wid, note_id, access_mode, role, expires_days, scope.principal.user_id),
        ).fetchone()
    result = _format_link(row, origin)
    if direct:
        validate_continuing_mutation(scope, c)
    return result


def _public_resolver(public_notes: list[dict]):
    by_id = {str(n['id']): str(n['id']) for n in public_notes}
    by_title: dict[str, list[str]] = {}
    for n in public_notes:
        by_title.setdefault(n['title'].strip().lower(), []).append(str(n['id']))

    def resolve(target: str):
        raw = target.strip()
        if raw.lower().startswith('id:'):
            candidate = raw[3:].strip()
            return by_id.get(candidate)
        matches = by_title.get(raw.lower(), [])
        return matches[0] if len(matches) == 1 else None

    return resolve


def _live_note_sql(columns):
    # Explicit single-page links may publish restricted notes, but never orphans.
    return f"""WITH RECURSIVE path AS (
        SELECT id,parent_id,workspace_id FROM notes WHERE id=%s AND NOT deleted
        UNION SELECT n.id,n.parent_id,n.workspace_id FROM notes n JOIN path p
          ON n.id=p.parent_id AND n.workspace_id=p.workspace_id WHERE NOT n.deleted
    ) SELECT {columns} FROM notes WHERE id=%s AND EXISTS(SELECT 1 FROM path WHERE parent_id IS NULL)"""


def _resolve_public_cover(c, token, nid, asset_hex):
    """Authorize a public cover read against the live published-note binding."""
    if not is_valid_share_token(token) or not isinstance(asset_hex, str):
        return None
    if len(asset_hex) != 32 or any(ch not in '0123456789abcdef' for ch in asset_hex):
        return None
    try:
        asset_uuid = str(uuid.UUID(hex=asset_hex))
    except ValueError:
        return None
    catalog = c.execute(
        """SELECT l.* FROM share_links l
            WHERE l.token=%s AND NOT l.revoked AND (l.expires IS NULL OR l.expires>now())""",
        (token,),
    ).fetchone()
    if not catalog or catalog['access_mode'] != 'public_read':
        return None
    link = dict(catalog)
    wid = str(link['workspace_id'])
    if link['scope_type'] == 'note':
        if not link.get('note_id') or str(link['note_id']) != nid:
            return None
        nrow = c.execute(
            _live_note_sql('id, workspace_id, cover'),
            (nid, nid),
        ).fetchone()
        if not nrow or str(nrow['workspace_id']) != wid:
            return None
        allowed = public_link_allowed_targets(c, wid, link, [nid])
        if nid not in allowed:
            return None
    else:
        note = c.execute(
            'SELECT id, workspace_id, cover FROM notes WHERE id=%s AND NOT deleted',
            (nid,),
        ).fetchone()
        if not note or str(note['workspace_id']) != wid:
            return None
        ancestry = c.execute(
            'SELECT id, parent_id, restricted FROM notes WHERE workspace_id=%s AND NOT deleted',
            (wid,),
        ).fetchall()
        allowed = [str(r['id']) for r in filter_public_workspace_notes(ancestry)]
        if nid not in allowed:
            return None
        allowed = public_link_allowed_targets(c, wid, link, allowed)
        if nid not in allowed:
            return None
        nrow = note
    if (nrow['cover'] or '') != 'cover:' + asset_hex:
        return None
    asset = c.execute(
        """SELECT * FROM cover_assets WHERE id=%s AND workspace_id=%s AND status='attached'""",
        (asset_uuid, wid),
    ).fetchone()
    if not asset:
        return None
    return dict(link), dict(asset), wid


def register_share_links(app, origin: str, current, write_guard):
    @app.get('/api/notes/{nid}/share-links')
    def list_note_share_links(nid: str, row=Depends(current)):
        nid = identifier(nid)
        scope = row['scope']
        scope.admin()
        with db() as c:
            note = c.execute(
                'SELECT workspace_id FROM notes WHERE id=%s AND NOT deleted', (nid,)
            ).fetchone()
            if not note or str(note['workspace_id']) != scope.principal.workspace_id:
                raise HTTPException(404, 'Note not found')
            rows = c.execute(
                """SELECT * FROM share_links
                   WHERE scope_type='note' AND workspace_id=%s AND note_id=%s
                     AND NOT revoked AND (expires IS NULL OR expires>now())
                   ORDER BY created DESC""",
                (scope.principal.workspace_id, nid),
            ).fetchall()
        return [_format_link(r, origin) for r in rows]

    @app.post('/api/notes/{nid}/share-links')
    def create_note_share_link(nid: str, body: dict, row=Depends(write_guard)):
        nid = identifier(nid)
        with mutation(row['scope']) as c:
            return _upsert_link(c, row['scope'], 'note', nid, body, origin)

    @app.delete('/api/notes/{nid}/share-links/{lid}')
    def revoke_note_share_link(nid: str, lid: str, row=Depends(write_guard)):
        nid = identifier(nid)
        lid = identifier(lid)
        scope = row['scope']
        with mutation(scope) as c:
            updated = c.execute(
                """UPDATE share_links SET revoked=true
                   WHERE id=%s AND scope_type='note' AND note_id=%s AND workspace_id=%s AND NOT revoked
                   RETURNING id""",
                (lid, nid, scope.principal.workspace_id),
            ).fetchone()
            if not updated:
                raise HTTPException(404, 'Share link not found')
        return {'ok': True}

    @app.get('/api/workspace/share-links')
    def list_workspace_share_links(row=Depends(current)):
        scope = row['scope']
        scope.admin()
        with db() as c:
            rows = c.execute(
                """SELECT * FROM share_links
                   WHERE scope_type='workspace' AND workspace_id=%s AND note_id IS NULL
                     AND NOT revoked AND (expires IS NULL OR expires>now())
                   ORDER BY created DESC""",
                (scope.principal.workspace_id,),
            ).fetchall()
        return [_format_link(r, origin) for r in rows]

    @app.post('/api/workspace/share-links')
    def create_workspace_share_link(body: dict, row=Depends(write_guard)):
        with mutation(row['scope']) as c:
            return _upsert_link(c, row['scope'], 'workspace', None, body, origin)

    @app.delete('/api/workspace/share-links/{lid}')
    def revoke_workspace_share_link(lid: str, row=Depends(write_guard)):
        lid = identifier(lid)
        scope = row['scope']
        with mutation(scope) as c:
            updated = c.execute(
                """UPDATE share_links SET revoked=true
                   WHERE id=%s AND scope_type='workspace' AND workspace_id=%s AND NOT revoked
                   RETURNING id""",
                (lid, scope.principal.workspace_id),
            ).fetchone()
            if not updated:
                raise HTTPException(404, 'Share link not found')
        return {'ok': True}

    @app.get('/api/public/share/{token}')
    def inspect_public_share(token: str, note: str | None = None):
        if not is_valid_share_token(token):
            raise HTTPException(404, 'Share link not found or expired')
        requested_note = identifier(note) if note else None
        with db() as c:
            # Resolve the link, ancestry and selected body against one snapshot.
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
            link = c.execute(
                """SELECT l.*, w.name AS workspace_name
                   FROM share_links l
                   JOIN workspaces w ON w.id=l.workspace_id
                   WHERE l.token=%s AND NOT l.revoked AND (l.expires IS NULL OR l.expires>now())""",
                (token,),
            ).fetchone()
            if not link:
                raise HTTPException(404, 'Share link not found or expired')

            if link['access_mode'] == 'invite':
                note_title = None
                note_icon = ''
                if link['scope_type'] == 'note':
                    if not redeemable_invite_link(
                        c, link['workspace_id'], link, link['note_id'],
                    ):
                        raise HTTPException(404, 'Shared page is no longer available')
                    nrow = c.execute(
                        _live_note_sql('title, icon'),
                        (link['note_id'],link['note_id']),
                    ).fetchone()
                    if not nrow:
                        raise HTTPException(404, 'Shared page is no longer available')
                    note_title = nrow['title']
                    note_icon = nrow['icon'] or ''
                return {
                    'kind': 'invite',
                    'scope_type': link['scope_type'],
                    'role': link['role'],
                    'workspace_name': link['workspace_name'],
                    'note_title': note_title,
                    'note_icon': note_icon,
                    'expires': link['expires'],
                }

            # Public read-only published view
            if link['scope_type'] == 'note':
                nrow = c.execute(
                    _live_note_sql('id, title, body, rev, updated, icon, cover'),
                    (link['note_id'],link['note_id']),
                ).fetchone()
                if not nrow:
                    raise HTTPException(404, 'Published page is no longer available')
                if str(link['note_id']) not in public_link_allowed_targets(
                    c, link['workspace_id'], link, [str(link['note_id'])],
                ):
                    raise HTTPException(404, 'Published page is no longer available')
                rendered = render_preview({'body': nrow['body']}, lambda _t: None)
                return {
                    'kind': 'public_read',
                    'scope_type': 'note',
                    'workspace_name': link['workspace_name'],
                    'note': {
                        'id': str(nrow['id']),
                        'title': nrow['title'],
                        'icon': nrow['icon'] or '',
                        'cover': nrow['cover'] or '',
                        'cover_credit': cover_store.public_credit(c, str(link['workspace_id']), nrow['cover'] or ''),
                        'rev': nrow['rev'],
                        'updated': nrow['updated'],
                        'html': rendered['html'],
                    },
                }

            # Apply the display limit only after checking complete ancestry.
            ancestry = c.execute(
                'SELECT id, parent_id, restricted FROM notes WHERE workspace_id=%s AND NOT deleted',
                (link['workspace_id'],),
            ).fetchall()
            allowed = [
                str(r['id']) for r in filter_public_workspace_notes(ancestry)
            ]
            allowed = public_link_allowed_targets(
                c, link['workspace_id'], link, allowed,
            )
            public_rows = c.execute(
                """SELECT id, title, parent_id, icon, cover, updated, rev
                   FROM notes WHERE workspace_id=%s AND id=ANY(%s::uuid[])
                   ORDER BY title, id LIMIT 1000""",
                (link['workspace_id'], allowed),
            ).fetchall()
            public_ids = {str(r['id']) for r in public_rows}
            active_id = None
            if requested_note and requested_note in public_ids:
                active_id = requested_note
            elif public_rows:
                roots = [r for r in public_rows if not r['parent_id'] or str(r['parent_id']) not in public_ids]
                active_id = str((roots[0] if roots else public_rows[0])['id'])

            active_note = None
            if active_id:
                nrow = c.execute(
                    """SELECT id, title, body, rev, updated, icon, cover FROM notes
                       WHERE workspace_id=%s AND id=%s AND NOT deleted AND NOT restricted""",
                    (link['workspace_id'], active_id),
                ).fetchone()
                if nrow:
                    rendered = render_preview({'body': nrow['body']}, _public_resolver(public_rows))
                    active_note = {
                        'id': str(nrow['id']),
                        'title': nrow['title'],
                        'icon': nrow['icon'] or '',
                        'cover': nrow['cover'] or '',
                        'cover_credit': cover_store.public_credit(c, str(link['workspace_id']), nrow['cover'] or ''),
                        'rev': nrow['rev'],
                        'updated': nrow['updated'],
                        'html': rendered['html'],
                    }

            return {
                'kind': 'public_read',
                'scope_type': 'workspace',
                'workspace_name': link['workspace_name'],
                'notes': [
                    {
                        'id': str(r['id']),
                        'title': r['title'],
                        'parent_id': str(r['parent_id']) if r['parent_id'] and str(r['parent_id']) in public_ids else None,
                        'icon': r['icon'] or '',
                        'cover': r['cover'] or '',
                        'cover_credit': cover_store.public_credit(c, str(link['workspace_id']), r['cover'] or ''),
                        'rev': r['rev'],
                        'updated': r['updated'],
                    }
                    for r in public_rows
                ],
                'active_note': active_note,
            }

    @app.get('/api/public/share/{token}/notes/{nid}/cover/{asset_hex}')
    def public_share_cover(token: str, nid: str, asset_hex: str):
        if not is_valid_share_token(token):
            raise HTTPException(404, 'cover_unavailable')
        try:
            canonical_nid = identifier(nid)
        except (ValueError, TypeError):
            raise HTTPException(404, 'cover_unavailable') from None
        if len(asset_hex) != 32 or any(ch not in '0123456789abcdef' for ch in asset_hex):
            raise HTTPException(404, 'cover_unavailable')
        with db() as c:
            resolved = _resolve_public_cover(c, token, canonical_nid, asset_hex)
            if not resolved:
                raise HTTPException(404, 'cover_unavailable')
            _link, asset, wid = resolved
            expected_sha = asset['banner_sha256']
        try:
            client = cover_storage.make_client()
            data = cover_storage.read_cover(
                client, wid, asset_hex, 'banner', expected_sha, cover_storage.MAX_BANNER_BYTES)
        except cover_storage.CoverStorageError as error:
            if error.code in ('missing', 'invalid'):
                raise HTTPException(404, 'cover_unavailable') from None
            raise HTTPException(503, 'cover_unavailable') from None
        # Recheck expiry/revocation/ancestry/binding after bounded storage I/O.
        with db() as c:
            recheck = _resolve_public_cover(c, token, canonical_nid, asset_hex)
            if not recheck:
                raise HTTPException(404, 'cover_unavailable')
        return Response(
            content=data,
            media_type='image/webp',
            headers={
                'Content-Length': str(len(data)),
                'X-Content-Type-Options': 'nosniff',
                'Cache-Control': 'no-store',
                'Cross-Origin-Resource-Policy': 'same-origin',
            },
        )

    @app.post('/api/share/{token}/accept')
    def accept_share_invite(token: str, row=Depends(write_guard)):
        if not is_valid_share_token(token):
            raise HTTPException(404, 'Invite link not found or expired')
        scope = row['scope']
        uid = scope.principal.user_id
        with mutation(scope, False) as c:
            link = c.execute(
                """SELECT * FROM share_links
                   WHERE token=%s AND access_mode='invite'
                     AND NOT revoked AND (expires IS NULL OR expires>now())""",
                (token,),
            ).fetchone()
            if not link:
                raise HTTPException(404, 'Invite link not found or expired')

            if c.execute('SELECT 1 FROM blocked_invite_recipients WHERE link_id=%s AND user_id=%s',
                         (link['id'], uid)).fetchone():
                raise HTTPException(403, 'Ask the owner for a new invitation')
            wid = str(link['workspace_id'])
            if link['scope_type'] == 'note' and not redeemable_invite_link(
                c, wid, link, link['note_id'],
            ):
                raise HTTPException(409, CONTINUING_POLICY_DETAIL)
            if link['scope_type'] == 'workspace':
                existing = c.execute(
                    'SELECT role FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                    (wid, uid),
                ).fetchone()
                final_role = merge_role(existing['role'] if existing else None, link['role'])
                c.execute(
                    """INSERT INTO workspace_members(workspace_id,user_id,role) VALUES(%s,%s,%s)
                       ON CONFLICT(workspace_id,user_id) DO UPDATE SET role=excluded.role""",
                    (wid, uid, final_role),
                )
                return {
                    'ok': True,
                    'scope_type': 'workspace',
                    'workspace_id': wid,
                    'note_id': None,
                    'role': final_role,
                }

            nid = str(link['note_id'])
            nrow = c.execute(
                _live_note_sql('id'), (nid,nid)
            ).fetchone()
            if not nrow:
                raise HTTPException(404, 'Shared page is no longer available')
            existing_share = c.execute(
                'SELECT role FROM note_shares WHERE note_id=%s AND user_id=%s',
                (nid, uid),
            ).fetchone()
            final_role = merge_role(existing_share['role'] if existing_share else None, link['role'])
            c.execute(
                """INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,%s,%s)
                   ON CONFLICT(note_id,user_id) DO UPDATE SET role=excluded.role""",
                (nid, uid, final_role, link['created_by']),
            )
            remember_redeemed_invite(c, uid, final_role)
            return {
                'ok': True,
                'scope_type': 'note',
                'workspace_id': wid,
                'note_id': nid,
                'role': final_role,
            }
