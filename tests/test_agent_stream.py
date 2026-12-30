"""Wire contract, raw ASGI delivery, and lock-lifetime tests for agent streams."""
import asyncio
import json
import time
import unittest
from contextlib import asynccontextmanager, nullcontext
from unittest.mock import Mock, patch

from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient

from app import access, agent_api, agent_stream, agent_tools, chat_outbox
from app.access import AccessScope, PolicyBoundary
from app.domain.access import Principal


class _VersionConn:
    def __init__(self):
        self.closed = False
        self.queries = []

    def execute(self, sql, args=None):
        self.queries.append(sql)
        return self

    def fetchone(self):
        return {'version': 1}

    def close(self):
        self.closed = True

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()
        return False


def _patch_boundary_db(test):
    connections = []

    def fake_db():
        conn = _VersionConn()
        connections.append(conn)
        return conn

    patcher = patch.object(access, 'db', side_effect=fake_db)
    patcher.start()
    test.addCleanup(patcher.stop)
    return connections


def _scope(accept=b'application/x-ndjson', extra_headers=()):
    headers = []
    if accept is not None:
        headers.append((b'accept', accept))
    headers.extend(extra_headers)
    return {
        'type': 'http',
        'asgi': {'version': '3.0'},
        'http_version': '1.1',
        'method': 'POST',
        'scheme': 'https',
        'path': '/api/agent/run',
        'raw_path': b'/api/agent/run',
        'query_string': b'',
        'headers': headers,
        'state': {},
        'server': ('example.invalid', 443),
        'client': ('127.0.0.1', 12345),
    }


class _RawInner:
    """Minimal ASGI inner app that mirrors the route/boundary contract."""

    def __init__(self, *, turn_factory=None, gate=None, stream=None, headers=None,
                 on_body=None, body_chunks=None):
        self.turn_factory = turn_factory
        self.gate = gate
        self.stream = stream if stream is not None else turn_factory is not None
        self.headers = headers
        self.on_body = on_body
        self.body_chunks = body_chunks

    async def __call__(self, scope, receive, send):
        state = scope.setdefault('state', {})
        if (
            self.stream
            and agent_stream.is_ndjson_request(scope)
            and state.get(agent_stream.CAPABILITY_KEY) is agent_stream.CAPABILITY
        ):
            state[agent_stream.STREAM_KEY] = agent_stream.AgentRunStream(
                turn_factory=self.turn_factory,
                gate=self.gate or (lambda snapshot, final=False: None),
            )
            headers = [
                (b'content-type', b'application/x-ndjson; charset=utf-8'),
                (b'cache-control', b'no-store'),
                (b'x-accel-buffering', b'no'),
                (b'vary', b'Accept'),
                (b'content-length', b'0'),
            ]
            if self.headers:
                headers = self.headers
            await send({'type': 'http.response.start', 'status': 200, 'headers': headers})
            await send({'type': 'http.response.body', 'body': b'', 'more_body': False})
            return
        if self.on_body is not None:
            await self.on_body()
        headers = self.headers or [(b'content-type', b'application/json')]
        await send({'type': 'http.response.start', 'status': 200, 'headers': headers})
        chunks = self.body_chunks or [b'{"ok":true}']
        for idx, chunk in enumerate(chunks):
            await send({
                'type': 'http.response.body',
                'body': chunk,
                'more_body': idx < len(chunks) - 1,
            })


class _ReceiveQueue:
    def __init__(self):
        self.queue = asyncio.Queue()

    async def __call__(self):
        return await self.queue.get()

    def push(self, message):
        self.queue.put_nowait(message)


def _parse_frames(messages):
    records = []
    for message in messages:
        if message.get('type') != 'http.response.body':
            continue
        body = message.get('body', b'')
        if not body:
            continue
        for line in body.splitlines():
            if line:
                records.append(json.loads(line.decode('utf-8')))
    return records


