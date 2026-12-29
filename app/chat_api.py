"""Session CRUD API and revocation-aware history filtering for Redis-backed agent chats."""
import asyncio
import threading
import time
from datetime import datetime, timezone

from fastapi import Depends, HTTPException
from fastapi.responses import Response
from psycopg import OperationalError
from psycopg.errors import LockNotAvailable, QueryCanceled

from . import chat_outbox, chat_store
from .infra.storage import db
from .workspace_api import mutation

RETENTION_DAYS = 30
_CLEANUP_CURSOR_LOCK = threading.Lock()
_CLEANUP_CURSORS: dict[tuple[str, str, str], tuple] = {}
_CLEANUP_SCAN_ORDER: dict[tuple[str, str], bool] = {}
_CLEANUP_CURSOR_LIMIT = 1024


def _local_ids(scope, c) -> set[str]:
    scope.member(c)
    ids = scope.ids(c)
    if not ids:
        return set()
    rows = c.execute(
        'SELECT id FROM notes WHERE workspace_id=%s AND NOT deleted AND id=ANY(%s::uuid[])',
        (scope.principal.workspace_id, ids),
    ).fetchall()
    return {str(r['id']) for r in rows}


def _safe_title(meta: dict, title_sources: list[str], allowed_ids: set[str], lang: str = 'ko') -> dict:
    if title_sources and not set(title_sources).issubset(allowed_ids):
        return {**meta, 'title': '이전 대화' if lang == 'ko' else 'Previous chat'}
    return meta


def _group_pairs(messages: list[dict]) -> list[tuple[dict, dict]]:
    pairs = []
    i = 0
    while i + 1 < len(messages):
        u, a = messages[i], messages[i + 1]
        if u.get('role') == 'user' and a.get('role') == 'assistant' and u.get('turn_id') == a.get('turn_id'):
            pairs.append((u, a))
            i += 2
        else:
            i += 1
    return pairs


def filter_messages_for_display(messages: list[dict], allowed_ids: set[str], lang: str = 'ko') -> list[dict]:
    """Strip internal provenance fields and redact any pair referencing revoked notes."""
    out = []
    unavail_text = (
        '권한이 변경된 문서를 포함한 대화는 표시할 수 없습니다.'
        if lang == 'ko'
        else 'This turn referenced notes you can no longer access.'
    )
    for u, a in _group_pairs(messages):
        u_src = set(u.get('source_ids') or [])
        a_src = set(a.get('source_ids') or [])
        all_src = u_src | a_src
        if all_src and not all_src.issubset(allowed_ids):
            out.append({
                'id': u['id'],
                'turn_id': u.get('turn_id', ''),
                'role': 'user',
                'content': '',
                'scope': u.get('scope', 'workspace'),
                'created_at': u.get('created_at', ''),
                'unavailable': True,
            })
            out.append({
                'id': a['id'],
                'turn_id': a.get('turn_id', ''),
                'role': 'assistant',
                'content': unavail_text,
                'scope': a.get('scope', 'workspace'),
                'created_at': a.get('created_at', ''),
                'unavailable': True,
            })
            continue
        out.append({
            'id': u['id'],
            'turn_id': u.get('turn_id', ''),
            'role': 'user',
            'content': u.get('content', ''),
            'scope': u.get('scope', 'workspace'),
            'created_at': u.get('created_at', ''),
            'truncated': bool(u.get('truncated')),
        })
        resp = a.get('response') if isinstance(a.get('response'), dict) else None
        if resp is not None:
            resp = dict(resp)
            if 'steps' in resp:
                raw_steps = resp.get('steps')
                resp['steps'] = chat_outbox.sanitize_steps(raw_steps if isinstance(raw_steps, list) else [])
        out.append({
            'id': a['id'],
            'turn_id': a.get('turn_id', ''),
            'role': 'assistant',
            'content': a.get('content', ''),
            'scope': a.get('scope', 'workspace'),
            'created_at': a.get('created_at', ''),
            'truncated': bool(a.get('truncated')),
            'response': resp,
        })
    return out


