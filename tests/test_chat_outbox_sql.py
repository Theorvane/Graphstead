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
            self.assertNotIn(b'sk-', sealed)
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
