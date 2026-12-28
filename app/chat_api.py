"""Session CRUD API and revocation-aware history filtering for Redis-backed agent chats."""
from fastapi import Depends, HTTPException
from fastapi.responses import Response

from . import chat_store
from .infra.storage import db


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


def register_chat_api(app, current, write_guard):
    @app.get('/api/agent/sessions')
    def list_sessions_route(lang: str = 'ko', row=Depends(current)):
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        clean_lang = 'en' if lang == 'en' else 'ko'
        with db() as c:
            allowed_ids = _local_ids(scope, c)
        try:
            items = chat_store.list_sessions_with_sources(uid, wid)
        except (chat_store.ChatStoreError, chat_store.ChatConflict, chat_store.ChatNotFound) as exc:
            raise chat_store.http_for_store_error(exc) from None
        return {
            'sessions': [
                _safe_title(meta, title_sources, allowed_ids, clean_lang)
                for meta, title_sources in items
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
            return chat_store.create_session(uid, wid, title=title, scope=sess_scope, lang=lang)
        except (chat_store.ChatStoreError, chat_store.ChatConflict, chat_store.ChatNotFound) as exc:
            raise chat_store.http_for_store_error(exc) from None

    @app.get('/api/agent/sessions/{sid}')
    def get_session_route(sid: str, lang: str = 'ko', row=Depends(current)):
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        clean_lang = 'en' if lang == 'en' else 'ko'
        with db() as c:
            allowed_ids = _local_ids(scope, c)
        try:
            meta, msgs, title_sources = chat_store.get_session(uid, wid, sid)
        except ValueError:
            raise HTTPException(404, 'Session not found') from None
        except (chat_store.ChatStoreError, chat_store.ChatConflict, chat_store.ChatNotFound) as exc:
            raise chat_store.http_for_store_error(exc) from None
        safe_meta = _safe_title(meta, title_sources, allowed_ids, clean_lang)
        safe_msgs = filter_messages_for_display(msgs, allowed_ids, clean_lang)
        return {'session': safe_meta, 'messages': safe_msgs}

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
        with db() as c:
            allowed_ids = _local_ids(scope, c)
        try:
            meta, title_sources = chat_store.patch_session_with_sources(
                uid,
                wid,
                sid,
                expected_rev=body['expected_rev'],
                title=title,
                scope=sess_scope,
            )
            return _safe_title(meta, title_sources, allowed_ids, clean_lang)
        except chat_store.ChatNotFound:
            raise HTTPException(404, 'Session not found') from None
        except (chat_store.ChatStoreError, chat_store.ChatConflict) as exc:
            raise chat_store.http_for_store_error(exc) from None

    @app.delete('/api/agent/sessions/{sid}', status_code=204)
    def delete_session_route(sid: str, row=Depends(write_guard)):
        scope = row['scope']
        uid = str(scope.principal.user_id)
        wid = str(scope.principal.workspace_id)
        with db() as c:
            scope.member(c)
        try:
            deleted = chat_store.delete_session(uid, wid, sid)
        except ValueError:
            raise HTTPException(404, 'Session not found') from None
        except (chat_store.ChatStoreError, chat_store.ChatConflict) as exc:
            raise chat_store.http_for_store_error(exc) from None
        if not deleted:
            raise HTTPException(404, 'Session not found')
        return Response(status_code=204)