def filter_history_for_replay(
    messages: list[dict],
    *,
    scope_mode: str,
    active_note_id: str | None,
    config_id: str | None,
    allowed_ids: set[str],
    graph_allowed_ids: set[str] | None = None,
    max_pairs: int = 4,
    max_chars: int = 1600,
) -> tuple[list[tuple[str, str]], set[str]]:
    """Select newest complete authorized pairs matching scope, anchor, and provider config."""
    eligible = []
    for u, a in _group_pairs(messages):
        if u.get('replayable') is False or a.get('replayable') is False:
            continue
        if u.get('scope') != scope_mode or a.get('scope') != scope_mode:
            continue
        if config_id is not None:
            if u.get('config_id') != config_id or a.get('config_id') != config_id:
                continue
        pair_src = set(u.get('source_ids') or []) | set(a.get('source_ids') or [])
        if scope_mode == 'chat':
            if pair_src:
                continue
        else:
            if not pair_src.issubset(allowed_ids):
                continue
        if scope_mode in ('note', 'graph'):
            if not active_note_id or u.get('anchor_note_id') != active_note_id or a.get('anchor_note_id') != active_note_id:
                continue
        if scope_mode == 'graph' and graph_allowed_ids is not None:
            if not pair_src.issubset(graph_allowed_ids):
                continue
        u_content = str(u.get('content') or '')[:max_chars]
        a_content = str(a.get('content') or '')[:max_chars]
        if not u_content or not a_content:
            continue
        eligible.append((u_content, a_content, pair_src))

    chosen = eligible[-max_pairs:]
    turns = []
    replayed_sources: set[str] = set()
    for u_c, a_c, p_src in chosen:
        turns.append(('user', u_c))
        turns.append(('assistant', a_c))
        replayed_sources.update(p_src)
    return turns, replayed_sources


