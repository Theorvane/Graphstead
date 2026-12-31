"""Private per-user saved search criteria API (migration 45).

Only criteria are persisted: hits, titles and counts are never cached. Saved
searches are visible strictly to their owner in the active workspace and are
never exposed through MCP, public links or direct shares.
"""
from __future__ import annotations

from datetime import timezone
import json
import math
import uuid

from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from . import read_service
from .infra.storage import db
from .workspace_api import mutation

MAX_SAVED_SEARCHES = 50
MAX_BODY_BYTES = 8192
MAX_NAME_CHARS = 100
MAX_QUERY_CHARS = 500
MODES = frozenset({'keyword', 'hybrid', 'semantic'})
_FIELDS = frozenset({'name', 'query_text', 'mode', 'filters'})
_PATCH_FIELDS = _FIELDS | {'expected_version'}
_SELECT = (
    'id,name,query_text,mode,filters,version,created_at,updated_at'
)


def _bad(detail='Invalid saved search request'):
    raise HTTPException(400, detail)


def _reject_constant(_value):
    raise ValueError('invalid constant')


def _reject_float(value):
    try:
        number = float(value)
    except (ValueError, OverflowError):
        raise ValueError('invalid number') from None
    if not math.isfinite(number):
        raise ValueError('invalid number')
    return number


def _reject_surrogates(value):
    if isinstance(value, str):
        try:
            value.encode('utf-8')
        except UnicodeEncodeError:
            raise ValueError('invalid unicode') from None
    elif isinstance(value, dict):
        for key, item in value.items():
            _reject_surrogates(key)
            _reject_surrogates(item)
    elif isinstance(value, list):
        for item in value:
            _reject_surrogates(item)


def _unique_object(pairs):
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError('duplicate key')
        out[key] = value
    return out


async def _read_json(request: Request):
    if request.headers.get('content-encoding'):
        _bad()
    raw = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(raw) + len(chunk) > MAX_BODY_BYTES:
            _bad()
        raw.extend(chunk)
    if not raw:
        _bad()
    try:
        text = raw.decode('utf-8')
        body = json.loads(
            text,
            parse_constant=_reject_constant,
            parse_float=_reject_float,
            object_pairs_hook=_unique_object,
        )
        _reject_surrogates(body)
    except (UnicodeDecodeError, ValueError, TypeError):
        _bad()
    if not isinstance(body, dict):
        _bad()
    return body


def _saved_id(value):
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        raise HTTPException(404, 'Saved search not found') from None


def _name(value):
    if not isinstance(value, str) or '\x00' in value:
        _bad()
    cleaned = value.strip()
    if not 1 <= len(cleaned) <= MAX_NAME_CHARS:
        _bad()
    return cleaned


def _query(value):
    if not isinstance(value, str) or '\x00' in value:
        _bad('Invalid saved search query')
    cleaned = value.strip()
    if not 1 <= len(cleaned) <= MAX_QUERY_CHARS:
        _bad('Invalid saved search query')
    return cleaned


def _mode(value):
    if type(value) is not str or value not in MODES:
        _bad('Invalid saved search mode')
    return value


def _filters(raw):
    if not isinstance(raw, dict):
        _bad('Invalid search filter')
    if set(raw) - set(read_service.SEARCH_FILTER_KEYS):
        _bad('Invalid search filter')
    try:
        parsed = read_service.parse_search_filters(raw)
    except (ValueError, TypeError):
        raise HTTPException(400, 'Invalid search filter') from None
    canonical = {}
    for key in read_service.SEARCH_FILTER_KEYS:
        if key not in raw:
            continue
        canonical[key] = parsed[key] if key in ('parent_id', 'collection_id') else raw[key]
    return canonical, parsed


def _parse_create(body):
    if set(body) - _FIELDS:
        _bad()
    if not {'name', 'query_text', 'mode'} <= set(body):
        _bad()
    name = _name(body['name'])
    query_text = _query(body['query_text'])
    mode = _mode(body['mode'])
    filters, parsed = _filters(body.get('filters', {}))
    return name, query_text, mode, filters, parsed


def _parse_patch(body):
    if set(body) - _PATCH_FIELDS:
        _bad()
    expected = body.get('expected_version')
    if type(expected) is not int or not 1 <= expected <= 2147483647:
        _bad()
    updates = {}
    if 'name' in body:
        updates['name'] = _name(body['name'])
    if 'query_text' in body:
        updates['query_text'] = _query(body['query_text'])
    if 'mode' in body:
        updates['mode'] = _mode(body['mode'])
    parsed = None
    if 'filters' in body:
        updates['filters'], parsed = _filters(body['filters'])
    if not updates:
        _bad()
    return expected, updates, parsed


def _iso(value):
    if value is None:
        return None
    return value.astimezone(timezone.utc).isoformat(timespec='microseconds').replace('+00:00', 'Z')


