"""Note-template REST contract; thin HTTP adapter over commands and SQL store."""
from datetime import datetime, timezone
import json
import math

from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from . import note_template_store as template_store
from .application import note_template_commands as commands
from .domain import note_template_rules as rules
from .domain.note_template_rules import NoteTemplateError
from .infra.storage import db
from .store import cleanup_note_objects, log_ambiguous_commit, upload_note_object
from .workspace_api import mutation
from .workspace_migration import POLICY_LOCK

MAX_JSON_BYTES = 2 * 1024 * 1024


def _bad():
    raise HTTPException(400, 'template_invalid')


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
        if len(raw) + len(chunk) > MAX_JSON_BYTES:
            raise HTTPException(413, 'template_too_large')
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


def _template_id(value):
    try:
        return rules.canonical_uuid(value, code='template_not_found')
    except NoteTemplateError:
        raise HTTPException(404, 'template_not_found') from None


def _map_exception(exc):
    if isinstance(exc, NoteTemplateError):
        return HTTPException(exc.status, exc.code)
    if isinstance(exc, HTTPException):
        detail = exc.detail if isinstance(exc.detail, str) else ''
        if detail.startswith('template_'):
            return exc
        if detail in ('Login required', 'CSRF validation failed'):
            return exc
        status = exc.status_code
        if status == 401:
            return HTTPException(401, 'Login required')
        if status == 403:
            return HTTPException(403, 'template_forbidden')
        if status == 404:
            return HTTPException(404, 'template_not_found')
        if status == 409:
            return HTTPException(409, 'template_changed')
        if status == 413:
            return HTTPException(413, 'template_too_large')
        if status == 422:
            return HTTPException(422, 'template_title_invalid')
        if status == 429:
            headers = dict(exc.headers or {})
            headers.setdefault('Retry-After', '60')
            return HTTPException(429, 'template_rate_limited', headers=headers)
        return HTTPException(503, 'template_unavailable')
    if isinstance(exc, (ValueError, TypeError, UnicodeError, OverflowError)):
        return HTTPException(400, 'template_invalid')
    return HTTPException(503, 'template_unavailable')


def _invoke(fn):
    try:
        return fn()
    except Exception as exc:
        error = _map_exception(exc)
        raise error from None


def _conflict_error(code):
    if code == 'template_parent_unavailable':
        return HTTPException(404, 'template_parent_unavailable')
    if code == 'template_dependencies_changed':
        return HTTPException(409, 'template_dependencies_changed')
    if code == 'template_changed':
        return HTTPException(409, 'template_changed')
    return HTTPException(409, 'template_changed')


