"""SQL outbox invariants and encrypted envelope contract (disposable PostgreSQL)."""
import hashlib
import json
import os
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

from cryptography.fernet import Fernet
from fastapi import HTTPException

from app import chat_outbox as outbox, chat_store as store
from app.workspace_migration import DEFAULT, OWNER
from test_knowledge_sql import _KnowledgeDatabaseFixture


class _FakeCursor:
    def __init__(self):
        self.statements = []

    def execute(self, sql, args=None):
        self.statements.append((sql, args))


class OutboxUnit(unittest.TestCase):
    def test_request_hash_binds_fields_and_normalizes_uuid(self):
        sid = str(uuid4())
        note = str(uuid4())
        base = {
            'session_id': sid,
            'expected_session_rev': 1,
            'turn_id': str(uuid4()),
            'prompt': 'hello',
            'scope': 'note',
            'note_id': note.upper(),
            'draft_title': 'Title',
            'draft_body': 'Body',
            'engine': 'llm',
            'model': 'm',
            'reasoning_effort': None,
            'expected_config_id': str(uuid4()),
            'lang': 'ko',
        }
        digest = outbox.request_hash(base, sid, 1)
        self.assertEqual(len(digest), 32)
        self.assertEqual(digest, outbox.request_hash({**base, 'turn_id': str(uuid4())}, sid, 1))
        self.assertEqual(digest, outbox.request_hash({**base, 'note_id': note}, sid, 1))
        for field, value in (
            ('prompt', 'hello '),
            ('scope', 'workspace'),
            ('draft_title', 'Title!'),
            ('draft_body', 'Body!'),
            ('model', 'other'),
            ('lang', 'en'),
            ('note_id', str(uuid4())),
            ('expected_config_id', str(uuid4())),
        ):
            changed = {**base, field: value}
            self.assertNotEqual(digest, outbox.request_hash(changed, sid, 1), field)
        omitted = {k: v for k, v in base.items() if k != 'reasoning_effort'}
        self.assertNotEqual(digest, outbox.request_hash(omitted, sid, 1))
        self.assertNotEqual(
            outbox.request_hash({**base, 'reasoning_effort': 'high'}, sid, 1), digest
        )
        # Canonical digests are stable JSON, draft fields are hashed, prompt bytes preserved.
        expected = {
            'v': 1,
            'session_id': sid,
            'expected_session_rev': 1,
            'prompt': 'hello',
            'draft_body': hashlib.sha256(b'Body').hexdigest(),
        }
        manual = outbox.request_hash(
            {'prompt': 'hello', 'draft_body': 'Body'}, sid, 1
        )
        self.assertEqual(
            manual,
            hashlib.sha256(
                json.dumps(expected, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
            ).digest(),
        )
        for bad in (
            {**base, 'history': []},
            {**base, 'extra': 1},
            {**base, 'prompt': 3},
            {**base, 'draft_body': {}},
            {**base, 'note_id': 'bad'},
            {**base, 'expected_session_rev': True},
        ):
            with self.assertRaises(ValueError):
                outbox.request_hash(bad, sid, 1)
        for value in ('bad', 'not-a-uuid'):
            with self.assertRaises(ValueError):
                outbox.TurnKey('bad', DEFAULT, sid, str(uuid4()))

    def test_envelope_roundtrip_fail_closed_and_oversize(self):
        key = outbox.TurnKey(OWNER, DEFAULT, str(uuid4()), str(uuid4()))
        digest = outbox.request_hash({'prompt': 'hello'}, key.sid, 1)
        staged = store._build_pair_payload(
            turn_id=key.tid,
            scope='workspace',
            user_prompt='hello',
            assistant_res={'answer': 'secret sk-' + 'x' * 32, 'action': 'ask'},
            anchor_note_id=None,
            source_ids=[],
            config_id=None,
        )
        staged['expected_rev'] = 1
        ctx = {
            'effective_scope': 'workspace',
            'anchor_note_id': None,
            'config_id': None,
            'desktop': False,
            'lang': 'ko',
            'model': None,
            'reasoning_effort': None,
            'sources': [],
            'graph_seed_id': None,
            'graph_frozen_ids': None,
            'expected_session_rev': 1,
        }
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop('CHAT_OUTBOX_KEY', None)
            with self.assertRaises(outbox.OutboxUnavailable):
                outbox.seal_turn(key, digest, staged, {'answer': 'ok'}, ctx)
        with patch.dict(os.environ, CHAT_OUTBOX_KEY=Fernet.generate_key().decode()):
            sealed = outbox.seal_turn(
                key,
                digest,
                staged,
                {'answer': 'secret sk-' + 'x' * 32, 'action': 'ask'},
                ctx,
            )
            self.assertNotIn(b'secret', sealed)
            self.assertNotIn(b'sk-' + b'x' * 32, sealed)
            payload = outbox.open_turn(key, digest, sealed)
            self.assertEqual(payload['turn_id'], key.tid)
            self.assertEqual(payload['expected_rev'], 1)
            self.assertNotIn('sk-', payload['answer'])
            with self.assertRaises(outbox.OutboxCorrupt):
                outbox.open_turn(key, b'\x00' * 32, sealed)
            with self.assertRaises(outbox.OutboxCorrupt):
                outbox.open_turn(key, digest, sealed[:-1] + bytes([sealed[-1] ^ 1]))
            with self.assertRaises(HTTPException) as too_large:
                outbox.seal_turn(
                    key,
                    digest,
                    staged,
                    {'answer': 'x' * 300000, 'action': 'ask'},
                    ctx,
                )
            self.assertEqual(too_large.exception.status_code, 413)

    def test_safe_steps_round_trip(self):
        from app import agent_tools
        extras = {'hybrid_search', 'graph_neighbors', 'link_matcher', 'llm_synthesis',
                  'tools_fallback', 'llm_fallback', 'reasoning', 'unknown_tool', 'tool_error'}
        self.assertEqual(outbox.KNOWN_TOOL_NAMES, set(agent_tools.ALL_TOOL_NAMES) | extras)
        self.assertEqual(outbox.STEP_KINDS, {
            'search', 'read', 'list', 'tree', 'graph', 'collection', 'tasks',
            'propose', 'reasoning', 'synth', 'fallback', 'error',
        })
        uid = '00000000-0000-0000-0000-000000000001'
        raw = [
            {'tool': 'search_notes', 'label': '문서 검색', 'status': 'done', 'detail': '2',
             'kind': 'read', 'target': '2026', 'duration_ms': 38, 'partial': True,
             'nested': {'bad': 'x'}, 'args': {'secret': 'x'}},
            {'tool': 'legacy_tool', 'label': 'Old', 'status': 'done', 'detail': 'ok'},
            {'tool': 'read_note', 'label': '문서 읽기', 'status': 'done', 'detail': 'v2',
             'target': '2026-12-28 (v2)', 'duration_ms': 0},
            {'tool': 'read_note', 'label': 'Bad target', 'status': 'done', 'detail': 'v2',
             'target': '2026-12-28'},
            {'tool': 'search_notes', 'label': 'Bad', 'status': 'done', 'detail': '1',
             'target': 'https://example.invalid/private'},
            {'tool': 'create_page', 'label': 'Create', 'status': 'done', 'detail': 'review required',
             'target': 'Private title'},
            {'tool': 'get_page_tree', 'label': 'Tree', 'status': 'done', 'detail': '1',
             'target': 'Private Folder'},
            {'tool': 'search_notes', 'label': 'Failed', 'status': 'error', 'detail': 'request',
             'target': '2026'},
            {'tool': 'reasoning', 'label': 'Reasoning', 'status': 'done', 'detail': '',
             'summary': 'Compared note dates and titles.'},
            {'tool': 'reasoning', 'label': 'Adjacent', 'status': 'done', 'detail': '',
             'summary': 'Adjacent summary is collapsed.'},
            {'tool': 'search_notes', 'label': 'Fake', 'status': 'done', 'detail': '1',
             'summary': 'Fake reasoning'},
            {'tool': 'reasoning', 'label': 'Unsafe', 'status': 'done', 'detail': '',
             'summary': 'sk-' + 'x' * 32},
            {'tool': 'search_notes', 'label': 'Durations', 'status': 'done', 'detail': '1',
             'duration_ms': True},
            {'tool': 'search_notes', 'label': 'Durations', 'status': 'done', 'detail': '1',
             'duration_ms': -1},
            {'tool': 'search_notes', 'label': 'Durations', 'status': 'done', 'detail': '1',
             'duration_ms': 120001},
            {'tool': 'search_notes', 'label': 'Durations', 'status': 'done', 'detail': '1',
             'duration_ms': 12.5},
            {'tool': 'reasoning', 'label': 'Second round', 'status': 'done', 'detail': '',
             'summary': 'Another round summary.'},
            {'tool': 'search_notes', 'label': 'Bad', 'status': 'pending', 'detail': ''},
            {'tool': 5, 'label': 'x', 'status': 'done', 'detail': ''},
            {'tool': 'search_notes', 'label': 5, 'status': 'done', 'detail': ''},
            {'tool': 'search_notes', 'label': 'x', 'status': 'done', 'detail': {}},
            {'tool': 'search_notes', 'label': 'x', 'status': 'done', 'detail': 'ok', 'partial': False},
        ]
        rows = outbox.sanitize_steps(raw)
        self.assertEqual(rows, outbox.sanitize_steps(rows))
        allowed = {'tool', 'label', 'status', 'detail', 'kind', 'target', 'duration_ms', 'summary', 'partial'}
        for row in rows:
            self.assertTrue(set(row).issubset(allowed))
            self.assertTrue(row['status'] in ('done', 'running', 'error'))
            self.assertLessEqual(len(row['tool']), 48)
            self.assertLessEqual(len(row['label']), 80)
            self.assertLessEqual(len(row['detail']), 120)
            self.assertNotIn(uid, json.dumps(row))
            self.assertNotIn('nested', json.dumps(row))
        first = rows[0]
        self.assertEqual(first, {
            'tool': 'search_notes', 'label': '문서 검색', 'status': 'done', 'detail': '2',
            'kind': 'search', 'target': '2026', 'duration_ms': 38, 'partial': True,
        })
        self.assertEqual(rows[1]['tool'], 'unknown_tool')
        self.assertEqual(rows[1]['kind'], 'error')
        read_ok = next(r for r in rows if r['tool'] == 'read_note' and r.get('target'))
        self.assertEqual(read_ok['target'], '2026-12-28 (v2)')
        self.assertEqual(read_ok['duration_ms'], 0)
        self.assertFalse(any(r.get('target') == '2026-12-28' for r in rows if r['tool'] == 'read_note'))
        self.assertFalse(any(r.get('target', '').startswith('https') for r in rows))
        self.assertFalse(any(r.get('target') and r['tool'] in ('create_page', 'get_page_tree') for r in rows))
        self.assertFalse(any(r.get('target') for r in rows if r['status'] != 'done'))
        summary_rows = [r for r in rows if r['tool'] == 'reasoning']
        self.assertEqual([r.get('summary') for r in summary_rows],
                         ['Compared note dates and titles.', None, 'Another round summary.'])
        self.assertNotIn('Adjacent summary is collapsed.', json.dumps(rows))
        self.assertFalse(any('summary' in r for r in rows if r['tool'] != 'reasoning'))
        self.assertFalse(any(r.get('duration_ms') in (True, -1, 120001, 12.5) for r in rows))
        self.assertFalse(any(r['status'] == 'pending' for r in rows))
        self.assertTrue(all('duration_ms' not in r for r in rows if r['label'] == 'Durations'))
        self.assertFalse(any(r.get('partial') is False for r in rows))
        self.assertFalse(any(r['tool'] == 'reasoning' and r.get('summary') is None for r in rows[:1]))
        # Redaction happens before truncation, controls/bidi/newlines/URLs/opaque values removed.
        secret = 'sk-' + 'y' * 32
        nasty = [
            {'tool': 'search_notes', 'label': 'bad\nlabel\u202e' + 'x' * 200,
             'status': 'done', 'detail': 'a' * 110 + ' ' + secret + ' tail ' + uid,
             'target': '2026\n' + secret},
            {'tool': 'search_notes', 'label': '한' * 200, 'status': 'done',
             'detail': '😀' * 200, 'duration_ms': 120000},
            {'tool': 'reasoning', 'label': 'R', 'status': 'done', 'detail': '',
             'summary': 'safe words ' * 40},
        ]
        cleaned = outbox.sanitize_steps(nasty)
        encoded = json.dumps(cleaned, ensure_ascii=False)
        self.assertNotIn(secret, encoded)
        self.assertNotIn(uid, encoded)
        self.assertNotIn('\n', encoded)
        self.assertNotIn('\u202e', encoded)
        self.assertLessEqual(len(cleaned[0]['label']), 80)
        self.assertLessEqual(len(cleaned[0]['detail']), 120)
        self.assertNotIn('target', cleaned[0])
        self.assertLessEqual(len(cleaned[1]['label']), 80)
        self.assertLessEqual(len(cleaned[1]['detail']), 120)
        self.assertEqual(cleaned[1]['duration_ms'], 120000)
        self.assertLessEqual(len(cleaned[2]['summary']), 160)
        # Optional summaries stripped before targets then rows to respect the 12,288-byte cap.
        many = []
        for i in range(16):
            many.append({'tool': 'search_notes', 'label': '검색' * 25, 'status': 'done',
                         'detail': '가' * 100, 'target': 'q' * 70, 'duration_ms': i})
        many.append({'tool': 'reasoning', 'label': 'R', 'status': 'done', 'detail': '', 'summary': 's' * 160})
        many.append({'tool': 'list_notes', 'label': '목록' * 30, 'status': 'done', 'detail': '나' * 100,
                     'target': 'q' * 70})
        many.append({'tool': 'llm_synthesis', 'label': '합성' * 30, 'status': 'done', 'detail': '다' * 100,
                     'duration_ms': 5})
        many.append({'tool': 'llm_fallback', 'label': '폴백', 'status': 'error', 'detail': 'provider'})
        many.extend([{'tool': 'search_notes', 'label': 'x', 'status': 'done', 'detail': '1'}] * 30)
        pruned = outbox.sanitize_steps(many)
        self.assertLessEqual(len(pruned), 32)
        self.assertLessEqual(len(json.dumps(pruned, ensure_ascii=False, separators=(',', ':')).encode('utf-8')), 12288)
        concrete = [r for r in pruned if r['tool'] not in outbox.KNOWN_TOOL_NAMES - outbox._CONCRETE_TOOLS]
        self.assertLessEqual(len(concrete), 16)
        self.assertTrue(any(r['tool'] == 'tool_error' for r in pruned))
        self.assertEqual(sum(1 for r in pruned if r['tool'] == 'tool_error'), 1)
        self.assertEqual(pruned[-1]['tool'], 'llm_fallback')
        self.assertTrue(any(r['tool'] == 'reasoning' for r in many))  # input had optional summaries
        # Result sanitizer validates list, routes steps, and disables replacement for partial results.
        with self.assertRaises(outbox.OutboxDataError):
            outbox.sanitize_result({'steps': 'bad'})
        result = outbox.sanitize_result({
            'answer': 'ok', 'action': 'ask', 'mode': 'llm_rag', 'source_truncated': True,
            'replace_allowed': True, 'steps': [
                {'tool': 'search_notes', 'label': 'Search', 'status': 'done', 'detail': secret,
                 'nested': {'x': 1}},
            ],
        })
        self.assertEqual(result['steps'][0]['detail'], '[REDACTED]')
        self.assertFalse(result['replace_allowed'])
        # Message JSON path sanitizes nested response.steps without accepting arbitrary nested keys.
        msg = {
            'id': 'm', 'turn_id': '00000000-0000-0000-0000-000000000002', 'role': 'assistant',
            'content': 'hello', 'source_ids': [], 'created_at': 'now',
            'response': {'action': 'ask', 'steps': [
                {'tool': 'search_notes', 'label': 'Search', 'status': 'done', 'detail': secret,
                 'nested': {'x': 1}},
            ]},
        }
        cleaned_json = outbox._scrub_message_json(
            json.dumps(msg), outbox.TurnKey(uid, '00000000-0000-0000-0000-000000000003',
                                            '00000000-0000-0000-0000-000000000004',
                                            '00000000-0000-0000-0000-000000000002'),
            set(),
        )
        parsed = json.loads(cleaned_json)
        self.assertEqual(parsed['response']['steps'][0]['detail'], '[REDACTED]')
        self.assertNotIn('nested', cleaned_json)
        self.assertNotIn(secret, cleaned_json)
        msg['response']['steps'] = 'bad'
        with self.assertRaises(outbox.OutboxDataError):
            outbox._scrub_message_json(
                json.dumps(msg), outbox.TurnKey(uid, '00000000-0000-0000-0000-000000000003',
                                                '00000000-0000-0000-0000-000000000004',
                                                '00000000-0000-0000-0000-000000000002'),
                set(),
            )

    def test_sealed_steps_are_sanitized_and_idempotent(self):
        key = outbox.TurnKey(OWNER, DEFAULT, str(uuid4()), str(uuid4()))
        digest = outbox.request_hash({'prompt': 'hello'}, key.sid, 1)
        staged = store._build_pair_payload(
            turn_id=key.tid, scope='workspace', user_prompt='hello',
            assistant_res={'answer': 'ok', 'action': 'ask'}, anchor_note_id=None,
            source_ids=[], config_id=None,
        )
        staged['expected_rev'] = 1
        ctx = {
            'effective_scope': 'workspace', 'anchor_note_id': None, 'config_id': None,
            'desktop': False, 'lang': 'ko', 'model': None, 'reasoning_effort': None,
            'sources': [], 'graph_seed_id': None, 'graph_frozen_ids': None,
            'expected_session_rev': 1,
        }
        secret = 'sk-' + 'q' * 32
        result = {
            'answer': 'ok', 'action': 'ask',
            'steps': [
                {'tool': 'search_notes', 'label': 'Search', 'status': 'done', 'detail': secret,
                 'args': {'query': 'private'}},
                {'tool': 'llm_synthesis', 'label': 'LLM synthesis', 'status': 'done', 'detail': 'ok',
                 'duration_ms': 3},
            ],
        }
        with patch.dict(os.environ, CHAT_OUTBOX_KEY=Fernet.generate_key().decode()):
            sealed = outbox.seal_turn(key, digest, staged, result, ctx)
            payload = outbox.open_turn(key, digest, sealed)
        self.assertEqual(payload['steps'], outbox.sanitize_steps(result['steps']))
        self.assertNotIn('private', json.dumps(payload))
        self.assertNotIn(secret, json.dumps(payload))
        # Staged JSON response.steps also normalized and pair bytes recomputed.
        parsed_asst = json.loads(payload['asst_json'])
        self.assertEqual(parsed_asst['response']['steps'], [])
        self.assertEqual(payload['pair_bytes'],
                         len(payload['user_json'].encode()) + len(payload['asst_json'].encode()))
        self.assertEqual(outbox.OUTBOX_VERSION, 1)
        self.assertIn('steps', outbox.RESULT_FIELDS)

    def test_steps_scrub_full_values_and_project_legacy_details(self):
        secret = 'sk-' + 'q' * 28
        prefix = ('a' * 23 + ' ' + 'b' * 23 + ' ' + 'c' * 23)[:70]
        long_target = prefix + ' ' + secret
        hangul = '한글https://example.invalid'
        rows = outbox.sanitize_steps([
            {'tool': 'search_notes', 'label': 'Search', 'status': 'done',
             'detail': '1', 'target': long_target},
            {'tool': 'search_notes', 'label': 'Search', 'status': 'done',
             'detail': '1', 'target': hangul},
            {'tool': 'search_notes', 'label': 'Search', 'status': 'done',
             'detail': hangul},
            {'tool': 'reasoning', 'label': 'R', 'status': 'done', 'detail': '',
             'summary': hangul},
            {'tool': 'tool_error', 'label': 'Note', 'status': 'error',
             'detail': 'Private arbitrary legacy prose that must not be carried'},
            {'tool': 'read_note', 'label': 'Read', 'status': 'done', 'detail': 'v4',
             'target': 'word ' * 20 + '(v4)'},
        ])
        encoded = json.dumps(rows, ensure_ascii=False)
        self.assertNotIn(secret, encoded)
        self.assertNotIn('sk-', encoded)
        self.assertNotIn('example.invalid', encoded)
        self.assertNotIn('Private arbitrary legacy prose', encoded)
        self.assertNotIn('target', rows[0])
        self.assertNotIn('target', rows[1])
        self.assertEqual(rows[2]['detail'], '')
        self.assertNotIn('summary', rows[3])
        self.assertEqual(rows[4]['detail'], '')
        self.assertTrue(rows[5]['target'].endswith(' (v4)'))
        self.assertLessEqual(len(rows[5]['target']), 80)
        self.assertEqual(rows, outbox.sanitize_steps(rows))

    def test_set_limits_integer_and_timeout(self):
        cur = _FakeCursor()
        outbox.set_limits(cur, time.monotonic() + 10)
        self.assertEqual(cur.statements[0][0], "SET LOCAL lock_timeout = '3000ms'")
        self.assertEqual(cur.statements[1][0], "SET LOCAL statement_timeout = '4000ms'")
        cur = _FakeCursor()
        outbox.set_limits(cur, time.monotonic() + 1.5)
        self.assertIn("lock_timeout = '", cur.statements[0][0])
        self.assertTrue(cur.statements[0][0].endswith("ms'"))
        with self.assertRaises(TimeoutError):
            outbox.set_limits(cur, time.monotonic() - 0.001)


@unittest.skipUnless(os.getenv('GRAPHSTEAD_TEST_POSTGRES') == '1', 'isolated PostgreSQL fixture requires explicit opt-in')
class OutboxSQL(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        self.patches.enter_context(patch.dict(os.environ, CHAT_OUTBOX_KEY=Fernet.generate_key().decode()))

    def test_turn_lifecycle_lookup_settle_delete_and_prune_limit(self):
        uid, wid = str(OWNER), str(DEFAULT)
        sid = str(uuid4())
        tid = str(uuid4())
        key = outbox.TurnKey(uid, wid, sid, tid)
        digest = outbox.request_hash({'prompt': 'hello'}, sid, 1)
        sealed = b'sealed-payload'
        with self.db() as c:
            row = outbox.insert_or_load(c, key, 1, digest, sealed)
            self.assertIs(row.get('_inserted'), True)
            self.assertEqual(row['status'], 'pending_projection')
            self.assertEqual(row['committed_rev'], 2)
            self.assertEqual(row['expected_rev'], 1)
            by_id, by_rev = outbox.lookup(c, key, 1)
            self.assertEqual(str(by_id['turn_id']), tid)
            self.assertEqual(str(by_rev['turn_id']), tid)
            again = outbox.insert_or_load(c, key, 1, digest, b'other-payload')
            self.assertEqual(str(again['turn_id']), tid)
            self.assertEqual(bytes(again['payload']), sealed)
            self.assertNotIn('_inserted', again)
            self.assertIsNone(again.get('_inserted'))
            wrong = outbox.insert_or_load(c, key, 1, b'\x01' * 32, b'other-payload')
            self.assertEqual(bytes(wrong['request_hash']), digest)
            self.assertFalse(outbox.settle(c, key, b'\x02' * 32))
            self.assertTrue(outbox.settle(c, key, digest))
            self.assertTrue(outbox.settle(c, key, digest))
            settled = outbox.lookup(c, key, 1)[0]
            self.assertEqual(settled['status'], 'projected')
            self.assertIsNotNone(settled['settled_at'])
            outbox.mark_deleted(c, uid, wid, sid)
            deleted = outbox.lookup(c, key, 1)[0]
            self.assertEqual(deleted['status'], 'deleted')
            self.assertIsNone(deleted['payload'])
            self.assertTrue(outbox.has_deletion_marker(c, uid, wid, sid))
            new_key = outbox.TurnKey(uid, wid, sid, str(uuid4()))
            self.assertIsNone(outbox.insert_or_load(c, new_key, 2, b'\x03' * 32, b'x'))
        # Expired settled rows are pruned in bounded batches.
        old_sid = str(uuid4())
        with self.db() as c:
            for index in range(70):
                c.execute(
                    """INSERT INTO chat_turn_commits(
                         turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                         created_at,request_hash,payload,status,settled_at)
                       VALUES(%s,%s,%s,%s,%s,%s,clock_timestamp()-interval '40 days',NULL,NULL,'legacy',clock_timestamp()-interval '40 days')""",
                    (str(uuid4()), uid, wid, old_sid, index + 1, index + 2),
                )
            self.assertEqual(outbox.prune(c, 64), 64)
            left = c.execute(
                'SELECT count(*) AS n FROM chat_turn_commits WHERE session_id=%s', (old_sid,)
            ).fetchone()['n']
            self.assertEqual(left, 6)
            self.assertEqual(outbox.prune(c, 64), 6)


    def test_mark_deleted_cancels_pending_proposals_and_erases_payload(self):
        uid, wid = str(OWNER), str(DEFAULT)
        sid, tid = str(uuid4()), str(uuid4())
        key = outbox.TurnKey(uid, wid, sid, tid)
        digest = outbox.request_hash({'prompt': 'proposal'}, sid, 1)
        with self.db() as c:
            row = outbox.insert_or_load(c, key, 1, digest, b'sealed-turn')
            self.assertIs(row.get('_inserted'), True)
            now = c.execute('SELECT clock_timestamp() AS now').fetchone()['now']
            c.execute(
                """INSERT INTO agent_action_proposals(
                     proposal_id,user_id,workspace_id,session_id,turn_id,
                     status,payload,created_at,expires_at)
                   VALUES(%s,%s,%s,%s,%s,'pending',%s,%s,%s+interval '15 minutes')""",
                (str(uuid4()), uid, wid, sid, tid, b'sealed-proposal', now, now),
            )
            outbox.mark_deleted(c, uid, wid, sid)
            prop = c.execute(
                'SELECT status,payload,decided_at FROM agent_action_proposals WHERE session_id=%s',
                (sid,),
            ).fetchone()
            self.assertEqual(prop['status'], 'cancelled')
            self.assertIsNone(prop['payload'])
            self.assertIsNotNone(prop['decided_at'])
            deleted = outbox.lookup(c, key, 1)[0]
            self.assertEqual(deleted['status'], 'deleted')
            self.assertIsNone(deleted['payload'])


if __name__ == '__main__':
    unittest.main()