def _public(row):
    raw_filters = row['filters']
    if not isinstance(raw_filters, dict):
        raw_filters = json.loads(raw_filters or '{}')
    filters = {
        key: raw_filters[key]
        for key in read_service.SEARCH_FILTER_KEYS
        if key in raw_filters
    }
    return {
        'id': str(row['id']),
        'name': row['name'],
        'query_text': row['query_text'],
        'mode': row['mode'],
        'filters': filters,
        'version': int(row['version']),
        'created_at': _iso(row['created_at']),
        'updated_at': _iso(row['updated_at']),
    }


def _response(payload, status_code=200):
    return JSONResponse(
        status_code=status_code,
        content=payload,
        headers={'Cache-Control': 'no-store'},
    )


def register_saved_searches_api(app, current, write_guard):
    @app.get('/api/saved-searches')
    def list_saved_searches(row=Depends(current)):
        scope = row['scope']
        with db() as c:
            c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
            scope.member(c)
            rows = c.execute(
                'SELECT ' + _SELECT + ' FROM saved_searches '
                'WHERE workspace_id=%s AND owner_user_id=%s '
                'ORDER BY updated_at DESC, id LIMIT %s',
                (scope.principal.workspace_id, scope.principal.user_id, MAX_SAVED_SEARCHES),
            ).fetchall()
        return _response([_public(saved) for saved in rows])

    @app.post('/api/saved-searches')
    async def create_saved_search(request: Request, row=Depends(write_guard)):
        scope = row['scope']
        body = await _read_json(request)
        name, query_text, mode, filters, parsed = _parse_create(body)
        saved_id = str(uuid.uuid4())

        def run():
            with mutation(scope, False) as c:
                scope.member(c)
                read_service._authorize_search_filters(c, scope, parsed)
                count = c.execute(
                    'SELECT count(*) AS n FROM saved_searches '
                    'WHERE workspace_id=%s AND owner_user_id=%s',
                    (scope.principal.workspace_id, scope.principal.user_id),
                ).fetchone()['n']
                if int(count) >= MAX_SAVED_SEARCHES:
                    raise HTTPException(409, 'Saved search limit reached')
                created = c.execute(
                    'INSERT INTO saved_searches('
                    'workspace_id,id,owner_user_id,name,query_text,mode,filters) '
                    'VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb) '
                    'RETURNING ' + _SELECT,
                    (
                        scope.principal.workspace_id,
                        saved_id,
                        scope.principal.user_id,
                        name,
                        query_text,
                        mode,
                        json.dumps(filters, ensure_ascii=False, separators=(',', ':')),
                    ),
                ).fetchone()
                return _public(created)

        content = await run_in_threadpool(run)
        return _response(content, 201)

    @app.patch('/api/saved-searches/{saved_id}')
    async def update_saved_search(
        saved_id: str, request: Request, row=Depends(write_guard),
    ):
        scope = row['scope']
        sid = _saved_id(saved_id)
        body = await _read_json(request)
        expected, updates, parsed = _parse_patch(body)

        def run():
            with mutation(scope, False) as c:
                scope.member(c)
                existing = c.execute(
                    'SELECT ' + _SELECT + ' FROM saved_searches '
                    'WHERE workspace_id=%s AND owner_user_id=%s AND id=%s FOR UPDATE',
                    (scope.principal.workspace_id, scope.principal.user_id, sid),
                ).fetchone()
                if not existing:
                    raise HTTPException(404, 'Saved search not found')
                if int(existing['version']) != expected:
                    raise HTTPException(409, 'Saved search changed')
                if parsed is not None:
                    read_service._authorize_search_filters(c, scope, parsed)
                sets = []
                params = []
                for key in ('name', 'query_text', 'mode'):
                    if key in updates:
                        sets.append(key + '=%s')
                        params.append(updates[key])
                if 'filters' in updates:
                    sets.append('filters=%s::jsonb')
                    params.append(json.dumps(
                        updates['filters'], ensure_ascii=False, separators=(',', ':'),
                    ))
                sets.extend(('version=version+1', 'updated_at=now()'))
                params.extend((
                    scope.principal.workspace_id, scope.principal.user_id, sid,
                ))
                updated = c.execute(
                    'UPDATE saved_searches SET ' + ', '.join(sets) +
                    ' WHERE workspace_id=%s AND owner_user_id=%s AND id=%s '
                    'RETURNING ' + _SELECT,
                    params,
                ).fetchone()
                return _public(updated)

        content = await run_in_threadpool(run)
        return _response(content)

    @app.delete('/api/saved-searches/{saved_id}')
    def delete_saved_search(saved_id: str, row=Depends(write_guard)):
        scope = row['scope']
        sid = _saved_id(saved_id)

        def run():
            with mutation(scope, False) as c:
                scope.member(c)
                deleted = c.execute(
                    'DELETE FROM saved_searches '
                    'WHERE workspace_id=%s AND owner_user_id=%s AND id=%s RETURNING id',
                    (scope.principal.workspace_id, scope.principal.user_id, sid),
                ).fetchone()
                if not deleted:
                    raise HTTPException(404, 'Saved search not found')
                return {'id': str(deleted['id']), 'deleted': True}

        return _response(run())