def _cleanup_best_effort(uid: str, wid: str, deadline: float) -> None:
    """Best-effort principal-scoped retention cleanup bounded by the work deadline."""
    def set_limits(c) -> bool:
        remaining_ms = int((deadline - time.monotonic()) * 1000)
        if remaining_ms <= 0:
            return False
        c.execute(f"SET LOCAL lock_timeout = '{min(2000, remaining_ms)}ms'")
        c.execute(f"SET LOCAL statement_timeout = '{min(3000, remaining_ms)}ms'")
        return True

    def stop() -> bool:
        return time.monotonic() >= deadline

    try:
        if stop():
            return
        with db() as c:
            if not set_limits(c):
                return
            chat_outbox.prune(c, limit=64, uid=uid, wid=wid)
            if not stop():
                if not set_limits(c):
                    return
                c.execute(
                    """WITH expired AS (
                         SELECT ctid FROM agent_action_proposals
                         WHERE user_id=%s AND workspace_id=%s AND status='pending'
                           AND expires_at<=clock_timestamp()
                         ORDER BY expires_at, proposal_id
                         LIMIT 64 FOR UPDATE SKIP LOCKED
                       )
                       UPDATE agent_action_proposals p
                       SET status='expired', decided_at=clock_timestamp(), payload=NULL
                       FROM expired e
                       WHERE p.ctid=e.ctid AND p.status='pending'""",
                    (uid, wid),
                )
            c.execute(
                """DELETE FROM chat_session_deletions d
                   WHERE d.user_id=%s AND d.workspace_id=%s
                     AND d.redis_cleaned_at IS NOT NULL
                     AND d.deleted_at < clock_timestamp()-interval '30 days'
                     AND NOT EXISTS (
                       SELECT 1 FROM chat_turn_commits t
                       WHERE t.user_id=d.user_id AND t.workspace_id=d.workspace_id
                         AND t.session_id=d.session_id
                     )""",
                (uid, wid),
            )
        if stop():
            return
        scan_deadline = deadline - 1.5
        scan_turn_key = (uid, wid)
        with _CLEANUP_CURSOR_LOCK:
            pending_first = _CLEANUP_SCAN_ORDER.get(scan_turn_key, True)
            if scan_turn_key not in _CLEANUP_SCAN_ORDER and len(_CLEANUP_SCAN_ORDER) >= _CLEANUP_CURSOR_LIMIT:
                _CLEANUP_SCAN_ORDER.pop(next(iter(_CLEANUP_SCAN_ORDER)))
            _CLEANUP_SCAN_ORDER[scan_turn_key] = not pending_first
            while len(_CLEANUP_SCAN_ORDER) > _CLEANUP_CURSOR_LIMIT:
                _CLEANUP_SCAN_ORDER.pop(next(iter(_CLEANUP_SCAN_ORDER)))
        pending_sql = """SELECT t.user_id, t.workspace_id, t.session_id,
                                min(t.created_at) AS first_created
                         FROM chat_turn_commits t
                         WHERE t.user_id=%s AND t.workspace_id=%s
                           AND t.status='pending_projection'
                           AND t.created_at < clock_timestamp()-interval '30 days'
                           AND NOT EXISTS (
                             SELECT 1 FROM chat_turn_commits p
                             WHERE p.user_id=t.user_id AND p.workspace_id=t.workspace_id
                               AND p.session_id=t.session_id
                               AND p.status='pending_projection'
                               AND p.created_at >= clock_timestamp()-interval '30 days'
                           )
                         GROUP BY t.user_id, t.workspace_id, t.session_id
                         HAVING (min(t.created_at), t.session_id) > (%s::timestamptz, %s::uuid)
                         ORDER BY min(t.created_at), t.session_id
                         LIMIT 16"""
        settled_sql = """SELECT t.user_id, t.workspace_id, t.session_id,
                                min(t.created_at) AS first_created
                         FROM chat_turn_commits t
                         WHERE t.user_id=%s AND t.workspace_id=%s
                           AND t.status IN ('projected','legacy')
                           AND t.settled_at >= clock_timestamp()-interval '30 days'
                           AND NOT EXISTS (
                             SELECT 1 FROM chat_turn_commits p
                             WHERE p.user_id=t.user_id AND p.workspace_id=t.workspace_id
                               AND p.session_id=t.session_id
                               AND p.status='pending_projection'
                               AND p.created_at >= clock_timestamp()-interval '30 days'
                           )
                         GROUP BY t.user_id, t.workspace_id, t.session_id
                         HAVING (min(t.created_at), t.session_id) > (%s::timestamptz, %s::uuid)
                         ORDER BY min(t.created_at), t.session_id
                         LIMIT 16"""
        scan_phases = (
            (('pending', pending_sql), ('settled', settled_sql))
            if pending_first
            else (('settled', settled_sql), ('pending', pending_sql))
        )
        for phase, scan_sql in scan_phases:
            if stop():
                return
            cursor_key = (uid, wid, phase)
            with _CLEANUP_CURSOR_LOCK:
                cursor_created, cursor_sid = _CLEANUP_CURSORS.get(
                    cursor_key, ('epoch', '00000000-0000-0000-0000-000000000000')
                )
            while time.monotonic() < scan_deadline:
                with db() as c:
                    if not set_limits(c):
                        return
                    rows = c.execute(
                        scan_sql, (uid, wid, cursor_created, cursor_sid)
                    ).fetchall()
                if not rows:
                    with _CLEANUP_CURSOR_LOCK:
                        _CLEANUP_CURSORS.pop(cursor_key, None)
                        while len(_CLEANUP_CURSORS) > _CLEANUP_CURSOR_LIMIT:
                            _CLEANUP_CURSORS.pop(next(iter(_CLEANUP_CURSORS)))
                    break
                if time.monotonic() >= scan_deadline:
                    break
                try:
                    existing = chat_store.existing_session_ids(
                        uid, wid, [str(row['session_id']) for row in rows]
                    )
                except chat_store.ChatStoreError:
                    break
                processed = 0
                for row in rows:
                    if time.monotonic() >= scan_deadline:
                        break
                    next_created = row['first_created']
                    next_sid = str(row['session_id'])
                    row_uid, row_wid = str(row['user_id']), str(row['workspace_id'])
                    if next_sid not in existing:
                        try:
                            with db() as c:
                                if not set_limits(c):
                                    return
                                chat_outbox.insertion_lock(c, next_sid)
                                fresh = c.execute(
                                    """SELECT 1 FROM chat_turn_commits
                                       WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                                         AND status='pending_projection'
                                         AND created_at >= clock_timestamp()-interval '30 days'
                                       LIMIT 1""",
                                    (row_uid, row_wid, next_sid),
                                ).fetchone()
                                if not fresh:
                                    chat_outbox.mark_deleted(c, row_uid, row_wid, next_sid)
                        except Exception:
                            pass
                    cursor_created, cursor_sid = next_created, next_sid
                    processed += 1
                wrap = processed == len(rows) and len(rows) < 16
                if wrap:
                    cursor_created, cursor_sid = 'epoch', '00000000-0000-0000-0000-000000000000'
                with _CLEANUP_CURSOR_LOCK:
                    if wrap:
                        _CLEANUP_CURSORS.pop(cursor_key, None)
                    else:
                        _CLEANUP_CURSORS[cursor_key] = (cursor_created, cursor_sid)
                    while len(_CLEANUP_CURSORS) > _CLEANUP_CURSOR_LIMIT:
                        _CLEANUP_CURSORS.pop(next(iter(_CLEANUP_CURSORS)))
                if processed < len(rows) or len(rows) < 16:
                    break
        if stop():
            return
        with db() as c:
            if not set_limits(c):
                return
            markers = c.execute(
                """SELECT user_id, workspace_id, session_id
                   FROM chat_session_deletions
                   WHERE user_id=%s AND workspace_id=%s
                     AND redis_cleaned_at IS NULL
                   ORDER BY COALESCE(last_attempt_at, 'epoch'::timestamptz), deleted_at
                   LIMIT 16""",
                (uid, wid),
            ).fetchall()
        for row in markers:
            if stop() or time.monotonic() + 0.25 >= deadline:
                return
            row_uid, row_wid, sid = str(row['user_id']), str(row['workspace_id']), str(row['session_id'])
            try:
                with db() as c:
                    if not set_limits(c):
                        return
                    c.execute(
                        """UPDATE chat_session_deletions
                           SET last_attempt_at=clock_timestamp()
                           WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                             AND redis_cleaned_at IS NULL""",
                        (row_uid, row_wid, sid),
                    )
            except Exception:
                continue
            if stop():
                return
            try:
                chat_store.delete_session(row_uid, row_wid, sid)
            except chat_store.ChatStoreError:
                continue
            if stop():
                return
            try:
                with db() as c:
                    if not set_limits(c):
                        return
                    c.execute(
                        """UPDATE chat_session_deletions
                           SET redis_cleaned_at=clock_timestamp()
                           WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                             AND redis_cleaned_at IS NULL""",
                        (row_uid, row_wid, sid),
                    )
            except Exception:
                continue
    except Exception:
        return


