"""Owner-only trash listing and safe restore.

Deleted rows are queried directly by active workspace; scope.ids() keeps
excluding them. Restore never widens visibility: public/invite links stay
revoked, and a page whose parent is still deleted only returns to the root as
an owner-only restricted page after explicit confirmation.
"""
from fastapi import Depends, HTTPException

from .infra.storage import db
from .workspace_api import identifier, mutation


def _search(value):
    if not isinstance(value, str) or '\x00' in value or len(value) > 200:
        raise ValueError('Search query must be at most 200 characters')
    escaped = value.strip().replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
    return '%' + escaped + '%'


def _flag(body, key):
    value = body.get(key, False)
    if type(value) is not bool:
        raise ValueError(f'{key} must be a boolean')
    return value


def register_trash_api(app, current, write_guard):
    @app.get('/api/trash')
    def trash(q: str = '', limit: int = 50, offset: int = 0, row=Depends(current)):
        scope = row['scope']
        pattern = _search(q)
        if not 1 <= limit <= 100 or not 0 <= offset <= 10000:
            raise ValueError('Invalid trash page')
        with db() as c:
            scope.authenticate(c)
            scope.admin(c)
            rows = c.execute(r"""
              SELECT n.id, n.title, n.rev, n.icon, n.restricted, n.parent_id, n.deleted_at,
                     COALESCE(NULLIF(u.display_name, ''), u.username) AS deleted_by_name,
                     p.title AS parent_title, COALESCE(p.deleted, false) AS parent_deleted,
                     EXISTS(SELECT 1 FROM collaboration_documents d WHERE d.note_id=n.id) AS collaborative
                FROM notes n
                LEFT JOIN app_users u ON u.id=n.deleted_by
                LEFT JOIN notes p ON p.id=n.parent_id AND p.workspace_id=n.workspace_id
               WHERE n.workspace_id=%s AND n.deleted AND n.title ILIKE %s ESCAPE '\'
               ORDER BY n.deleted_at DESC NULLS LAST, n.updated DESC, n.id
               LIMIT %s OFFSET %s""",
                (scope.principal.workspace_id, pattern, limit + 1, offset)).fetchall()
        return {'items': rows[:limit], 'has_more': len(rows) > limit}

    @app.post('/api/trash/{nid}/restore')
    def restore(nid: str, body: dict, row=Depends(write_guard)):
        nid = identifier(nid)
        scope = row['scope']
        wid = scope.principal.workspace_id
        expected = body.get('expected_rev')
        if type(expected) is not int:
            raise ValueError('expected_rev must be an integer')
        to_root = _flag(body, 'restore_to_root')
        with mutation(scope) as c:
            note = c.execute('SELECT title,rev,deleted,parent_id FROM notes WHERE id=%s AND workspace_id=%s FOR UPDATE',
                             (nid, wid)).fetchone()
            if not note:
                raise HTTPException(404, 'Note not found')
            if not note['deleted']:
                raise HTTPException(409, 'trash_not_deleted')
            if note['rev'] != expected:
                raise HTTPException(409, 'trash_stale')
            # Collaborative pages cannot be deleted through save(); never bypass the
            # collaboration write fence for a legacy row either.
            if c.execute('SELECT 1 FROM collaboration_documents WHERE note_id=%s', (nid,)).fetchone():
                raise HTTPException(409, 'trash_collaboration')
            detach = False
            if note['parent_id']:
                parent = c.execute('SELECT deleted FROM notes WHERE id=%s AND workspace_id=%s',
                                   (note['parent_id'], wid)).fetchone()
                if not parent or parent['deleted']:
                    if not to_root:
                        raise HTTPException(409, 'trash_parent_deleted')
                    detach = True
            if c.execute(
                    'SELECT 1 FROM notes WHERE workspace_id=%s AND NOT deleted AND title=%s AND id<>%s LIMIT 1',
                    (wid, note['title'], nid)).fetchone():
                raise HTTPException(409, 'trash_title_conflict')
            version = c.execute('SELECT object_key FROM versions WHERE note_id=%s AND rev=%s AND deleted',
                                (nid, expected)).fetchone()
            if not version:
                raise HTTPException(409, 'trash_missing_version')
            rev = note['rev'] + 1
            # Direct shares bypass inherited restrictions. Restore privately even
            # when a public workspace link exists or the parent has changed.
            c.execute('DELETE FROM note_shares WHERE note_id=%s', (nid,))
            c.execute('DELETE FROM note_grants WHERE note_id=%s', (nid,))
            c.execute("""UPDATE notes SET deleted=false, deleted_at=NULL, deleted_by=NULL, rev=%s, updated=now(),
                           parent_id=CASE WHEN %s THEN NULL ELSE parent_id END,
                           restricted=true
                         WHERE id=%s""", (rev, detach, nid))
            # Same immutable Markdown object; restore writes no new content.
            from .store import record_version
            record_version(c, nid, rev, note['title'], version['object_key'], False, scope=scope)
            # Explicit page links ignore restrictions but require live ancestry.
            # Reconnecting a subtree must not revive dormant descendant links.
            c.execute("""WITH RECURSIVE subtree(id) AS (
                           SELECT %s::uuid UNION
                           SELECT n.id FROM notes n JOIN subtree s ON n.parent_id=s.id
                           WHERE n.workspace_id=%s AND NOT n.deleted
                         ) UPDATE share_links SET revoked=true
                         WHERE note_id IN (SELECT id FROM subtree) AND NOT revoked""", (nid, wid))
            c.execute("""INSERT INTO jobs(note_id,wanted) VALUES(%s,%s) ON CONFLICT(note_id)
                         DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL""", (nid, rev))
        return {'id': nid, 'rev': rev, 'parent_id': None if detach else note['parent_id'],
                'restricted': True, 'moved_to_root': detach}
