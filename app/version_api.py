"""Active-workspace owner-only immutable version history and restore."""
import re
import uuid

from botocore.config import Config
from botocore.exceptions import BotoCoreError, ClientError
from fastapi import Depends, HTTPException

from . import store as note_store
from .domain.titles import title_ok
from .infra.storage import db, s3
from .workspace_api import identifier
from .workspace_migration import POLICY_LOCK

MAX_BIGINT = 9223372036854775807
MAX_BYTES = 262144
_KEY_RE = re.compile(r'^notes/([0-9A-Fa-f-]{32,36})/([1-9][0-9]*)-([0-9A-Fa-f-]{32,36})\.md$')
_S3_CONFIG = Config(connect_timeout=2, read_timeout=5, retries={'total_max_attempts': 1})


def _pos_int(value, name='rev'):
    if type(value) is not int or value < 1 or value > MAX_BIGINT:
        raise HTTPException(400, f'Invalid {name}')
    return value


def _limit(value):
    if value is None:
        return 50
    if type(value) is not int or value < 1 or value > 100:
        raise HTTPException(400, 'Invalid limit')
    return value


def _parse_id(value):
    try:
        return identifier(value)
    except (ValueError, TypeError):
        raise HTTPException(400, 'Invalid note id') from None


def _iso(value):
    return value.isoformat() if value is not None else None


def _valid_object_key(key, note_id, source_rev=None):
    if not isinstance(key, str) or '/' in key.removeprefix('notes/').split('/', 1)[0]:
        return False
    if '..' in key or '\\' in key or '\x00' in key:
        return False
    match = _KEY_RE.fullmatch(key)
    if not match:
        return False
    key_note, key_rev_str, obj_id = match.groups()
    try:
        key_rev = int(key_rev_str)
        if key_rev < 1 or key_rev > MAX_BIGINT:
            return False
        if source_rev is not None and key_rev > int(source_rev):
            return False
        u_note = uuid.UUID(key_note)
        u_obj = uuid.UUID(obj_id)
        if key_note.lower() not in (str(u_note), u_note.hex):
            return False
        if obj_id.lower() not in (str(u_obj), u_obj.hex):
            return False
        return u_note == uuid.UUID(note_id)
    except (ValueError, TypeError):
        return False


def _read_version_body(key, note_id, source_rev=None):
    if not _valid_object_key(key, note_id, source_rev=source_rev):
        raise HTTPException(502, 'version_object_invalid')
    try:
        client = s3(config=_S3_CONFIG)
        resp = client.get_object(Bucket='wiki', Key=key)
    except ClientError as exc:
        code = ((exc.response or {}).get('Error') or {}).get('Code', '')
        if code == 'NoSuchKey':
            raise HTTPException(410, 'version_object_missing') from None
        raise HTTPException(503, 'version_storage_unavailable') from None
    except BotoCoreError:
        raise HTTPException(503, 'version_storage_unavailable') from None
    except Exception:
        raise HTTPException(503, 'version_storage_unavailable') from None

    body_stream = resp.get('Body')
    if body_stream is None:
        raise HTTPException(502, 'version_object_invalid')
    try:
        declared = resp.get('ContentLength')
        if declared is not None:
            if type(declared) is not int or declared < 0 or declared > MAX_BYTES:
                raise HTTPException(502, 'version_object_invalid')
        raw = body_stream.read(MAX_BYTES + 1)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(503, 'version_storage_unavailable') from None
    finally:
        close = getattr(body_stream, 'close', None)
        if callable(close):
            try:
                close()
            except Exception:
                pass

    if not isinstance(raw, (bytes, bytearray)) or len(raw) > MAX_BYTES:
        raise HTTPException(502, 'version_object_invalid')
    if declared is not None and len(raw) != declared:
        raise HTTPException(502, 'version_object_invalid')
    try:
        text = bytes(raw).decode('utf-8')
    except UnicodeDecodeError:
        raise HTTPException(502, 'version_object_invalid') from None
    if '\x00' in text:
        raise HTTPException(409, 'version_invalid_content')
    return text


def _live_owner_note(c, scope, nid):
    scope.authenticate(c)
    scope.admin(c)
    wid = scope.principal.workspace_id
    note = c.execute(
        'SELECT id,rev,title FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted',
        (nid, wid),
    ).fetchone()
    if not note:
        raise HTTPException(404, 'version_not_found')
    collab = bool(
        c.execute('SELECT 1 FROM collaboration_documents WHERE note_id=%s', (nid,)).fetchone()
    )
    return note, collab