def register_chat_api(app, current, write_guard):
    @app.get('/api/agent/sessions')
    def list_sessions_route(lang: str = 'ko', row=Depends(current)):
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        clean_lang = 'en' if lang == 'en' else 'ko'
        with db() as c:
            allowed_ids = _local_ids(scope, c)
            markers = chat_outbox.deleted_session_ids(c, uid, wid)
        try:
            items = chat_store.list_sessions_with_sources(uid, wid)
        except (chat_store.ChatStoreError, chat_store.ChatConflict, chat_store.ChatNotFound) as exc:
            raise chat_store.http_for_store_error(exc) from None
        return {
            'sessions': [
                _safe_title(meta, title_sources, allowed_ids, clean_lang)
                for meta, title_sources in items
                if meta['id'] not in markers
            ]
        }

    @app.post('/api/agent/sessions', status_code=201)
    def create_session_route(body: dict, row=Depends(write_guard)):
        if not isinstance(body, dict) or not set(body.keys()).issubset({'title', 'scope', 'lang'}):
            raise ValueError('Invalid session payload')
        title = body.get('title')
        if title is not None and not isinstance(title, str):
            raise ValueError('title must be a string')
        sess_scope = body.get('scope', 'workspace')
        lang = 'en' if body.get('lang') == 'en' else 'ko'
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        with db() as c:
            scope.member(c)
        try:
            created = chat_store.create_session(uid, wid, title=title, scope=sess_scope, lang=lang)
        except (chat_store.ChatStoreError, chat_store.ChatConflict, chat_store.ChatNotFound) as exc:
            raise chat_store.http_for_store_error(exc) from None
        try:
            _cleanup_best_effort(uid, wid, time.monotonic() + 2.0)
        except Exception:
            pass
        return created

    @app.get('/api/agent/sessions/{sid}')
    def get_session_route(sid: str, lang: str = 'ko', row=Depends(current)):
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        clean_lang = 'en' if lang == 'en' else 'ko'
        try:
            sid = chat_store._canon_uuid(sid)
        except ValueError:
            raise HTTPException(404, 'Session not found') from None
        with db() as c:
            allowed_ids = _local_ids(scope, c)
            deleted = chat_outbox.has_deletion_marker(c, uid, wid, sid)
        if deleted:
            raise HTTPException(404, 'Session not found')
        try:
            meta, msgs, title_sources = chat_store.get_session(uid, wid, sid)
        except ValueError:
            raise HTTPException(404, 'Session not found') from None
        except (chat_store.ChatStoreError, chat_store.ChatConflict, chat_store.ChatNotFound) as exc:
            raise chat_store.http_for_store_error(exc) from None
        safe_meta = _safe_title(meta, title_sources, allowed_ids, clean_lang)
        safe_msgs = filter_messages_for_display(msgs, allowed_ids, clean_lang)
        pending_turn = None
        with db() as c:
            pending_row = c.execute(
                """SELECT turn_id, expected_rev, status FROM chat_turn_commits
                   WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                     AND (status='pending_projection'
                          OR (status='legacy' AND expected_rev=%s))
                   ORDER BY CASE WHEN status='pending_projection' THEN 0 ELSE 1 END,
                            created_at, turn_id
                   LIMIT 1""",
                (uid, wid, sid, meta['rev']),
            ).fetchone()
            if pending_row is not None:
                pending_turn = {
                    'turn_id': str(pending_row['turn_id']),
                    'expected_session_rev': int(pending_row['expected_rev']),
                    'status': pending_row['status'],
                }
            assistant_turn_ids = []
            for message in safe_msgs:
                if message.get('role') != 'assistant' or message.get('unavailable'):
                    continue
                raw_tid = message.get('turn_id')
                if not isinstance(raw_tid, str) or not raw_tid:
                    continue
                try:
                    assistant_turn_ids.append(chat_store._canon_uuid(raw_tid))
                except ValueError:
                    continue
            assistant_turn_ids = sorted(set(assistant_turn_ids))
            proposal_rows = []
            if assistant_turn_ids:
                proposal_rows = c.execute(
                    """SELECT p.proposal_id, p.turn_id, p.status, p.expires_at
                       FROM agent_action_proposals p
                       JOIN chat_turn_commits t
                         ON t.user_id=p.user_id AND t.workspace_id=p.workspace_id
                        AND t.session_id=p.session_id AND t.turn_id=p.turn_id
                       WHERE p.user_id=%s AND p.workspace_id=%s AND p.session_id=%s
                         AND p.turn_id=ANY(%s::uuid[])
                         AND t.status='projected'
                         AND NOT EXISTS (
                           SELECT 1 FROM chat_session_deletions d
                           WHERE d.user_id=p.user_id AND d.workspace_id=p.workspace_id
                             AND d.session_id=p.session_id
                         )""",
                    (uid, wid, sid, assistant_turn_ids),
                ).fetchall()
        proposals_by_turn = {}
        now_utc = datetime.now(timezone.utc)
        for prow in proposal_rows:
            pstatus = prow['status']
            expires = prow['expires_at']
            if expires.tzinfo is None:
                expires = expires.replace(tzinfo=timezone.utc)
            else:
                expires = expires.astimezone(timezone.utc)
            if pstatus == 'pending' and expires <= now_utc:
                pstatus = 'expired'
            proposals_by_turn[str(prow['turn_id'])] = {
                'proposal_id': str(prow['proposal_id']),
                'turn_id': str(prow['turn_id']),
                'status': pstatus,
                'expires_at': expires.strftime('%Y-%m-%dT%H:%M:%S.%fZ'),
            }
        for message in safe_msgs:
            if message.get('role') != 'assistant' or message.get('unavailable'):
                continue
            ref = proposals_by_turn.get(str(message.get('turn_id') or ''))
            if ref is not None:
                message['proposal'] = dict(ref)
        return {'session': safe_meta, 'messages': safe_msgs, 'pending_turn': pending_turn}

    @app.patch('/api/agent/sessions/{sid}')
    def patch_session_route(sid: str, body: dict, lang: str = 'ko', row=Depends(write_guard)):
        if not isinstance(body, dict) or not set(body.keys()).issubset({'expected_rev', 'title', 'scope'}):
            raise ValueError('Invalid session update payload')
        if 'expected_rev' not in body:
            raise ValueError('expected_rev is required')
        title = body['title'] if 'title' in body else None
        sess_scope = body['scope'] if 'scope' in body else None
        if 'title' in body and not isinstance(title, str):
            raise ValueError('title must be a string')
        if 'scope' in body and not isinstance(sess_scope, str):
            raise ValueError('scope must be a string')
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        clean_lang = 'en' if lang == 'en' else 'ko'
        try:
            sid = chat_store._canon_uuid(sid)
        except ValueError:
            raise HTTPException(404, 'Session not found') from None
        with db() as c:
            allowed_ids = _local_ids(scope, c)
        lease_token = None
        try:
            lease_token = chat_store.acquire_lease(uid, wid, sid)
            with db() as c:
                c.execute("SET LOCAL lock_timeout = '3000ms'")
                c.execute("SET LOCAL statement_timeout = '4000ms'")
                if chat_outbox.has_deletion_marker(c, uid, wid, sid):
                    raise HTTPException(404, 'Session not found')
                pending = chat_outbox.pending_rows(c, uid, wid, sid)
            try:
                chat_store.get_session_meta(uid, wid, sid)
            except chat_store.ChatNotFound:
                raise HTTPException(404, 'Session not found') from None
            if pending:
                t0 = time.monotonic()
                hard = t0 + 11.0
                if scope.state is not None:
                    scope.state['policy_lock_deadline'] = hard
                from . import agent_api as agent_mod
                agent_mod.reconcile_pending(scope, sid, lease_token, hard - 3.0)
                with db() as c:
                    c.execute("SET LOCAL lock_timeout = '3000ms'")
                    c.execute("SET LOCAL statement_timeout = '4000ms'")
                    if chat_outbox.has_deletion_marker(c, uid, wid, sid):
                        raise HTTPException(404, 'Session not found')
                    if chat_outbox.pending_rows(c, uid, wid, sid):
                        raise chat_store.ChatConflict('session_stale')
            meta, title_sources = chat_store.patch_session_with_sources(
                uid,
                wid,
                sid,
                expected_rev=body['expected_rev'],
                title=title,
                scope=sess_scope,
                lease_token=lease_token,
            )
            return _safe_title(meta, title_sources, allowed_ids, clean_lang)
        except (HTTPException, ValueError):
            raise
        except chat_store.ChatNotFound:
            raise HTTPException(404, 'Session not found') from None
        except (TimeoutError, LockNotAvailable, QueryCanceled, OperationalError):
            if scope.state is not None:
                scope.state['policy_lock_deadline'] = 0.0
            raise HTTPException(503, 'chat_unavailable', headers={'Retry-After': '5'}) from None
        except (chat_outbox.OutboxUnavailable, chat_outbox.OutboxCorrupt, chat_outbox.OutboxDataError):
            raise HTTPException(503, 'chat_unavailable', headers={'Retry-After': '5'}) from None
        except (chat_store.ChatStoreError, chat_store.ChatConflict) as exc:
            raise chat_store.http_for_store_error(exc) from None
        finally:
            if lease_token:
                chat_store.release_lease(uid, wid, sid, lease_token)

    @app.delete('/api/agent/sessions/{sid}', status_code=204)
    def delete_session_route(sid: str, row=Depends(write_guard)):
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        try:
            sid = chat_store._canon_uuid(sid)
        except ValueError:
            raise HTTPException(404, 'Session not found') from None
        with db() as c:
            scope.member(c)
        try:
            chat_store.get_session_meta(uid, wid, sid)
        except chat_store.ChatNotFound:
            with db() as c:
                row = c.execute(
                    """SELECT EXISTS(
                         SELECT 1 FROM chat_turn_commits
                         WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                       ) AS present""",
                    (uid, wid, sid),
                ).fetchone()
                has_rows = bool(row and row['present'])
            if has_rows:
                try:
                    with mutation(scope, False) as c:
                        scope.member(c)
                        c.execute("SET LOCAL lock_timeout = '3000ms'")
                        c.execute("SET LOCAL statement_timeout = '4000ms'")
                        chat_outbox.mark_deleted(c, uid, wid, sid)
                        c.execute('UPDATE access_version SET version=version+1 WHERE id=1')
                except HTTPException:
                    raise
                except (LockNotAvailable, QueryCanceled, OperationalError):
                    raise HTTPException(503, 'chat_unavailable', headers={'Retry-After': '5'}) from None
            try:
                chat_store.delete_session(uid, wid, sid)
            except (chat_store.ChatStoreError, chat_store.ChatConflict, chat_store.ChatNotFound) as exc:
                raise chat_store.http_for_store_error(exc) from None
            if has_rows:
                try:
                    with db() as c:
                        c.execute(
                            """UPDATE chat_session_deletions
                               SET redis_cleaned_at=clock_timestamp()
                               WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                                 AND redis_cleaned_at IS NULL""",
                            (uid, wid, sid),
                        )
                except Exception:
                    pass
            raise HTTPException(404, 'Session not found') from None
        except (chat_store.ChatStoreError, chat_store.ChatConflict) as exc:
            raise chat_store.http_for_store_error(exc) from None
        stage_turn_ids: list[str] = []
        try:
            with mutation(scope, False) as c:
                scope.member(c)
                c.execute("SET LOCAL lock_timeout = '3000ms'")
                c.execute("SET LOCAL statement_timeout = '4000ms'")
                stage_turn_ids = [
                    str(row['turn_id']) for row in c.execute(
                        """SELECT turn_id FROM chat_turn_commits
                           WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                           ORDER BY expected_rev, created_at""",
                        (uid, wid, sid),
                    ).fetchall()
                ]
                chat_outbox.mark_deleted(c, uid, wid, sid)
                c.execute('UPDATE access_version SET version=version+1 WHERE id=1')
        except HTTPException:
            raise
        except (LockNotAvailable, QueryCanceled, OperationalError):
            raise HTTPException(503, 'chat_unavailable', headers={'Retry-After': '5'}) from None
        try:
            chat_store.delete_session(uid, wid, sid)
            if chat_store.session_exists(uid, wid, sid):
                raise chat_store.ChatStoreError('chat_unavailable')
            try:
                with db() as c:
                    c.execute(
                        """UPDATE chat_session_deletions
                           SET redis_cleaned_at=clock_timestamp()
                           WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                             AND redis_cleaned_at IS NULL""",
                        (uid, wid, sid),
                    )
            except Exception:
                pass
        except (chat_store.ChatStoreError, chat_store.ChatConflict, chat_store.ChatNotFound) as exc:
            raise chat_store.http_for_store_error(exc) from None
        finally:
            for tid in stage_turn_ids:
                chat_store.discard_staged_pair(uid, wid, sid, tid)
        return Response(status_code=204)

    @app.post('/api/agent/sessions/{sid}/recover')
    async def recover_session_route(sid: str, body: dict, row=Depends(write_guard)):
        if not isinstance(body, dict) or set(body.keys()) != {'turn_id', 'expected_session_rev'}:
            raise ValueError('Invalid agent request')
        try:
            sid = chat_store._canon_uuid(sid)
        except ValueError:
            raise HTTPException(404, 'Session not found') from None
        raw_turn = body.get('turn_id')
        if not isinstance(raw_turn, str) or not raw_turn.strip():
            raise ValueError('Invalid turn_id')
        try:
            turn_id = chat_store._canon_uuid(raw_turn)
        except ValueError:
            raise ValueError('Invalid turn_id') from None
        expected_rev = body.get('expected_session_rev')
        if type(expected_rev) is not int or expected_rev < 1 or expected_rev > chat_outbox.MAX_SESSION_REV:
            raise ValueError('expected_session_rev is required')
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        from . import agent_api as agent_mod
        try:
            response, work = await agent_mod.recover_session_request(scope, sid, turn_id, expected_rev)
        except (TimeoutError, LockNotAvailable, QueryCanceled, OperationalError):
            if scope.state is not None:
                scope.state['policy_lock_deadline'] = 0.0
            raise HTTPException(503, 'chat_unavailable', headers={'Retry-After': '5'}) from None
        except (chat_outbox.OutboxUnavailable, chat_outbox.OutboxCorrupt, chat_outbox.OutboxDataError):
            raise HTTPException(503, 'chat_unavailable', headers={'Retry-After': '5'}) from None
        except (chat_store.ChatStoreError, chat_store.ChatConflict, chat_store.ChatNotFound) as exc:
            raise chat_store.http_for_store_error(exc) from None
        try:
            await asyncio.to_thread(_cleanup_best_effort, uid, wid, work)
        except Exception:
            pass
        return {'session': response['session']}

    @app.post('/api/agent/sessions/{sid}/pending/discard')
    def discard_pending_route(sid: str, body: dict, lang: str = 'ko', row=Depends(write_guard)):
        if not isinstance(body, dict) or set(body.keys()) != {'turn_id', 'expected_session_rev'}:
            raise ValueError('Invalid agent request')
        try:
            sid = chat_store._canon_uuid(sid)
        except ValueError:
            raise HTTPException(404, 'Session not found') from None
        raw_turn = body.get('turn_id')
        if not isinstance(raw_turn, str) or not raw_turn.strip():
            raise ValueError('Invalid turn_id')
        try:
            turn_id = chat_store._canon_uuid(raw_turn)
        except ValueError:
            raise ValueError('Invalid turn_id') from None
        if raw_turn != turn_id:
            raise ValueError('Invalid turn_id')
        expected_rev = body.get('expected_session_rev')
        if type(expected_rev) is not int or expected_rev < 1 or expected_rev > chat_outbox.MAX_SESSION_REV:
            raise ValueError('expected_session_rev is required')
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        clean_lang = 'en' if lang == 'en' else 'ko'
        with db() as c:
            allowed_ids = _local_ids(scope, c)
        lease_token = None
        try:
            lease_token = chat_store.acquire_lease(uid, wid, sid)
            meta, title_sources, last_turn_id = chat_store.get_session_state(uid, wid, sid)
            outcome = None
            with db() as c:
                c.execute("SET LOCAL lock_timeout = '3000ms'")
                c.execute("SET LOCAL statement_timeout = '4000ms'")
                scope.member(c)
                c.execute(
                    "SELECT pg_advisory_xact_lock(hashtextextended('chat:' || %s::text, 0))",
                    (sid,),
                )
                if chat_outbox.has_deletion_marker(c, uid, wid, sid):
                    raise HTTPException(404, 'Session not found')
                commit = c.execute(
                    """SELECT turn_id, expected_rev, status FROM chat_turn_commits
                       WHERE user_id=%s AND workspace_id=%s AND session_id=%s AND turn_id=%s
                       FOR UPDATE""",
                    (uid, wid, sid, turn_id),
                ).fetchone()
                if not commit:
                    cur_rev = int(meta['rev'])
                    blocking = c.execute(
                        """SELECT 1 FROM chat_turn_commits
                           WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                             AND (status='pending_projection'
                                  OR (expected_rev=%s AND status <> 'deleted'))
                           LIMIT 1""",
                        (uid, wid, sid, expected_rev),
                    ).fetchone()
                    if blocking or cur_rev != expected_rev:
                        raise chat_store.ChatConflict('session_stale')
                    outcome = 'no_commit'
                else:
                    if int(commit['expected_rev']) != expected_rev:
                        if commit['status'] in ('pending_projection', 'legacy'):
                            raise chat_store.ChatConflict('session_stale')
                        raise HTTPException(404, 'Session not found')
                    status = commit['status']
                    if status == 'projected':
                        outcome = 'projected'
                    elif status == 'deleted':
                        c.execute(
                            """UPDATE agent_action_proposals
                               SET status='cancelled', decided_at=clock_timestamp(), payload=NULL
                               WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                                 AND turn_id=%s AND status='pending'""",
                            (uid, wid, sid, turn_id),
                        )
                        outcome = 'discarded'
                    elif status in ('pending_projection', 'legacy'):
                        cur_rev = int(meta['rev'])
                        if last_turn_id == turn_id and cur_rev >= expected_rev + 1:
                            if status == 'pending_projection':
                                c.execute(
                                    """UPDATE chat_turn_commits
                                       SET status='projected', settled_at=clock_timestamp()
                                       WHERE user_id=%s AND workspace_id=%s AND session_id=%s AND turn_id=%s
                                         AND status='pending_projection'""",
                                    (uid, wid, sid, turn_id),
                                )
                            outcome = 'already_applied'
                        elif cur_rev == expected_rev:
                            updated = c.execute(
                                """UPDATE chat_turn_commits
                                   SET status='deleted', payload=NULL, settled_at=clock_timestamp()
                                   WHERE user_id=%s AND workspace_id=%s AND session_id=%s AND turn_id=%s
                                     AND status IN ('pending_projection','legacy')
                                   RETURNING turn_id""",
                                (uid, wid, sid, turn_id),
                            ).fetchone()
                            if not updated:
                                raise chat_store.ChatConflict('session_stale')
                            c.execute(
                                """UPDATE agent_action_proposals
                                   SET status='cancelled', decided_at=clock_timestamp(), payload=NULL
                                   WHERE user_id=%s AND workspace_id=%s AND session_id=%s
                                     AND turn_id=%s AND status='pending'""",
                                (uid, wid, sid, turn_id),
                            )
                            outcome = 'discarded'
                        else:
                            raise chat_store.ChatConflict('session_stale')
                    else:
                        raise chat_outbox.OutboxCorrupt()
            if outcome in ('discarded', 'no_commit'):
                chat_store.discard_staged_pair(uid, wid, sid, turn_id)
            safe_meta = _safe_title(meta, title_sources, allowed_ids, clean_lang)
            return {'outcome': outcome, 'session': safe_meta}
        except (HTTPException, ValueError):
            raise
        except (TimeoutError, LockNotAvailable, QueryCanceled, OperationalError):
            if scope.state is not None:
                scope.state['policy_lock_deadline'] = 0.0
            raise HTTPException(503, 'chat_unavailable', headers={'Retry-After': '5'}) from None
        except (chat_outbox.OutboxUnavailable, chat_outbox.OutboxCorrupt, chat_outbox.OutboxDataError):
            raise HTTPException(503, 'chat_unavailable', headers={'Retry-After': '5'}) from None
        except (chat_store.ChatStoreError, chat_store.ChatConflict, chat_store.ChatNotFound) as exc:
            raise chat_store.http_for_store_error(exc) from None
        finally:
            if lease_token:
                chat_store.release_lease(uid, wid, sid, lease_token)
