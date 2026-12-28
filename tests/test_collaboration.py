import json
import asyncio
import pathlib
import random
import subprocess
import time
import unittest
import threading
from unittest.mock import patch

from app.domain.collaboration import MAX_UPDATE, SyncError, decode, encode, frontier, scan
from app.infra.collaboration_codec import run_codec

JS = pathlib.Path(__file__).parent / 'collaboration-js'


def replica(history, changes=(), client=101, **extra):
    result = subprocess.run(['node', str(JS / 'replica.mjs')],
                            input=json.dumps({'history': history, 'changes': changes, 'client': client, **extra}),
                            capture_output=True, text=True, check=True, timeout=10)
    return json.loads(result.stdout)


class SourceAdmission(unittest.TestCase):
    def test_native_integration_rejects_cyclic_dependencies_within_deadline(self):
        # Two source structs claim a closed frontier but depend on each other.
        # The scanner sees all references; native integration must still prove
        # closure rather than silently acknowledging its pending structs.
        raw = bytes([2, 1, 1, 0, 132, 2, 0, 1, 120,
                     1, 2, 0, 132, 1, 0, 1, 121, 0])
        self.assertEqual(scan(raw, {}), {1: 1, 2: 1})
        seed = run_codec({'seed': {'body': 'synthetic', 'title': 'Synthetic'}})
        with self.assertRaises(SyncError):
            run_codec({'history': [seed['state']], 'update': encode(raw)})

    def test_bounded_base64_and_unsigned_wire_fields(self):
        for value in ('!', None, 'A' * (MAX_UPDATE * 2)):
            with self.assertRaises(SyncError):
                decode(value)
        for value in (b'', b'\xff' * 20, b'\x00\x00trailing'):
            with self.assertRaises(SyncError):
                scan(value, {})

    def test_native_seed_preserves_source_bytes(self):
        body = '\ufeff---\r\ntitle: e\u0301\r\n---\r\n😀 [[id:00000000-0000-0000-0000-000000000001|A]]\r\n<custom />\r\n'
        result = run_codec({'seed': {'body': body, 'title': 'Synthetic'}})
        restored = run_codec({'history': [result['state']]})
        self.assertEqual(body.encode(), restored['body'].encode())
        self.assertEqual(frontier(decode(result['vector'])), scan(decode(result['state']), {}))

    def test_malformed_inputs_fail_closed_with_bounded_execution(self):
        randomizer = random.Random(24)
        start = time.monotonic()
        for _ in range(24):
            raw = randomizer.randbytes(randomizer.randrange(1, 128))
            with self.assertRaises(SyncError):
                run_codec({'history': [], 'update': encode(raw)})
        self.assertLess(time.monotonic() - start, 30)


class SocketGateCleanup(unittest.IsolatedAsyncioTestCase):
    async def test_slow_consumer_deadline_closes_exposure_transaction(self):
        from app.collaboration_transport import gated_send
        closed = threading.Event()

        class Connection:
            def close(self):
                closed.set()

        class SlowSocket:
            async def send(self, value):
                await asyncio.Future()

        with patch('app.collaboration_transport.send_gate', return_value=(Connection(), time.monotonic() + 10)):
            with self.assertRaises(TimeoutError):
                await gated_send(SlowSocket(), None, 'synthetic', {})
        self.assertTrue(closed.is_set())

    async def test_cancellation_during_database_wait_releases_late_connection(self):
        from app.collaboration_transport import gated_send
        entered, release, closed = threading.Event(), threading.Event(), threading.Event()

        class Connection:
            def close(self):
                closed.set()

        def gate(*args):
            entered.set()
            release.wait(2)
            return Connection(), time.monotonic() + 10

        with patch('app.collaboration_transport.send_gate', side_effect=gate):
            task = asyncio.create_task(gated_send(None, None, 'synthetic', {}))
            self.assertTrue(await asyncio.to_thread(entered.wait, 1))
            task.cancel()
            release.set()
            with self.assertRaises(asyncio.CancelledError):
                await task
        self.assertTrue(closed.is_set())


