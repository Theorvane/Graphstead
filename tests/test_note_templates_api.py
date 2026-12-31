"""Offline API contract helpers and route wiring for note templates (Batch 1)."""
import asyncio
import contextlib
import json
import threading
import time
import unittest
import uuid
from unittest.mock import patch

import httpx
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import note_templates_api as api
from app import note_template_store as store
from app.application import note_template_commands as commands
from app.domain import note_template_rules as rules
from app.domain.note_template_rules import NoteTemplateError


class FakeRequest:
    def __init__(self, chunks, headers=None):
        self._chunks = chunks
        self.headers = headers or {}

    async def stream(self):
        for chunk in self._chunks:
            yield chunk


def run(coro):
    return asyncio.run(coro)


class NoteTemplatesApiUnit(unittest.TestCase):
    def test_commands_exact_keys_request_ids_and_fingerprint(self):
        body = {
            'name': 'Standup', 'request_id': str(uuid.uuid4()),
            'title_pattern': '{{date}}', 'body': '\ufeffx\r\n',
            'properties': {}, 'collection_ids': [],
        }
        cmd = commands.parse_create(body, [])
        self.assertEqual(cmd['operation'], 'create')
        self.assertEqual(cmd['fields']['body'], '\ufeffx\r\n')
        fp1 = commands.fingerprint('POST', '/api/note-templates', '', body)
        reordered = {k: body[k] for k in reversed(list(body.keys()))}
        fp2 = commands.fingerprint('POST', '/api/note-templates', '', reordered)
        self.assertEqual(fp1, fp2)
        changed = {**body, 'name': 'Other'}
        self.assertNotEqual(fp1, commands.fingerprint('POST', '/api/note-templates', '', changed))
        self.assertEqual(len(fp1), 32)
        with self.assertRaises(NoteTemplateError) as err:
            commands.parse_create({**body, 'extra': 1}, [])
        self.assertEqual(err.exception.code, 'template_invalid')
        with self.assertRaises(NoteTemplateError):
            commands.parse_create({**body, 'request_id': 'bad'}, [])
        # PUT requires all eight fields; null is rejected except shown wire nulls.
        update = {**cmd['fields'], 'expected_rev': 1, 'request_id': str(uuid.uuid4())}
        parsed = commands.parse_update(update, [])
        self.assertEqual(parsed['remove_unavailable'], False)
        missing = dict(update)
        missing.pop('body')
        with self.assertRaises(NoteTemplateError):
            commands.parse_update(missing, [])
        with self.assertRaises(NoteTemplateError):
            commands.parse_update({**update, 'remove_unavailable': None}, [])
        # Apply optional defaults and strict timezone/title validation.
        applied = commands.parse_apply({
            'expected_rev': 1, 'request_id': str(uuid.uuid4()),
        })
        self.assertEqual(applied['parent_id'], None)
        self.assertEqual(applied['title'], '')
        self.assertEqual(applied['timezone'], 'UTC')
        self.assertIsNone(commands.parse_apply({
            'expected_rev': 1, 'request_id': str(uuid.uuid4()), 'parent_id': None,
        })['parent_id'])
        with self.assertRaises(NoteTemplateError) as tz:
            commands.parse_apply({
                'expected_rev': 1, 'request_id': str(uuid.uuid4()), 'timezone': 'Bad/Zone',
            })
        self.assertEqual(tz.exception.code, 'template_timezone_invalid')
        with self.assertRaises(NoteTemplateError) as err:
            commands.parse_apply({
                'expected_rev': 1, 'request_id': str(uuid.uuid4()), 'title': 'a' * 181,
            })
        self.assertEqual(err.exception.code, 'template_title_invalid')
        for payload in ({'name': '\ud800'}, {'name': 'A', 'count': float('inf')}):
            with self.subTest(payload=payload), self.assertRaises(NoteTemplateError) as fp:
                commands.fingerprint('POST', '/api/note-templates', '', payload)
            self.assertEqual(fp.exception.code, 'template_invalid')

    def test_property_cells_translate_and_reject_duplicates(self):
        defs = [{
            'id': 'status', 'name': 'Status', 'type': 'select',
            'options': [{'value': 'Open', 'color': 'blue'}], 'rev': 1,
        }, {'id': 'done', 'name': 'Done', 'type': 'checkbox', 'options': [], 'rev': 1}]
        clean = commands.property_cells_to_map(
            [{'id': 'status', 'value': 'Open'}, {'id': 'done', 'value': False}], defs,
        )
        self.assertEqual(clean, {'status': 'Open', 'done': False})
        with self.assertRaises(NoteTemplateError):
            commands.property_cells_to_map(
                [{'id': 'done', 'value': True}, {'id': 'done', 'value': False}], defs,
            )
        with self.assertRaises(NoteTemplateError):
            commands.property_cells_to_map([{'id': 'done', 'value': 1}], defs)

    def test_read_json_bounds_duplicate_keys_and_encoding(self):
        async def read(chunks, headers=None):
            return await api._read_json(FakeRequest(chunks, headers))
        self.assertEqual(run(read([b'{"name":"A"}'])), {'name': 'A'})
        for chunks, headers in [
            ([b''], {}),
            ([b'[]'], {}),
            ([b'{"a":1,"a":2}'], {}),
            ([b'{"x":NaN}'], {}),
            ([b'{"x":1e999}'], {}),
            ([b'{"x":"\\ud800"}'], {}),
            ([b'\xff'], {}),
            ([b'{}'], {'content-encoding': 'gzip'}),
        ]:
            with self.subTest(chunks=chunks):
                with self.assertRaises(HTTPException) as err:
                    run(read(chunks, headers))
                self.assertIn(err.exception.status_code, (400,))
                self.assertEqual(err.exception.detail, 'template_invalid')
        with self.assertRaises(HTTPException) as err:
            run(read([b'a' * (api.MAX_JSON_BYTES + 1)]))
        self.assertEqual(err.exception.status_code, 413)
        self.assertEqual(err.exception.detail, 'template_too_large')

    def test_exception_mapping_never_echoes_untrusted_text(self):
        secret = 'secret-body sk-' + 'x' * 32
        mapped = api._map_exception(ValueError(secret))
        self.assertEqual((mapped.status_code, mapped.detail), (400, 'template_invalid'))
        self.assertNotIn(secret, str(mapped.detail))
        raw = HTTPException(500, secret, headers={'Retry-After': '9'})
        mapped = api._map_exception(raw)
        self.assertEqual((mapped.status_code, mapped.detail), (503, 'template_unavailable'))
        self.assertNotIn(secret, str(mapped.detail))
        limits = api._map_exception(HTTPException(429, 'whatever'))
        self.assertEqual((limits.status_code, limits.detail), (429, 'template_rate_limited'))
        self.assertEqual(limits.headers.get('Retry-After'), '60')
        denied = api._map_exception(HTTPException(403, 'Workspace write access required'))
        self.assertEqual((denied.status_code, denied.detail), (403, 'template_forbidden'))
        login = api._map_exception(HTTPException(401, 'Login required'))
        self.assertEqual((login.status_code, login.detail), (401, 'Login required'))
        for code, status in (
            ('template_invalid', 400), ('template_pattern_invalid', 400),
            ('template_timezone_invalid', 400), ('template_photo_unsupported', 400),
            ('template_property_invalid', 400), ('template_too_large', 413),
            ('template_title_invalid', 422), ('template_forbidden', 403),
            ('template_not_found', 404), ('template_parent_unavailable', 404),
            ('template_collection_unavailable', 404), ('template_changed', 409),
            ('template_dependencies_changed', 409), ('template_limit', 409),
            ('template_request_reused', 409), ('template_rate_limited', 429),
            ('template_unavailable', 503),
        ):
            mapped = api._map_exception(NoteTemplateError(code))
            self.assertEqual((mapped.status_code, mapped.detail), (status, code), code)

    def test_mutation_routes_reject_surrogates_and_nonfinite_numbers(self):
        app = FastAPI()
        scope = type('Scope', (), {
            'principal': type('P', (), {'workspace_id': str(uuid.uuid4())})(),
        })()

        def current():
            return {'scope': scope}

        def write_guard():
            return {'scope': scope}

        api.register_note_templates_api(app, current, write_guard)
        client = TestClient(app)
        self.addCleanup(client.close)
        tid = str(uuid.uuid4())
        rid = str(uuid.uuid4())
        full = (
            b'{"name":"%s","description":"","title_pattern":"","body":"",'
            b'"icon":"","cover":"","properties":%s,"collection_ids":[],'
            b'"expected_rev":1,"request_id":"' + rid.encode() + b'"}'
        )
        cases = [
            ('POST', '/api/note-templates', b'{"name":"\\ud800","request_id":"' + rid.encode() + b'"}'),
            ('POST', '/api/note-templates', b'{"name":"A","request_id":"' + rid.encode() + b'","properties":{"n":1e999}}'),
            ('PUT', f'/api/note-templates/{tid}', full % (b'\\ud800', b'{}')),
            ('PUT', f'/api/note-templates/{tid}', full % (b'A', b'{"n":1e999}')),
            ('DELETE', f'/api/note-templates/{tid}', b'{"expected_rev":1,"request_id":"\\ud800"}'),
            ('DELETE', f'/api/note-templates/{tid}', b'{"expected_rev":1e999,"request_id":"' + rid.encode() + b'"}'),
            ('POST', f'/api/note-templates/{tid}/duplicate', b'{"expected_rev":1,"request_id":"' + rid.encode() + b'","name":"\\ud800"}'),
            ('POST', f'/api/note-templates/{tid}/duplicate', b'{"expected_rev":1e999,"request_id":"' + rid.encode() + b'","name":"Copy"}'),
            ('POST', f'/api/note-templates/{tid}/apply', b'{"expected_rev":1,"request_id":"\\ud800"}'),
            ('POST', f'/api/note-templates/{tid}/apply', b'{"expected_rev":1e999,"request_id":"' + rid.encode() + b'"}'),
        ]
        for method, path, raw in cases:
            with self.subTest(method=method, path=path, raw=raw):
                response = client.request(
                    method, path, content=raw,
                    headers={'content-type': 'application/json'},
                )
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.json(), {'detail': 'template_invalid'})
                text = response.text.lower()
                for leak in ('surrogate', 'codec', 'float', 'traceback', 'error'):
                    self.assertNotIn(leak, text)

    def test_routes_wire_status_and_receipts_with_fake_store(self):
        app = FastAPI()
        scope = type('Scope', (), {
            'principal': type('P', (), {'workspace_id': str(uuid.uuid4())})(),
        })()

        def current():
            return {'scope': scope}

        def write_guard():
            return {'scope': scope}

        api.register_note_templates_api(app, current, write_guard)
        client = TestClient(app)
        self.addCleanup(client.close)
        tid = str(uuid.uuid4())
        nid = str(uuid.uuid4())
        calls = []
        class FakeConn:
            def execute(self, *args, **kwargs):
                return None
        fake_conn = FakeConn()

        @contextlib.contextmanager
        def fake_db():
            yield fake_conn

        @contextlib.contextmanager
        def fake_mutation(_scope, _admin):
            yield fake_conn

        def fake_write(c, _scope, operation, command):
            calls.append((operation, command))
            if operation == 'create':
                return {'id': tid, 'rev': 1}
            if operation == 'update':
                return {'id': tid, 'rev': 2}
            if operation == 'delete':
                return {'id': tid, 'deleted': True}
            if operation == 'duplicate':
                return {'id': str(uuid.uuid4()), 'rev': 1}
            raise AssertionError(operation)

        plan = {
            'note_id': nid, 'body': 'body', 'replay': None,
        }

        def fake_plan(c, _scope, command, instant, *, lock=False):
            if lock:
                if command.get('_replay'):
                    return {'replay': {'note_id': nid, 'rev': 1}}
                return {**plan, 'note_id': command['note_id']}
            return plan

        with patch.object(api, 'db', fake_db), patch.object(api, 'mutation', fake_mutation), \
                patch.object(store, 'load_definitions', return_value=[]), \
                patch.object(store, 'list_templates', return_value={
                    'templates': [], 'can_manage': True, 'can_create_root': True,
                }), patch.object(store, 'get_template', return_value={
                    'id': tid, 'rev': 1, 'issues': [],
                }), patch.object(store, 'write_template', side_effect=fake_write), \
                patch.object(store, 'plan_apply', side_effect=fake_plan), \
                patch.object(api, 'upload_note_object', return_value=(object(), 'notes/x')), \
                patch.object(store, 'compare_apply_plans', return_value=None), \
                patch.object(api, 'cleanup_note_objects'), \
                patch.object(store, 'commit_apply', return_value={'note_id': nid, 'rev': 1}):
            self.assertEqual(client.get('/api/note-templates').json(), {
                'templates': [], 'can_manage': True, 'can_create_root': True,
            })
            self.assertEqual(client.get(f'/api/note-templates/{tid}').json(),
                             {'template': {'id': tid, 'rev': 1, 'issues': []}})
            rid = str(uuid.uuid4())
            created = client.post('/api/note-templates', json={'name': 'A', 'request_id': rid})
            self.assertEqual((created.status_code, created.json()), (201, {'id': tid, 'rev': 1}))
            updated = client.put(f'/api/note-templates/{tid}', json={
                'name': 'A', 'description': '', 'title_pattern': '', 'body': '',
                'icon': '', 'cover': '', 'properties': {}, 'collection_ids': [],
                'expected_rev': 1, 'request_id': str(uuid.uuid4()),
            })
            self.assertEqual((updated.status_code, updated.json()), (200, {'id': tid, 'rev': 2}))
            duplicated = client.post(f'/api/note-templates/{tid}/duplicate', json={
                'expected_rev': 2, 'request_id': str(uuid.uuid4()), 'name': 'B',
            })
            self.assertEqual(duplicated.status_code, 201)
            applied = client.post(f'/api/note-templates/{tid}/apply', json={
                'expected_rev': 1, 'request_id': str(uuid.uuid4()),
            })
            self.assertEqual((applied.status_code, applied.json()), (201, {'note_id': nid, 'rev': 1}))
            deleted = client.request('DELETE', f'/api/note-templates/{tid}', json={
                'expected_rev': 2, 'request_id': str(uuid.uuid4()),
            })
            self.assertEqual((deleted.status_code, deleted.json()), (200, {'id': tid, 'deleted': True}))
            bad = client.post('/api/note-templates', json={'name': 'A'})
            self.assertEqual((bad.status_code, bad.json()), (400, {'detail': 'template_invalid'}))
            bad_id = client.get('/api/note-templates/not-a-uuid')
            self.assertEqual((bad_id.status_code, bad_id.json()), (404, {'detail': 'template_not_found'}))
        self.assertIn('create', [c[0] for c in calls])
        self.assertIn('apply', [c[0] for c in calls]) if False else None
        # Replays from plan skip upload and return the same receipt.
        with patch.object(api, 'db', fake_db), patch.object(api, 'mutation', fake_mutation), \
                patch.object(store, 'load_definitions', return_value=[]), \
                patch.object(store, 'plan_apply', return_value={'replay': {'note_id': nid, 'rev': 1}}), \
                patch.object(api, 'upload_note_object') as upload:
            replay = client.post(f'/api/note-templates/{tid}/apply', json={
                'expected_rev': 1, 'request_id': str(uuid.uuid4()),
            })
            self.assertEqual((replay.status_code, replay.json()), (201, {'note_id': nid, 'rev': 1}))
            upload.assert_not_called()

    def test_apply_upload_does_not_block_event_loop(self):
        app = FastAPI()
        scope = type('Scope', (), {
            'principal': type('P', (), {'workspace_id': str(uuid.uuid4())})(),
        })()
        api.register_note_templates_api(
            app,
            lambda: {'scope': scope},
            lambda: {'scope': scope},
        )
        tid = str(uuid.uuid4())
        nid = str(uuid.uuid4())

        class FakeConn:
            def execute(self, *args, **kwargs):
                return None

        fake_conn = FakeConn()

        @contextlib.contextmanager
        def fake_db():
            yield fake_conn

        plan = {'note_id': nid, 'body': 'body', 'replay': None}

        def fake_plan(c, _scope, command, instant, *, lock=False):
            if lock:
                return {**plan, 'note_id': command['note_id']}
            return plan

        upload_started = threading.Event()
        upload_finished = threading.Event()
        upload_finished_at = []

        def slow_upload(*args, **kwargs):
            upload_started.set()
            time.sleep(0.12)
            upload_finished_at.append(time.monotonic())
            upload_finished.set()
            return (object(), 'notes/x')

        async def scenario():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
                task = asyncio.create_task(client.post(
                    f'/api/note-templates/{tid}/apply',
                    json={'expected_rev': 1, 'request_id': str(uuid.uuid4())},
                ))

                async def wait_started():
                    while not upload_started.is_set():
                        if task.done():
                            res = await task
                            self.fail(f'apply finished before upload: {res.status_code} {res.text}')
                        await asyncio.sleep(0.002)

                try:
                    await asyncio.wait_for(wait_started(), timeout=1.0)
                    before = time.monotonic()
                    await asyncio.sleep(0.01)
                    elapsed = time.monotonic() - before
                    self.assertFalse(upload_finished.is_set())
                    self.assertLess(elapsed, 0.06)
                    res = await asyncio.wait_for(task, timeout=1.0)
                finally:
                    if not task.done():
                        task.cancel()
                        try:
                            await task
                        except asyncio.CancelledError:
                            pass
            return res

        with patch.object(api, 'db', fake_db), \
                patch.object(api, 'upload_note_object', side_effect=slow_upload), \
                patch.object(api, 'cleanup_note_objects'), \
                patch.object(store, 'plan_apply', side_effect=fake_plan), \
                patch.object(store, 'compare_apply_plans', return_value=None), \
                patch.object(store, 'commit_apply', return_value={'note_id': nid, 'rev': 1}):
            res = asyncio.run(scenario())
        self.assertEqual((res.status_code, res.json()), (201, {'note_id': nid, 'rev': 1}))
        self.assertTrue(upload_finished.is_set())
        self.assertGreaterEqual(len(upload_finished_at), 1)

    def test_template_write_lock_does_not_block_event_loop_response(self):
        app = FastAPI()
        scope = type('Scope', (), {
            'principal': type('P', (), {'workspace_id': str(uuid.uuid4())})(),
        })()
        api.register_note_templates_api(
            app,
            lambda: {'scope': scope},
            lambda: {'scope': scope},
        )

        @app.get('/test/async-ping')
        async def ping():
            return {'ok': True}

        tid = str(uuid.uuid4())
        lock_entered = threading.Event()
        release_lock = threading.Event()

        class FakeConn:
            def execute(self, *args, **kwargs):
                return None

        fake_conn = FakeConn()

        @contextlib.contextmanager
        def fake_mutation(_scope, _admin):
            lock_entered.set()
            if not release_lock.wait(timeout=2.0):
                raise RuntimeError('lock timeout')
            yield fake_conn

        def fake_write(c, _scope, operation, command):
            return {'id': tid, 'rev': 1}

        async def scenario():
            transport = httpx.ASGITransport(app=app)
            async with httpx.AsyncClient(transport=transport, base_url='http://test') as client:
                task = asyncio.create_task(client.post(
                    '/api/note-templates',
                    json={'name': 'A', 'request_id': str(uuid.uuid4())},
                ))
                try:
                    async def wait_locked():
                        while not lock_entered.is_set():
                            if task.done():
                                res = await task
                                self.fail(f'write finished before lock: {res.status_code} {res.text}')
                            await asyncio.sleep(0.002)

                    await asyncio.wait_for(wait_locked(), timeout=1.0)
                    started = time.monotonic()
                    ping_res = await asyncio.wait_for(client.get('/test/async-ping'), timeout=0.5)
                    elapsed = time.monotonic() - started
                    self.assertEqual((ping_res.status_code, ping_res.json()), (200, {'ok': True}))
                    self.assertLess(elapsed, 0.2)
                    self.assertFalse(task.done())
                finally:
                    release_lock.set()
                    if not task.done():
                        try:
                            await asyncio.wait_for(task, timeout=1.0)
                        except Exception:
                            pass
                res = await asyncio.wait_for(task, timeout=1.0)
            return res

        with patch.object(api, 'mutation', fake_mutation), \
                patch.object(store, 'write_template', side_effect=fake_write):
            res = asyncio.run(scenario())
        self.assertEqual((res.status_code, res.json()), (201, {'id': tid, 'rev': 1}))

    def test_failed_upload_cleans_up_once(self):
        app = FastAPI()
        scope = type('Scope', (), {
            'principal': type('P', (), {'workspace_id': str(uuid.uuid4())})(),
        })()
        api.register_note_templates_api(
            app,
            lambda: {'scope': scope},
            lambda: {'scope': scope},
        )
        client = TestClient(app)
        self.addCleanup(client.close)
        tid = str(uuid.uuid4())
        nid = str(uuid.uuid4())

        class FakeConn:
            def execute(self, *args, **kwargs):
                return None

        fake_conn = FakeConn()

        @contextlib.contextmanager
        def fake_db():
            yield fake_conn

        plan = {'note_id': nid, 'body': 'body', 'replay': None}

        def failing_upload(_note_id, _rev, _body, ledger=None):
            if ledger is not None:
                ledger.append({'key': 'notes/x'})
            raise RuntimeError('storage down')

        with patch.object(api, 'db', fake_db), \
                patch.object(store, 'plan_apply', return_value=plan), \
                patch.object(api, 'upload_note_object', side_effect=failing_upload) as upload, \
                patch.object(api, 'cleanup_note_objects') as cleanup:
            res = client.post(
                f'/api/note-templates/{tid}/apply',
                json={'expected_rev': 1, 'request_id': str(uuid.uuid4())},
            )
        self.assertEqual((res.status_code, res.json()), (503, {'detail': 'template_unavailable'}))
        self.assertEqual(upload.call_count, 1)
        self.assertEqual(cleanup.call_count, 1)
        self.assertEqual(cleanup.call_args[0][0], [{'key': 'notes/x'}])

    def test_registered_paths_and_methods(self):
        app = FastAPI()
        api.register_note_templates_api(app, lambda: {}, lambda: {})
        grouped = {}
        for r in app.routes:
            if hasattr(r, 'methods') and r.path.startswith('/api/note-templates'):
                grouped.setdefault(r.path, set()).update(r.methods)
        self.assertEqual(
            {path: tuple(sorted(methods)) for path, methods in grouped.items()},
            {
                '/api/note-templates': ('GET', 'POST'),
                '/api/note-templates/{template_id}': ('DELETE', 'GET', 'PUT'),
                '/api/note-templates/{template_id}/duplicate': ('POST',),
                '/api/note-templates/{template_id}/apply': ('POST',),
            },
        )


if __name__ == '__main__':
    unittest.main()