class StreamContractTests(unittest.TestCase):
    def test_accept_is_exact_opt_in(self):
        self.assertFalse(agent_stream.is_ndjson_request(_scope(None)))
        for value in (
            b'*/*', b'application/json', b'application/x-ndjson, application/json',
            b'application/x-ndjson;q=0', b'application/x-ndjson; q=1',
            b'application/x-ndjson; charset=utf-8', b'',
        ):
            with self.subTest(value=value):
                self.assertFalse(agent_stream.is_ndjson_request(_scope(value)))
        self.assertFalse(agent_stream.is_ndjson_request(_scope(
            extra_headers=((b'accept', b'application/x-ndjson'),)
        )))
        for value in (b'application/x-ndjson', b' APPLICATION/X-NDJSON '):
            self.assertTrue(agent_stream.is_ndjson_request(_scope(value)))
        self.assertFalse(agent_stream.is_ndjson_request({
            **_scope(), 'method': 'GET'
        }))
        self.assertFalse(agent_stream.is_ndjson_request({
            **_scope(), 'path': '/api/agent/run/'
        }))

    def test_run_agent_two_argument_call_still_returns_dict(self):
        from types import SimpleNamespace
        app = FastAPI()
        scope = SimpleNamespace(
            principal=Principal('00000000-0000-0000-0000-000000000011',
                                '00000000-0000-0000-0000-000000000001'),
            state={},
            member=Mock(return_value=None),
        )
        conn = Mock()

        def fake_db():
            return nullcontext(conn)

        agent_api.register_agent_api(app, lambda: None, lambda: None)
        endpoint = next(r.endpoint for r in app.routes if getattr(r, 'name', '') == 'run_agent')
        body = {'scope': 'chat', 'prompt': 'hello', 'engine': 'local'}
        with patch.object(agent_api, 'db', fake_db), \
                patch.object(agent_api, '_read_user_settings', return_value=None):
            result = asyncio.run(endpoint(body, {'scope': scope}))
        self.assertIsInstance(result, dict)
        self.assertEqual(result['mode'], 'local_rag')
        self.assertEqual(result['action'], 'ask')

    def test_stream_headers_and_guard_failures(self):
        connections = _patch_boundary_db(self)
        # Preserve security middleware headers, remove placeholder length and enforce stream headers.
        async def turn(progress):
            await progress.astatus('preparing')
            return {'mode': 'local_rag'}

        inner = _RawInner(
            turn_factory=turn,
            gate=lambda snapshot, final=False: None,
            headers=[
                (b'content-type', b'application/x-ndjson; charset=utf-8'),
                (b'cache-control', b'no-store'),
                (b'content-security-policy', b"default-src 'self'"),
                (b'x-content-type-options', b'nosniff'),
                (b'content-length', b'0'),
            ],
        )
        sent = []
        receive = _ReceiveQueue()

        async def send(message):
            sent.append(message)

        asyncio.run(PolicyBoundary(inner)(_scope(), receive, send))
        start = sent[0]
        self.assertEqual(start['status'], 200)
        headers = {k.lower(): v for k, v in start['headers']}
        self.assertEqual(headers[b'content-type'], b'application/x-ndjson; charset=utf-8')
        self.assertEqual(headers[b'cache-control'], b'no-store')
        self.assertEqual(headers[b'x-accel-buffering'], b'no')
        self.assertEqual(headers[b'vary'], b'Accept')
        self.assertEqual(headers[b'content-security-policy'], b"default-src 'self'")
        self.assertEqual(headers[b'x-content-type-options'], b'nosniff')
        self.assertNotIn(b'content-length', headers)
        frames = _parse_frames(sent)
        self.assertEqual(frames[0], {'type': 'status', 'stage': 'preparing'})
        self.assertEqual(frames[-1]['type'], 'done')

        # Dependency (guard) failure stays genuine JSON non-2xx even with stream Accept.
        guard_app = FastAPI()

        def guard():
            raise HTTPException(403, 'CSRF validation failed')

        agent_api.register_agent_api(guard_app, guard, guard)
        guard_app.add_middleware(PolicyBoundary)
        client = TestClient(guard_app)
        self.addCleanup(client.close)
        with patch.object(access, 'db', side_effect=lambda: _VersionConn()):
            res = client.post(
                '/api/agent/run',
                json={'prompt': 'hello'},
                headers={'Accept': 'application/x-ndjson'},
            )
        self.assertEqual(res.status_code, 403)
        self.assertEqual(res.json(), {'detail': 'CSRF validation failed'})
        self.assertTrue(res.headers['content-type'].startswith('application/json'))
        self.assertNotIn('application/x-ndjson', res.headers['content-type'])

    def test_stream_first_frame_precedes_held_provider(self):
        _patch_boundary_db(self)

        async def scenario():
            first_frame = asyncio.Event()
            provider_held = asyncio.Event()
            release = asyncio.Event()
            sent = []
            timestamps = []
            receive = _ReceiveQueue()

            async def turn(progress):
                await progress.astatus('preparing')
                first_frame.set()
                provider_held.set()
                await release.wait()
                return {'mode': 'llm_rag', 'answer': 'x'}

            inner = _RawInner(turn_factory=turn, gate=lambda s, final=False: None)

            async def send(message):
                if message.get('type') == 'http.response.body' and message.get('body'):
                    sent.append(message)
                    timestamps.append(time.monotonic())

            task = asyncio.create_task(PolicyBoundary(inner)(_scope(), receive, send))
            await asyncio.wait_for(provider_held.wait(), 2)
            self.assertTrue(first_frame.is_set())
            self.assertEqual([m['type'] for m in sent if m['type'] == 'http.response.body'], ['http.response.body'])
            self.assertFalse(task.done())
            release_time = time.monotonic()
            self.assertLess(timestamps[0], release_time)
            release.set()
            await asyncio.wait_for(task, 2)
            frames = _parse_frames(sent)
            self.assertEqual(frames[0]['type'], 'status')
            self.assertEqual(frames[-1]['type'], 'done')

        asyncio.run(scenario())

    def test_unmarked_responses_still_use_buffered_gate(self):
        _patch_boundary_db(self)

        async def scenario():
            inner_done = asyncio.Event()
            sent = []

            async def on_body():
                await asyncio.sleep(0.02)
                inner_done.set()

            inner = _RawInner(
                stream=False,
                on_body=on_body,
                body_chunks=[b'{"part":1}', b'{"part":2}'],
            )
            receive = _ReceiveQueue()

            async def send(message):
                # Buffered path must not deliver anything before the inner app completes.
                if message.get('type') == 'http.response.body':
                    self.assertTrue(inner_done.is_set())
                sent.append(message)

            for accept in (b'application/json', b'*/*'):
                inner_done.clear()
                sent.clear()
                scope = _scope(accept)
                await PolicyBoundary(inner)(scope, receive, send)
                self.assertEqual(sent[0]['status'], 200)
                self.assertEqual(sent[1]['body'], b'{"part":1}')
                self.assertEqual(sent[2]['body'], b'{"part":2}')
                # Unmarked requests never receive a boundary capability.
                self.assertNotIn(agent_stream.STREAM_KEY, scope['state'])

            # Marked Accept but a normal JSON response still uses the buffered gate.
            inner_done.clear()
            sent.clear()
            scope = _scope()
            await PolicyBoundary(inner)(scope, receive, send)
            self.assertTrue(inner_done.is_set())
            self.assertEqual(sent[1]['body'], b'{"part":1}')
            self.assertNotIn(agent_stream.STREAM_KEY, scope['state'])

        asyncio.run(scenario())

    def test_stream_slow_send_has_no_open_gate_connection(self):
        _patch_boundary_db(self)

        async def scenario():
            open_conns = 0
            max_open = 0
            send_stalled = asyncio.Event()
            release_send = asyncio.Event()
            sent = []
            receive = _ReceiveQueue()

            def gate(snapshot, final=False):
                nonlocal open_conns, max_open
                open_conns += 1
                max_open = max(max_open, open_conns)
                # A gate decision is short and closes before handoff.
                time.sleep(0.002)
                open_conns -= 1
                return None

            async def turn(progress):
                await progress.astatus('preparing')
                await progress.astatus('choosing')
                return {'mode': 'local_rag'}

            inner = _RawInner(turn_factory=turn, gate=gate)

            async def send(message):
                if message.get('type') == 'http.response.body' and message.get('body'):
                    if b'"choosing"' in message['body']:
                        send_stalled.set()
                        await release_send.wait()
                sent.append(message)

            task = asyncio.create_task(PolicyBoundary(inner)(_scope(), receive, send))
            await asyncio.wait_for(send_stalled.wait(), 2)
            self.assertEqual(open_conns, 0)
            self.assertEqual(max_open, 1)
            # No database transaction/lock may stay open while the client is stalled.
            for _ in range(5):
                await asyncio.sleep(0.01)
                self.assertEqual(open_conns, 0)
            release_send.set()
            await asyncio.wait_for(task, 2)
            self.assertEqual(_parse_frames(sent)[-1]['type'], 'done')

        asyncio.run(scenario())

    def test_stream_gate_timeout_is_safe_and_closes(self):
        _patch_boundary_db(self)

        async def scenario():
            import threading
            closed = threading.Event()
            sent = []
            receive = _ReceiveQueue()

            def gate(snapshot, final=False):
                # Simulate a stalled DB check that still closes its handle later.
                time.sleep(0.2)
                closed.set()
                return None

            async def turn(progress):
                await progress.astatus('preparing')
                return {'mode': 'local_rag'}

            inner = _RawInner(turn_factory=turn, gate=gate)

            async def send(message):
                sent.append(message)

            with patch.object(agent_stream, 'GATE_TIMEOUT_SECONDS', 0.05):
                task = asyncio.create_task(PolicyBoundary(inner)(_scope(), receive, send))
                await asyncio.wait_for(task, 1)
            frames = _parse_frames(sent)
            self.assertEqual(frames[-1], {
                'type': 'error', 'status': 503, 'detail': 'chat_unavailable'
            })
            for _ in range(20):
                if closed.is_set():
                    break
                await asyncio.sleep(0.02)
            self.assertTrue(closed.is_set())

        asyncio.run(scenario())

    def test_disconnect_reaps_tasks(self):
        _patch_boundary_db(self)

        async def scenario():
            started = asyncio.Event()
            cancelled = asyncio.Event()
            sent = []
            receive = _ReceiveQueue()

            async def turn(progress):
                await progress.astatus('preparing')
                started.set()
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError:
                    cancelled.set()
                    raise

            inner = _RawInner(turn_factory=turn, gate=lambda s, final=False: None)

            async def send(message):
                sent.append(message)

            task = asyncio.create_task(PolicyBoundary(inner)(_scope(), receive, send))
            await asyncio.wait_for(started.wait(), 2)
            receive.push({'type': 'http.disconnect'})
            await asyncio.wait_for(task, 2)
            await asyncio.wait_for(cancelled.wait(), 1)
            frames = _parse_frames(sent)
            self.assertTrue(all(frame['type'] != 'done' for frame in frames))
            self.assertFalse(any(frame['type'] == 'error' for frame in frames))

        asyncio.run(scenario())

    def test_stream_heartbeat_precedes_held_provider(self):
        _patch_boundary_db(self)

        async def scenario():
            held = asyncio.Event()
            release = asyncio.Event()
            sent = []
            receive = _ReceiveQueue()

            async def turn(progress):
                await progress.astatus('preparing')
                held.set()
                await release.wait()
                return {'mode': 'local_rag'}

            inner = _RawInner(turn_factory=turn, gate=lambda s, final=False: None)

            async def send(message):
                sent.append(message)

            with patch.object(agent_stream, 'IDLE_RECHECK_SECONDS', 0.01), \
                    patch.object(agent_stream, 'HEARTBEAT_QUIET_SECONDS', 0.03):
                task = asyncio.create_task(PolicyBoundary(inner)(_scope(), receive, send))
                await asyncio.wait_for(held.wait(), 2)
                heartbeat_seen = False
                for _ in range(100):
                    frames = _parse_frames(sent)
                    if any(frame['type'] == 'heartbeat' for frame in frames):
                        heartbeat_seen = True
                        break
                    await asyncio.sleep(0.01)
                self.assertTrue(heartbeat_seen)
                self.assertFalse(release.is_set())
                self.assertFalse(task.done())
                release.set()
                await asyncio.wait_for(task, 2)
            frames = _parse_frames(sent)
            self.assertEqual(frames[0], {'type': 'status', 'stage': 'preparing'})
            self.assertTrue(any(frame['type'] == 'heartbeat' for frame in frames))
            self.assertEqual(frames[-1]['type'], 'done')

        asyncio.run(scenario())

    def test_stream_revocation_denies_queued_frames_and_done(self):
        _patch_boundary_db(self)

        async def scenario():
            sent = []
            receive = _ReceiveQueue()
            calls = []

            def gate(snapshot, final=False):
                calls.append(final)
                if len(calls) == 2 and not final:
                    raise HTTPException(409, 'Source access changed')
                return None

            async def turn(progress):
                await progress.astatus('preparing')
                await progress.astatus('choosing')
                return {'mode': 'llm_rag', 'answer': 'must not leak'}

            inner = _RawInner(turn_factory=turn, gate=gate)

            async def send(message):
                sent.append(message)

            task = asyncio.create_task(PolicyBoundary(inner)(_scope(), receive, send))
            await asyncio.wait_for(task, 2)
            frames = _parse_frames(sent)
            self.assertEqual(frames[0], {'type': 'status', 'stage': 'preparing'})
            self.assertEqual(frames[-1], {
                'type': 'error', 'status': 409, 'detail': 'Source access changed'
            })
            self.assertFalse(any(frame['type'] == 'done' for frame in frames))
            self.assertFalse(any(frame.get('stage') == 'choosing' for frame in frames))
            self.assertFalse(any('must not leak' in json.dumps(frame) for frame in frames))
            self.assertTrue(all(m.get('more_body') is False for m in sent[-1:]))

        asyncio.run(scenario())

    def test_stream_preterminal_frames_strip_secrets_urls_uuids_and_reasoning(self):
        _patch_boundary_db(self)

        async def scenario():
            sent = []
            receive = _ReceiveQueue()
            secret = 'sk-' + 'z' * 32
            uid = '12345678-1234-1234-1234-123456789abc'
            url = 'https://private.invalid/path'
            bad_target = f'{secret} {url} {uid}'

            async def turn(progress):
                await progress.astatus('preparing')
                await asyncio.to_thread(progress.status, 'searching')
                live = await asyncio.to_thread(
                    progress.start, 'search_notes', 'Search notes'
                )
                self.assertIsNotNone(live)
                self.assertIsNone(await asyncio.to_thread(
                    progress.start, 'reasoning', 'Reasoning summary'
                ))
                await asyncio.to_thread(
                    progress.end, live,
                    {'tool': 'search_notes', 'label': 'Search notes',
                     'status': 'done', 'detail': '1 citation(s)',
                     'duration_ms': 17, 'target': bad_target},
                    sources=set(),
                )
                return {'mode': 'local_rag', 'answer': 'ok'}

            inner = _RawInner(turn_factory=turn, gate=lambda s, final=False: None)

            async def send(message):
                sent.append(message)

            task = asyncio.create_task(PolicyBoundary(inner)(_scope(), receive, send))
            await asyncio.wait_for(task, 2)
            events = _parse_frames(sent)
            preterminal = events[:-1]
            raw = '\n'.join(json.dumps(e, ensure_ascii=False) for e in preterminal)
            for forbidden in (secret, url, uid, 'sk-'):
                self.assertNotIn(forbidden, raw)
            starts = [e for e in preterminal if e['type'] == 'step_start']
            ends = [e for e in preterminal if e['type'] == 'step_end']
            self.assertEqual(len(starts), 1)
            self.assertEqual(set(starts[0]), {'type', 'id', 'step'})
            self.assertEqual(starts[0]['step'], {
                'tool': 'search_notes', 'label': 'Search notes',
                'kind': 'search', 'status': 'running', 'detail': '',
            })
            self.assertEqual(len(ends), 1)
            self.assertEqual(ends[0]['id'], starts[0]['id'])
            self.assertEqual(set(ends[0]['step']), {
                'tool', 'label', 'kind', 'status', 'detail', 'duration_ms'
            })
            self.assertNotIn('summary', ends[0]['step'])
            self.assertFalse(any(e['step']['tool'] == 'reasoning' for e in starts + ends))
            self.assertEqual(events[-1]['type'], 'done')

        asyncio.run(scenario())

    def test_safe_error_allowlist_and_bounds(self):
        for exc, expected in (
            (HTTPException(401, 'Login required'), (401, 'Login required')),
            (HTTPException(403, 'Source access revoked'), (403, 'Source access revoked')),
            (HTTPException(409, 'Source access changed'), (409, 'Source access changed')),
            (HTTPException(409, 'Agent settings changed. Please retry.'),
             (409, 'Agent settings changed. Please retry.')),
            (HTTPException(409, 'session_busy'), (409, 'session_busy')),
            (HTTPException(409, 'proposal_stale'), (409, 'proposal_stale')),
            (HTTPException(404, 'Session not found'), (404, 'Session not found')),
            (HTTPException(429, 'Agent busy. Try again later.'),
             (429, 'Agent busy. Try again later.')),
            (HTTPException(503, 'chat_unavailable'), (503, 'chat_unavailable')),
            (HTTPException(504, 'Agent timed out'), (504, 'Agent timed out')),
            (HTTPException(500, 'select * from notes where secret'),
             (500, 'Request failed')),
            (ValueError('secret raw body'), (400, 'Invalid agent request')),
            (RuntimeError('provider raw error'), (503, 'chat_unavailable')),
        ):
            self.assertEqual(agent_stream.safe_error(exc), expected)
        # Serialization keeps compact UTF-8 JSON and exact event schemas.
        encoded = agent_stream.encode_record({
            'type': 'status', 'stage': 'preparing'
        })
        self.assertEqual(encoded, b'{"type":"status","stage":"preparing"}')
        self.assertEqual(agent_stream.MAX_STREAM_BYTES, 4_718_592)
        self.assertEqual(agent_stream.MAX_RESULT_BYTES, 4_194_304)


if __name__ == '__main__':
    unittest.main()