@unittest.skipUnless((JS / 'node_modules/yjs').exists(), 'Run npm ci --prefix tests/collaboration-js for cross-language evidence')
class CrossLanguage(unittest.TestCase):
    def setUp(self):
        self.seed = run_codec({'seed': {'body': '\ufeffA😀e\u0301\r\n[[Link]]\r\n', 'title': 'Synthetic'}})

    def apply(self, updates):
        return run_codec({'history': [self.seed['state']], 'update': updates})

    def test_browser_backend_roundtrip_and_clock_units(self):
        peer = replica([self.seed['state']], [{'kind': 'insert', 'index': 4, 'text': 'X'}])
        result = self.apply(peer['update'])
        self.assertEqual(result['body'], peer['body'])
        self.assertEqual(frontier(decode(result['vector'])), frontier(decode(peer['vector'])))
        self.assertEqual(replica([result['state']])['body'], peer['body'])

    def test_concurrent_same_position_reordering_and_duplicate(self):
        a = replica([self.seed['state']], [{'kind': 'insert', 'index': 1, 'text': 'Alice'}], 101)
        b = replica([self.seed['state']], [{'kind': 'insert', 'index': 1, 'text': 'Bob'}], 202)
        left = run_codec({'history': [self.seed['state'], a['update']], 'update': b['update']})
        right = run_codec({'history': [self.seed['state'], b['update']], 'update': a['update']})
        self.assertEqual(left['body'], right['body'])
        self.assertIn('Alice', left['body'])
        self.assertIn('Bob', left['body'])
        duplicate = run_codec({'history': [left['state']], 'update': a['update']})
        self.assertEqual(duplicate['body'], left['body'])
        self.assertFalse(duplicate['changed'])

    def test_missing_struct_prerequisite_rejected_then_full_state_catches_up(self):
        a = replica([self.seed['state']], [{'kind': 'insert', 'index': 1, 'text': 'first'}], 303)
        b = replica([a['state']], [{'kind': 'insert', 'index': 2, 'text': 'second'}], 303)
        with self.assertRaisesRegex(SyncError, 'resync_required'):
            self.apply(b['update'])
        self.assertEqual(self.apply(b['state'])['body'], b['body'])

    def test_delete_only_missing_dependency_is_not_acked_or_lost(self):
        a = replica([self.seed['state']], [{'kind': 'insert', 'index': 0, 'text': 'new'}], 404)
        b = replica([a['state']], [{'kind': 'delete', 'index': 0, 'length': 3}], 404)
        with self.assertRaisesRegex(SyncError, 'resync_required'):
            self.apply(b['update'])
        self.assertEqual(self.apply(b['state'])['body'], self.seed['body'])

    def test_format_map_unknown_roots_and_oversized_source_rejected(self):
        for changes, extra in [([{'kind': 'format', 'index': 1, 'length': 1}], {}),
                               ([], {'map': True}),
                               ([{'kind': 'insert', 'root': 'hidden', 'index': 0, 'text': 'private'}], {}),
                               ([{'kind': 'insert', 'index': 0, 'text': 'x' * 262144}], {})]:
            peer = replica([self.seed['state']], changes, **extra)
            with self.assertRaises(SyncError):
                self.apply(peer['update'])

    def test_checkpoint_keeps_deleted_identifiers_for_old_offline_replica(self):
        a = replica([self.seed['state']], [{'kind': 'delete', 'index': 1, 'length': 1}], 505)
        checkpoint = self.apply(a['update'])
        offline = replica([self.seed['state']], [{'kind': 'insert', 'index': 2, 'text': 'offline'}], 606)
        result = run_codec({'history': [checkpoint['state']], 'update': offline['update']})
        expected = replica([checkpoint['state'], offline['update']])
        self.assertEqual(result['body'], expected['body'])
        self.assertIn('offline', result['body'])

    def test_checkpoint_frontier_is_semantic_across_fresh_native_processes(self):
        updates = [replica([self.seed['state']], [{'kind': 'insert', 'index': 1, 'text': str(i)}], 700 + i)['update']
                   for i in range(4)]
        checkpoint = run_codec({'history': [self.seed['state'], *updates]})
        for _ in range(4):
            restored = run_codec({'history': [checkpoint['state']]})
            self.assertEqual(restored['body'], checkpoint['body'])
            self.assertEqual(frontier(decode(restored['vector'])), frontier(decode(checkpoint['vector'])))
