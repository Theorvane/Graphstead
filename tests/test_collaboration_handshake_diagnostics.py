import asyncio
import json
import unittest
from unittest.mock import patch

from fastapi import FastAPI

from app import collaboration_transport as transport
from app.domain.collaboration import PROTOCOL, SyncError
from collaboration_handshake_diagnostics import CASES, HandshakeObservation, UnexpectedFrame

WORKSPACE = '00000000-0000-4000-8000-000000000001'
NOTE = '00000000-0000-4000-8000-000000000002'
EPOCH = '00000000-0000-4000-8000-000000000003'
OTHER = '00000000-0000-4000-8000-000000000004'
ORIGIN = 'https://127.0.0.1'


class HandshakeDiagnostics(unittest.IsolatedAsyncioTestCase):
    async def run_case(self, case, *, reserve_error=None):
        app = FastAPI()
        transport.install(app, ORIGIN, lambda: None, lambda: None)
        headers = {'origin': ORIGIN, 'host': '127.0.0.1', 'cookie': '__Host-wiki=synthetic-private-token'}
        if case == 'origin':
            headers['origin'] = 'https://foreign.invalid'
        if case == 'host':
            headers['host'] = 'foreign.invalid'
        if case == 'missing-origin':
            del headers['origin']
        workspace = OTHER if case == 'workspace' else WORKSPACE
        scope = {'type': 'websocket', 'asgi': {'version': '3.0'}, 'scheme': 'wss',
                 'path': f'/api/collaboration/{workspace}/{NOTE}/ws', 'query_string': b'',
                 'headers': [(k.encode(), v.encode()) for k, v in headers.items()],
                 'subprotocols': [] if case == 'missing-protocol' else [PROTOCOL],
                 'client': ('127.0.0.1', 1234), 'server': ('127.0.0.1', 443)}
        hello = {'type': 'hello', 'protocol': 1, 'epoch': OTHER if case == 'epoch' else EPOCH,
                 'csrf': 'wrong-synthetic-csrf' if case == 'csrf' else 'synthetic-csrf'}
        incoming = asyncio.Queue()
        incoming.put_nowait({'type': 'websocket.connect'})
        incoming.put_nowait({'type': 'websocket.receive', 'text': json.dumps(hello)})
        sent = []
        async def send(message):
            sent.append(message['type'])
        def session(cookie, wid, csrf):
            if csrf != 'synthetic-csrf':
                raise SyncError('unauthorized')
            return object()
        def reserve(auth, nid, epoch, lease):
            raise SyncError(reserve_error or ('epoch_changed' if case == 'epoch' else 'unauthorized'))
        async def error_send(socket, auth, nid, value):
            await socket.send({'type': 'websocket.send', 'text': json.dumps(value)})
        observer = HandshakeObservation(case)
        before = transport.pending_connections
        with patch.object(transport, 'enabled', return_value=True), \
                patch.object(transport, 'session_scope', side_effect=session) as session_mock, \
                patch.object(transport.store, 'reserve', side_effect=reserve) as reserve_mock, \
                patch.object(transport.store, 'release') as release, \
                patch.object(transport.store, 'snapshot') as snapshot, \
                patch.object(transport, 'gated_send', side_effect=error_send):
            receipt = await observer.run(app, scope, incoming.get, send)
        self.assertEqual(transport.pending_connections, before)
        snapshot.assert_not_called()
        preaccept = case in ('origin', 'host', 'missing-origin', 'missing-protocol')
        self.assertEqual(receipt['outcome'], 'pre-accept-rejection' if preaccept else 'post-accept-denial')
        expected_error = ['epoch_changed'] if case == 'epoch' else ['unauthorized'] if case == 'workspace' else []
        self.assertEqual([e['code'] for e in receipt['events'] if e['event'] == 'error'], expected_error)
        self.assertEqual(sent, ([] if preaccept else ['websocket.accept'])
                         + (['websocket.send'] if expected_error else []) + ['websocket.close'])
        self.assertEqual([e['event'] for e in receipt['events']], ['start']
                         + ([] if preaccept else ['accept']) + (['error'] if expected_error else []) + ['close', 'end'])
        self.assertEqual([e['code'] for e in receipt['events'] if e['event'] == 'close'], [1008])
        self.assertEqual(any(e['event'] == 'accept' for e in receipt['events']), not preaccept)
        self.assertEqual(session_mock.call_count, 0 if preaccept else 1)
        self.assertEqual(reserve_mock.call_count, 1 if case in ('workspace', 'epoch') else 0)
        self.assertEqual(release.call_count, reserve_mock.call_count)
        encoded = json.dumps(receipt)
        for secret in ('synthetic-private-token', 'synthetic-csrf', WORKSPACE, NOTE, EPOCH, OTHER, 'cookie', 'headers'):
            self.assertNotIn(secret, encoded)
        self.assertTrue(all(e['elapsed_ms'] <= 1000 for e in receipt['events']))
        self.assertEqual([e['elapsed_ms'] for e in receipt['events']], sorted(e['elapsed_ms'] for e in receipt['events']))

    async def test_all_seven_labelled_negative_cases(self):
        for case in CASES:
            with self.subTest(case=case):
                await self.run_case(case)

    async def test_epoch_contract_rejects_unauthorized_mutation(self):
        # Same route/observer/assertions as the positive epoch diagnostic test:
        # an otherwise valid denial with the wrong fixed code must fail it.
        with self.assertRaisesRegex(AssertionError, 'epoch_changed'):
            await self.run_case('epoch', reserve_error='unauthorized')

    async def test_timeout_is_inconclusive_and_not_retried(self):
        calls = 0
        async def stall(scope, receive, send):
            nonlocal calls
            calls += 1
            await asyncio.Event().wait()
        receipt = await HandshakeObservation('origin').run(stall, {}, None, None, timeout=.02)
        self.assertEqual(receipt['outcome'], 'timeout-inconclusive')
        self.assertEqual(calls, 1)

    async def test_unexpected_frames_fail_without_payload_retention(self):
        for value in ({'type': 'snapshot', 'data': 'private-source'}, {'type': 'ready'},
                      {'type': 'error', 'code': 'private-source'}):
            observer = HandshakeObservation('csrf')
            async def bad_app(scope, receive, send):
                # Even if an adapter catches observer failure, the final flag
                # prevents its subsequent close from becoming a passing denial.
                try:
                    await send({'type': 'websocket.send', 'text': json.dumps(value)})
                except UnexpectedFrame:
                    await send({'type': 'websocket.close', 'code': 1011})
            async def discard(message):
                pass
            with self.assertRaises(UnexpectedFrame):
                await observer.run(bad_app, {}, None, discard)
            self.assertNotIn('private-source', json.dumps(observer.events))

    def test_case_and_deadline_validation(self):
        with self.assertRaises(ValueError):
            HandshakeObservation('private-arbitrary-label')

    async def test_invalid_deadline_never_starts_app(self):
        async def never(scope, receive, send):
            self.fail('invalid deadline started application')
        for deadline in (0, -1, 11):
            with self.assertRaises(ValueError):
                await HandshakeObservation('host').run(never, {}, None, None, timeout=deadline)