def register_note_templates_api(app, current, write_guard):
    @app.get('/api/note-templates')
    def list_note_templates(row=Depends(current)):
        scope = row['scope']

        def run():
            with db() as c:
                c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
                return template_store.list_templates(c, scope)
        return _invoke(run)

    @app.get('/api/note-templates/{template_id}')
    def get_note_template(template_id: str, row=Depends(current)):
        scope = row['scope']
        tid = _template_id(template_id)

        def run():
            with db() as c:
                c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
                detail = template_store.get_template(c, scope, tid)
                return {'template': detail}
        return _invoke(run)

    @app.post('/api/note-templates')
    async def create_note_template(request: Request, row=Depends(write_guard)):
        scope = row['scope']
        body = await _read_json(request)

        def mutate():
            def parse_command():
                command = commands.parse_create_shape(body)
                command['fingerprint'] = commands.fingerprint(
                    'POST', '/api/note-templates', '', body,
                )
                return command
            command = _invoke(parse_command)

            def run():
                with mutation(scope, False) as c:
                    return template_store.write_template(c, scope, 'create', command)

            return _invoke(run)

        receipt = await run_in_threadpool(mutate)
        return JSONResponse(status_code=201, content=receipt)

    @app.put('/api/note-templates/{template_id}')
    async def update_note_template(template_id: str, request: Request, row=Depends(write_guard)):
        scope = row['scope']
        body = await _read_json(request)

        def mutate():
            tid = _template_id(template_id)
            path = f'/api/note-templates/{tid}'

            def parse_command():
                command = commands.parse_update_shape(body)
                command['template_id'] = tid
                command['fingerprint'] = commands.fingerprint('PUT', path, tid, body)
                return command
            command = _invoke(parse_command)

            def run():
                with mutation(scope, False) as c:
                    return template_store.write_template(c, scope, 'update', command)

            return _invoke(run)

        receipt = await run_in_threadpool(mutate)
        return JSONResponse(status_code=200, content=receipt)

    @app.delete('/api/note-templates/{template_id}')
    async def delete_note_template(template_id: str, request: Request, row=Depends(write_guard)):
        scope = row['scope']
        body = await _read_json(request)

        def mutate():
            tid = _template_id(template_id)
            path = f'/api/note-templates/{tid}'

            def parse_command():
                command = commands.parse_delete(body)
                command['template_id'] = tid
                command['fingerprint'] = commands.fingerprint('DELETE', path, tid, body)
                return command
            command = _invoke(parse_command)

            def run():
                with mutation(scope, False) as c:
                    return template_store.write_template(c, scope, 'delete', command)

            return _invoke(run)

        receipt = await run_in_threadpool(mutate)
        return JSONResponse(status_code=200, content=receipt)

    @app.post('/api/note-templates/{template_id}/duplicate')
    async def duplicate_note_template(template_id: str, request: Request, row=Depends(write_guard)):
        scope = row['scope']
        body = await _read_json(request)

        def mutate():
            tid = _template_id(template_id)
            path = f'/api/note-templates/{tid}/duplicate'

            def parse_command():
                command = commands.parse_duplicate(body)
                command['template_id'] = tid
                command['fingerprint'] = commands.fingerprint('POST', path, tid, body)
                return command
            command = _invoke(parse_command)

            def run():
                with mutation(scope, False) as c:
                    return template_store.write_template(c, scope, 'duplicate', command)

            return _invoke(run)

        receipt = await run_in_threadpool(mutate)
        return JSONResponse(status_code=201, content=receipt)

    @app.post('/api/note-templates/{template_id}/apply')
    async def apply_note_template(template_id: str, request: Request, row=Depends(write_guard)):
        scope = row['scope']
        body = await _read_json(request)

        def mutate():
            tid = _template_id(template_id)
            path = f'/api/note-templates/{tid}/apply'

            def parse_command():
                command = commands.parse_apply(body)
                command['template_id'] = tid
                command['fingerprint'] = commands.fingerprint('POST', path, tid, body)
                return command

            command = _invoke(parse_command)
            instant = datetime.now(timezone.utc)

            def preflight():
                with db() as c:
                    c.execute('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ')
                    return template_store.plan_apply(c, scope, command, instant, lock=False)

            pre = _invoke(preflight)
            if pre.get('replay') is not None:
                return 201, pre['replay']
            note_id = pre['note_id']
            uploads = []
            commit_attempted = False
            try:
                try:
                    _client, key = upload_note_object(note_id, 1, pre['body'], ledger=uploads)
                except Exception:
                    raise HTTPException(503, 'template_unavailable') from None
                command['note_id'] = note_id
                replay = None
                result = None

                def locked_commit():
                    nonlocal replay, result, commit_attempted
                    with db() as c:
                        c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
                        locked = template_store.plan_apply(c, scope, command, instant, lock=True)
                        if locked.get('replay') is not None:
                            replay = locked['replay']
                            return
                        conflict = template_store.compare_apply_plans(pre, locked)
                        if conflict:
                            raise _conflict_error(conflict)
                        result = template_store.commit_apply(c, scope, locked, note_id, key)
                        # Set immediately before leaving the transaction: an
                        # uncertain COMMIT must preserve the uploaded object.
                        commit_attempted = True

                _invoke(locked_commit)
                if replay is not None:
                    cleanup_note_objects(uploads)
                    return 201, replay
                return 201, result
            except BaseException:
                if commit_attempted:
                    log_ambiguous_commit('policy_lock_template_apply')
                else:
                    cleanup_note_objects(uploads)
                raise

        status_code, content = await run_in_threadpool(mutate)
        return JSONResponse(status_code=status_code, content=content)