def _check_title_clean(title):
    if not isinstance(title, str) or '\x00' in title:
        raise HTTPException(409, 'version_invalid_content')
    try:
        if title_ok(title) != title:
            raise HTTPException(409, 'version_invalid_content')
    except ValueError:
        raise HTTPException(409, 'version_invalid_content') from None


def register_version_api(app, current, write_guard):
    @app.get('/api/notes/{nid}/versions')
    def list_versions(nid: str, limit: int = 50, before_rev: int | None = None, row=Depends(current)):
        nid = _parse_id(nid)
        page_limit = _limit(limit)
        if before_rev is not None:
            before_rev = _pos_int(before_rev, 'before_rev')
        scope = row['scope']
        with db() as c:
            note, collab = _live_owner_note(c, scope, nid)
            if before_rev is None:
                rows = c.execute(
                    """SELECT v.rev, v.title, v.deleted, m.created_at,
                              COALESCE(NULLIF(u.display_name,''), u.username) AS actor_name
                         FROM versions v
                         LEFT JOIN version_metadata m ON m.note_id=v.note_id AND m.rev=v.rev
                         LEFT JOIN app_users u ON u.id=m.actor_id
                        WHERE v.note_id=%s
                        ORDER BY v.rev DESC
                        LIMIT %s""",
                    (nid, page_limit + 1),
                ).fetchall()
            else:
                rows = c.execute(
                    """SELECT v.rev, v.title, v.deleted, m.created_at,
                              COALESCE(NULLIF(u.display_name,''), u.username) AS actor_name
                         FROM versions v
                         LEFT JOIN version_metadata m ON m.note_id=v.note_id AND m.rev=v.rev
                         LEFT JOIN app_users u ON u.id=m.actor_id
                        WHERE v.note_id=%s AND v.rev<%s
                        ORDER BY v.rev DESC
                        LIMIT %s""",
                    (nid, before_rev, page_limit + 1),
                ).fetchall()
        has_more = len(rows) > page_limit
        emitted = rows[:page_limit]
        items = [
            {
                'rev': int(r['rev']),
                'title': r['title'],
                'deleted': bool(r['deleted']),
                'created_at': _iso(r['created_at']),
                'actor_name': r['actor_name'],
            }
            for r in emitted
        ]
        return {
            'id': nid,
            'current_rev': int(note['rev']),
            'collaborative': collab,
            'items': items,
            'next_before_rev': items[-1]['rev'] if has_more and items else None,
        }

    @app.get('/api/notes/{nid}/versions/{rev}')
    def get_version(nid: str, rev: int, row=Depends(current)):
        nid = _parse_id(nid)
        source_rev = _pos_int(rev, 'rev')
        scope = row['scope']
        with db() as c:
            note, _collab = _live_owner_note(c, scope, nid)
            rec = c.execute(
                """SELECT v.rev, v.title, v.object_key, v.deleted, m.created_at,
                          COALESCE(NULLIF(u.display_name,''), u.username) AS actor_name
                     FROM versions v
                     LEFT JOIN version_metadata m ON m.note_id=v.note_id AND m.rev=v.rev
                     LEFT JOIN app_users u ON u.id=m.actor_id
                    WHERE v.note_id=%s AND v.rev=%s""",
                (nid, source_rev),
            ).fetchone()
        if not rec:
            raise HTTPException(404, 'version_not_found')
        if rec['deleted']:
            raise HTTPException(409, 'version_tombstone')
        body = _read_version_body(rec['object_key'], nid, source_rev=source_rev)
        return {
            'id': nid,
            'current_rev': int(note['rev']),
            'rev': int(rec['rev']),
            'title': rec['title'],
            'deleted': False,
            'created_at': _iso(rec['created_at']),
            'actor_name': rec['actor_name'],
            'body': body,
        }

    @app.post('/api/notes/{nid}/versions/{rev}/restore')
    def restore_version(nid: str, rev: int, body: dict, row=Depends(write_guard)):
        nid = _parse_id(nid)
        source_rev = _pos_int(rev, 'rev')
        if not isinstance(body, dict) or set(body.keys()) != {'expected_rev', 'confirm_current_access'}:
            raise HTTPException(400, 'Invalid restore request')
        expected_rev = _pos_int(body['expected_rev'], 'expected_rev')
        if body['confirm_current_access'] is not True:
            raise HTTPException(400, 'Confirmation required')
        scope = row['scope']
        wid = scope.principal.workspace_id

        # Preflight without holding POLICY_LOCK during object-store I/O.
        with db() as c:
            note, collab = _live_owner_note(c, scope, nid)
            if int(note['rev']) != expected_rev:
                raise HTTPException(409, 'version_stale')
            if collab:
                raise HTTPException(409, 'version_collaboration')
            if source_rev == expected_rev:
                raise HTTPException(409, 'version_current')
            src = c.execute(
                'SELECT rev, title, object_key, deleted FROM versions WHERE note_id=%s AND rev=%s',
                (nid, source_rev),
            ).fetchone()
        if not src:
            raise HTTPException(404, 'version_not_found')
        if src['deleted']:
            raise HTTPException(409, 'version_tombstone')
        if source_rev == expected_rev:
            raise HTTPException(409, 'version_current')
        _check_title_clean(src['title'])
        source_tuple = (nid, wid, int(src['rev']), src['title'], src['object_key'], bool(src['deleted']))
        exact_body = _read_version_body(src['object_key'], nid, source_rev=source_rev)
        if '\x00' in exact_body or len(exact_body.encode()) > MAX_BYTES:
            raise HTTPException(409, 'version_invalid_content')

        # Upload restored content outside POLICY_LOCK (SQL-only lock lifetime per #67).
        uploaded_ledger = []
        commit_attempted = False
        try:
            try:
                _uploaded_client, uploaded_key = note_store.upload_note_object(
                    nid,
                    expected_rev + 1,
                    exact_body,
                    client=note_store.s3(config=_S3_CONFIG),
                    ledger=uploaded_ledger,
                )
            except (BotoCoreError, ClientError, OSError):
                raise HTTPException(503, 'version_storage_unavailable') from None
            except ValueError:
                raise HTTPException(409, 'version_invalid_content') from None

            with db() as c:
                c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                scope.authenticate(c)
                scope.admin(c)
                locked = c.execute(
                    'SELECT id, rev, title FROM notes WHERE id=%s AND workspace_id=%s AND NOT deleted FOR UPDATE',
                    (nid, wid),
                ).fetchone()
                if not locked:
                    raise HTTPException(404, 'version_not_found')
                if int(locked['rev']) != expected_rev:
                    raise HTTPException(409, 'version_stale')
                if c.execute('SELECT 1 FROM collaboration_documents WHERE note_id=%s', (nid,)).fetchone():
                    raise HTTPException(409, 'version_collaboration')
                if source_rev == expected_rev:
                    raise HTTPException(409, 'version_current')
                current_src = c.execute(
                    'SELECT rev, title, object_key, deleted FROM versions WHERE note_id=%s AND rev=%s',
                    (nid, source_rev),
                ).fetchone()
                if not current_src:
                    raise HTTPException(404, 'version_not_found')
                if current_src['deleted']:
                    raise HTTPException(409, 'version_tombstone')
                check_tuple = (
                    nid,
                    wid,
                    int(current_src['rev']),
                    current_src['title'],
                    current_src['object_key'],
                    bool(current_src['deleted']),
                )
                if check_tuple != source_tuple:
                    raise HTTPException(409, 'version_source_changed')
                if current_src['title'] != locked['title']:
                    if c.execute(
                        'SELECT 1 FROM notes WHERE workspace_id=%s AND NOT deleted AND title=%s AND id<>%s LIMIT 1',
                        (wid, current_src['title'], nid),
                    ).fetchone():
                        raise HTTPException(409, 'version_title_conflict')
                try:
                    note_store.commit_uploaded_note(
                        current_src['title'],
                        exact_body,
                        uploaded_key,
                        connection=c,
                        note_id=nid,
                        expected=expected_rev,
                        scope=scope,
                        acquire_lock=False,
                        verify_scope=False,
                        stamp_scope=True,
                        has_external_connection=False,
                    )
                except RuntimeError as exc:
                    msg = str(exc)
                    if 'collaboration_required' in msg:
                        raise HTTPException(409, 'version_collaboration') from None
                    raise HTTPException(409, 'version_stale') from None
                except LookupError:
                    raise HTTPException(404, 'version_not_found') from None
                except ValueError:
                    raise HTTPException(409, 'version_invalid_content') from None
                # Single stamp already executed inside commit_uploaded_note; COMMIT is next.
                commit_attempted = True
        except BaseException:
            if commit_attempted:
                note_store.log_ambiguous_commit('policy_lock_restore')
            else:
                note_store.cleanup_note_objects(uploaded_ledger)
            raise
        return {'id': nid, 'rev': expected_rev + 1, 'restored_from': source_rev}
