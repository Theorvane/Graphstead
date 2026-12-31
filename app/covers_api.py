"""REST API for the cover picker, selection, batch resolve and private media."""
import json

from fastapi import Depends, HTTPException, Request, Response
from starlette.concurrency import run_in_threadpool

from .application import cover_commands
from .domain import cover_rules
from .infra import cover_images, cover_storage
from .infra.cover_http import CoverHttpClient
from .infra.cover_providers import CoverProviders
from .infra.storage import db
from .workspace_api import mutation as _mutation

MAX_JSON_BYTES = 16 * 1024
_IMAGE_HEADERS = {
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Cross-Origin-Resource-Policy': 'same-origin',
}


def _bad():
    raise HTTPException(400, 'cover_invalid')


def _to_http(error):
    headers = None
    if error.retry_after:
        headers = {'Retry-After': str(int(error.retry_after))}
    return HTTPException(error.status, error.code, headers=headers)


def _reject_constant(_value):
    raise ValueError('invalid constant')


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError('duplicate key')
        result[key] = value
    return result


def _has_control(value, *, key=False):
    if isinstance(value, str):
        return any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value)
    if isinstance(value, list):
        return any(_has_control(v) for v in value)
    if isinstance(value, dict):
        return any(_has_control(k, key=True) or _has_control(v) for k, v in value.items())
    return False


async def _read_json(request: Request, allowed_keys, required_keys=()):
    if request.headers.get('content-encoding'):
        _bad()
    raw = bytearray()
    async for chunk in request.stream():
        if not chunk:
            continue
        if len(raw) + len(chunk) > MAX_JSON_BYTES:
            _bad()
        raw.extend(chunk)
    if not raw:
        _bad()
    try:
        text = raw.decode('utf-8')
        body = json.loads(
            text,
            parse_constant=_reject_constant,
            object_pairs_hook=_unique_object,
        )
    except (UnicodeDecodeError, ValueError, TypeError):
        _bad()
    if not isinstance(body, dict):
        _bad()
    keys = set(body.keys())
    if keys - set(allowed_keys):
        _bad()
    if not set(required_keys).issubset(keys):
        _bad()
    if _has_control(body):
        _bad()
    return body


def _call(fn, *args, **kwargs):
    try:
        return fn(*args, **kwargs)
    except cover_commands.CoverCommandError as error:
        raise _to_http(error) from None
    except HTTPException as error:
        if isinstance(error.detail, str) and error.detail.startswith('cover_'):
            raise
        # Existing access-layer denials never reflect request input; map them
        # into closed cover codes for this router.
        if error.status_code in (401, 403, 404, 409, 410, 429):
            code = {
                401: 'cover_unavailable',
                403: 'cover_forbidden',
                404: 'cover_unavailable',
                409: 'cover_changed',
                410: 'cover_expired',
                429: 'cover_rate_limited',
            }[error.status_code]
            raise HTTPException(error.status_code, code) from None
        raise
    except Exception:
        raise HTTPException(503, 'cover_unavailable') from None


def _image_response(data):
    return Response(
        content=data,
        media_type='image/webp',
        headers={**_IMAGE_HEADERS, 'Content-Length': str(len(data))},
    )


def _build_default_commands():
    return cover_commands.CoverCommands(
        providers=CoverProviders(http=CoverHttpClient()),
        storage=cover_storage,
        images=cover_images,
        db_factory=db,
        mutation_fn=_mutation,
    )


cover_commands.configure_default_dependencies(
    storage=cover_storage,
    images=cover_images,
    db=db,
    mutation=_mutation,
    factory=_build_default_commands,
)


def register_covers_api(app, current, write_guard, workspace_current=None):
    """Register all cover endpoints alongside existing routers."""
    commands = lambda: cover_commands.get_default_commands()

    if workspace_current is not None:
        def media_current(request: Request, wid: str):
            return workspace_current(request, wid)
    else:
        def media_current(request: Request, wid: str):
            return current(request)

    @app.get('/api/covers/gallery')
    def cover_gallery(row=Depends(current), category: str = 'all', page: int = 1,
                      lang: str = 'ko', note_id: str = None):
        session_id = row.get('token') or ''
        return _call(commands().gallery, row['scope'], session_id,
                     category=category, page=page, lang=lang, note_id=note_id)

    @app.post('/api/covers/search')
    async def cover_search(request: Request, row=Depends(write_guard)):
        body = await _read_json(
            request,
            {'target', 'provider', 'q', 'page', 'lang', 'category'},
            {'target', 'provider', 'q'},
        )
        session_id = row.get('token') or ''
        return await run_in_threadpool(
            _call, commands().search, row['scope'], session_id, body,
        )

    @app.get('/api/covers/preview/{candidate_id}')
    def cover_preview(candidate_id: str, row=Depends(current)):
        session_id = row.get('token') or ''
        data, _mime = _call(commands().preview, row['scope'], session_id, candidate_id)
        return _image_response(data)

    @app.post('/api/covers/select')
    async def cover_select(request: Request, row=Depends(write_guard)):
        body = await _read_json(
            request, {'target', 'candidate_id', 'request_id'},
            {'target', 'candidate_id', 'request_id'},
        )
        session_id = row.get('token') or ''
        return await run_in_threadpool(
            _call, commands().select, row['scope'], session_id, body,
        )

    @app.post('/api/covers/resolve')
    async def cover_resolve(request: Request, row=Depends(write_guard)):
        body = await _read_json(request, {'entries'}, {'entries'})
        entries = body.get('entries')
        if not isinstance(entries, list) or len(entries) > 50:
            _bad()
        parsed = []
        parse_target = cover_commands.parse_target
        try:
            for entry in entries:
                if not isinstance(entry, dict) or set(entry.keys()) != {'target', 'cover'}:
                    _bad()
                cover = entry.get('cover')
                if not cover_rules.is_cover_handle(cover):
                    _bad()
                parsed.append({'target': parse_target(entry.get('target')), 'cover': cover})
        except cover_commands.CoverCommandError:
            _bad()
        return await run_in_threadpool(
            _call, commands().resolve, row['scope'], parsed,
        )

    @app.get('/api/covers/media/{wid}/{kind}/{target_id}/{asset_hex}/{size}')
    def cover_media(wid: str, kind: str, target_id: str, asset_hex: str, size: str,
                    row=Depends(media_current)):
        data, _mime = _call(
            commands().media, row['scope'], row.get('token') or '',
            wid, kind, target_id, asset_hex, size,
        )
        return _image_response(data)
