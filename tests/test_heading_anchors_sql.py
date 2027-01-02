"""Disposable PostgreSQL coverage for heading anchors (migration 46, lineage, API)."""
import hashlib
import io
import os
import unittest
import uuid
from unittest.mock import patch

import psycopg
from botocore.exceptions import ClientError
from psycopg.rows import dict_row
from fastapi.testclient import TestClient

from app import heading_anchor_store, heading_anchors_api, store, version_api
from app.migrations import migrate
from app.workspace_migration import DEFAULT, OWNER
from test_collections_sql import DatabaseSQLFixture
from test_knowledge_sql import SQLFixture


class ClosingSQLFixture(SQLFixture):
    def close(self):
        self.connection.close()

    def __exit__(self, *args):
        try:
            return self.connection.__exit__(*args)
        finally:
            self.connection.close()


class HeadingFakeS3:
    def __init__(self, objects):
        self.objects = objects

    def put_object(self, **kw):
        self.objects[kw['Key']] = kw['Body']
        return {}

    def delete_object(self, **kw):
        self.objects.pop(kw['Key'], None)
        return {}

    def get_object(self, **kw):
        key = kw.get('Key')
        if key not in self.objects:
            raise ClientError(
                {'Error': {'Code': 'NoSuchKey'},
                 'ResponseMetadata': {'HTTPStatusCode': 404}},
                'GetObject',
            )
        data = self.objects[key]
        return {'Body': io.BytesIO(data), 'ContentLength': len(data)}


class ShortObjectStream:
    def __init__(self, data, limit=4):
        self.data = data
        self.limit = limit
        self.closed = False

    def read(self, size=-1):
        if size is None or size < 0:
            return self.data[:self.limit]
        return self.data[:min(size, self.limit)]

    def close(self):
        self.closed = True


class HeadingAnchorSQL(DatabaseSQLFixture):
    def db(self):
        return ClosingSQLFixture(psycopg.connect(
            host=str(self.socket), port=15439, dbname='postgres',
            options=f'-c search_path={self.schema},public -c lock_timeout=5000 '
                    '-c statement_timeout=60000',
            row_factory=dict_row,
        ))

    def setUp(self):
        super().setUp()
        self.fake_s3 = HeadingFakeS3(self.objects)
        self.patches.enter_context(patch.object(store, 's3', return_value=self.fake_s3))
        self.patches.enter_context(patch.object(version_api, 's3', return_value=self.fake_s3))
        for module in (heading_anchor_store, heading_anchors_api, version_api):
            self.patches.enter_context(patch.object(module, 'db', self.db))
        self.patches.enter_context(patch.dict(
            os.environ, {'HEADING_ANCHORS_ENABLED': '1'}, clear=False,
        ))
        self.origin = self.main.ORIGIN
        self.api = TestClient(self.main.app, base_url=self.origin)
        self.addCleanup(self.api.close)
        self.sessions = {}
        for uid in (
            OWNER, self.editor_uid, self.viewer_uid,
            self.nonmember_uid, self.foreign_uid,
        ):
            token = f'tok-{uuid.uuid4().hex}'
            csrf = f'csrf-{uuid.uuid4().hex}'
            with self.db() as c:
                c.execute(
                    'INSERT INTO sessions(token,csrf,expires,user_id) '
                    "VALUES(%s,%s,now()+interval '1 day',%s)",
                    (hashlib.sha256(token.encode()).hexdigest(), csrf, uid),
                )
            self.sessions[uid] = (token, csrf)

    # ---- helpers ------------------------------------------------------
    def http(self, uid, method, path, body=None, *, csrf=True, workspace=None,
             headers=None, raw=None):
        token, csrf_token = self.sessions[uid]
        h = dict(headers or {})
        if method != 'GET' and csrf:
            h.setdefault('origin', self.origin)
            h.setdefault('x-csrf', csrf_token)
        if workspace is not None:
            h['x-workspace-id'] = workspace
        kwargs = {'headers': h, 'cookies': {'__Host-wiki': token}}
        if raw is not None:
            kwargs['content'] = raw
        elif body is not None:
            kwargs['json'] = body
        return self.api.request(method, path, **kwargs)

    def unique_title(self, prefix='Heading Note'):
        return f'{prefix} {uuid.uuid4().hex[:10]}'

    def save_note(self, body, *, title=None, nid=None, expected=None, deleted=False,
                  workspace_id=DEFAULT, uid_scope=None):
        title = title or self.unique_title()
        scope = uid_scope or self.scope
        if workspace_id != DEFAULT:
            from app.access import AccessScope
            from app.domain.access import Principal
            scope = AccessScope(Principal(self.foreign_uid, workspace_id))
        return store.save(
            title, body, nid, expected, deleted=deleted, scope=scope,
        )

    def rev(self, nid):
        with self.db() as c:
            return int(c.execute('SELECT rev FROM notes WHERE id=%s', (nid,)).fetchone()['rev'])

    def title(self, nid):
        with self.db() as c:
            return c.execute('SELECT title FROM notes WHERE id=%s', (nid,)).fetchone()['title']

    def update_note(self, nid, body, *, deleted=False):
        return self.save_note(
            body, title=self.title(nid), nid=nid, expected=self.rev(nid),
            deleted=deleted,
        )

    def get_headings(self, nid, uid=OWNER):
        response = self.http(uid, 'GET', f'/api/notes/{nid}/headings')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers.get('cache-control'), 'no-store')
        return response.json()

    def headings_by_title(self, nid):
        return {
            heading['title']: heading['anchor_id']
            for heading in self.get_headings(nid)['headings']
        }

    def assert_retired_ambiguous(self, nid, anchor_id):
        response = self.http(
            OWNER, 'GET', f'/api/notes/{nid}/headings/{anchor_id}',
        )
        self.assertEqual(response.status_code, 410, response.text)
        self.assertEqual(response.json()['state'], 'ambiguous')

    def assert_live(self, nid, anchor_id):
        response = self.http(
            OWNER, 'GET', f'/api/notes/{nid}/headings/{anchor_id}',
        )
        self.assertEqual(response.status_code, 200, response.text)

    def anchor_for(self, nid, title, occurrence=0, uid=OWNER):
        headings = self.get_headings(nid, uid)['headings']
        matches = [h['anchor_id'] for h in headings if h['title'] == title]
        return matches[occurrence]

    def add_share(self, note_id, user_id, role='viewer'):
        with self.db() as c:
            c.execute(
                'INSERT INTO note_shares(note_id,user_id,role,created_by) '
                'VALUES(%s,%s,%s,%s) ON CONFLICT(note_id,user_id) '
                'DO UPDATE SET role=EXCLUDED.role',
                (note_id, user_id, role, OWNER),
            )

    def revoke_share(self, note_id, user_id):
        with self.db() as c:
            c.execute(
                'DELETE FROM note_shares WHERE note_id=%s AND user_id=%s',
                (note_id, user_id),
            )

    def create_link(self, source_id, target_id, anchor_id, *, source_rev=None,
                    target_rev=None, label_mode='live', caption=None,
                    uid=OWNER, csrf=True):
        source_rev = self.rev(source_id) if source_rev is None else source_rev
        target_rev = self.rev(target_id) if target_rev is None else target_rev
        body = {
            'expected_source_rev': source_rev,
            'target_note_id': target_id,
            'target_anchor_id': anchor_id,
            'expected_target_rev': target_rev,
            'label_mode': label_mode,
        }
        if caption is not None:
            body['caption'] = caption
        return self.http(
            uid, 'POST', f'/api/notes/{source_id}/section-links', body, csrf=csrf,
        )

    def patch_link(self, source_id, link_id, target_id, anchor_id, *,
                   source_rev=None, old_target_rev=None, target_rev=None,
                   link_version=1, label_mode='live', caption=None,
                   uid=OWNER, csrf=True):
        body = {
            'expected_source_rev': self.rev(source_id) if source_rev is None else source_rev,
            'expected_old_target_rev': old_target_rev,
            'expected_target_rev': self.rev(target_id) if target_rev is None else target_rev,
            'target_note_id': target_id,
            'target_anchor_id': anchor_id,
            'label_mode': label_mode,
            'expected_link_version': link_version,
        }
        if caption is not None:
            body['caption'] = caption
        return self.http(
            uid, 'PATCH', f'/api/notes/{source_id}/section-links/{link_id}',
            body, csrf=csrf,
        )

    def delete_link(self, source_id, link_id, *, source_rev=None,
                    old_target_rev=None, link_version=1, uid=OWNER, csrf=True):
        body = {
            'expected_source_rev': self.rev(source_id) if source_rev is None else source_rev,
            'expected_old_target_rev': old_target_rev,
            'expected_link_version': link_version,
        }
        return self.http(
            uid, 'DELETE', f'/api/notes/{source_id}/section-links/{link_id}',
            body, csrf=csrf,
        )

    def links_for(self, source_id):
        with self.db() as c:
            return c.execute(
                'SELECT link_id,target_note_id,target_anchor_id,label_mode,caption,version '
                'FROM note_section_links WHERE workspace_id=%s AND source_note_id=%s '
                'ORDER BY link_id',
                (DEFAULT, source_id),
            ).fetchall()

    def _drop_v46(self, c):
        c.execute('DROP TRIGGER IF EXISTS heading_anchor_intent_insert ON notes')
        c.execute('DROP TRIGGER IF EXISTS heading_anchor_intent_update ON notes')
        c.execute('DROP FUNCTION IF EXISTS enqueue_heading_anchor_intent()')
        c.execute('DROP TABLE IF EXISTS note_section_links')
        c.execute('DROP TABLE IF EXISTS note_heading_anchor_revisions')
        c.execute('DROP TABLE IF EXISTS note_heading_anchors')
        c.execute('DROP TABLE IF EXISTS note_heading_anchor_intents')
        c.execute('DROP TABLE IF EXISTS note_heading_anchor_status')
        c.execute('DROP TABLE IF EXISTS note_heading_anchor_backfill')
        c.execute('DELETE FROM schema_migrations WHERE version=46')

    # ---- migration ----------------------------------------------------
    def test_migration_46_fresh_upgrade_replay_and_failure_rollback(self):
        with self.db() as c:
            versions = [r['version'] for r in c.execute(
                'SELECT version FROM schema_migrations ORDER BY version'
            )]
            self.assertEqual(versions.count(46), 1)
            self.assertEqual(versions.count(45), 1)
            expected_columns = {
                'note_heading_anchors': {
                    'workspace_id', 'note_id', 'anchor_id', 'created_rev',
                    'last_evaluated_rev', 'state', 'retired_rev',
                },
                'note_heading_anchor_revisions': {
                    'workspace_id', 'note_id', 'anchor_id', 'rev', 'source_hash',
                    'parser_version', 'heading_start', 'heading_end', 'section_end',
                    'level', 'parent_anchor_id', 'subtree_digest', 'match_reason',
                },
                'note_section_links': {
                    'workspace_id', 'link_id', 'source_note_id', 'target_note_id',
                    'target_anchor_id', 'label_mode', 'caption', 'version',
                    'created_at', 'updated_at',
                },
                'note_heading_anchor_intents': {
                    'workspace_id', 'note_id', 'rev', 'created_at',
                },
                'note_heading_anchor_status': {
                    'workspace_id', 'note_id', 'evaluated_rev', 'parser_version',
                    'updated_at',
                },
                'note_heading_anchor_backfill': {
                    'id', 'last_workspace_id', 'last_note_id', 'completed',
                    'updated_at',
                },
            }
            for table, columns in expected_columns.items():
                actual = {r['attname'] for r in c.execute(
                    'SELECT attname FROM pg_attribute '
                    "WHERE attrelid=%s::regclass AND attnum>0 AND NOT attisdropped",
                    (table,),
                )}
                self.assertEqual(actual, columns, table)
            indexes = {r['relname'] for r in c.execute(
                'SELECT relname FROM pg_class '
                'WHERE relnamespace=current_schema()::regnamespace AND relkind=\'i\''
            )}
            for name in (
                'note_heading_anchors_note_state',
                'note_heading_anchor_revisions_start_uidx',
                'note_section_links_target_idx',
                'note_section_links_source_idx',
            ):
                self.assertIn(name, indexes)
            self.assertNotIn('note_heading_anchor_intents_order', indexes)
            pk_columns = [
                r['attname'] for r in c.execute(
                    """SELECT a.attname
                         FROM pg_constraint c
                         JOIN LATERAL unnest(c.conkey) WITH ORDINALITY k(attnum,ord)
                           ON true
                         JOIN pg_attribute a
                           ON a.attrelid=c.conrelid AND a.attnum=k.attnum
                        WHERE c.conrelid='note_heading_anchor_intents'::regclass
                          AND c.contype='p'
                        ORDER BY k.ord"""
                )
            ]
            self.assertEqual(
                pk_columns, ['workspace_id', 'note_id', 'rev'],
            )
            indexdef = c.execute(
                "SELECT pg_get_indexdef('note_section_links_target_idx'::regclass) AS d"
            ).fetchone()['d']
            self.assertIn(
                '(workspace_id, target_note_id, target_anchor_id, source_note_id, link_id)',
                indexdef,
            )
            # Trigger capture for canonical saves in the same transaction.
            note_id = self.save_note('# Intent Capture\nbody\n')
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_heading_anchor_intents '
                'WHERE workspace_id=%s AND note_id=%s AND rev=1',
                (DEFAULT, note_id),
            ).fetchone()['n'], 1)
            with self.assertRaises(RuntimeError):
                with self.db() as rollback_conn:
                    rollback_id = str(uuid.uuid4())
                    rollback_conn.execute(
                        'INSERT INTO notes(id,workspace_id,title,body) '
                        'VALUES(%s,%s,%s,%s)',
                        (rollback_id, DEFAULT, self.unique_title('Rollback'), 'body'),
                    )
                    raise RuntimeError('rollback fixture')
            self.assertIsNone(c.execute(
                'SELECT 1 FROM note_heading_anchor_intents WHERE note_id=%s',
                (rollback_id,),
            ).fetchone())
            # Cross-workspace and unique-start constraints fail closed.
            foreign_note = self.save_note(
                '# Foreign\nbody\n', title=self.unique_title('Foreign'),
                workspace_id=self.foreign_wid,
            )
            with self.assertRaises(Exception):
                c.execute(
                    'INSERT INTO note_heading_anchors('
                    'workspace_id,note_id,anchor_id,created_rev,last_evaluated_rev,'
                    'state,retired_rev) VALUES(%s,%s,%s,1,1,\'live\',NULL)',
                    (DEFAULT, foreign_note, str(uuid.uuid4())),
                )
            c.connection.rollback()
            stamp = "SELECT md5(string_agg(t::text,',' ORDER BY t::text)) AS h FROM notes t"
            preserved_notes = c.execute(
                'SELECT id,title,body,rev FROM notes ORDER BY id'
            ).fetchall()
        # Real 45 -> 46 upgrade on existing data, then replay idempotently.
        with self.db() as c:
            self._drop_v46(c)
        with self.db() as c:
            self.assertIsNone(c.execute(
                "SELECT to_regclass('note_heading_anchors') AS t"
            ).fetchone()['t'])
            legacy_id = self.save_note('# Legacy Heading\nlegacy body\n')
        notes_legacy_title = self.title(legacy_id)
        with self.db() as c:
            from app.migrations import migrate as migrate_again
            migrate_again(c)
            migrate_again(c)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM schema_migrations WHERE version=46'
            ).fetchone()['n'], 1)
            self.assertEqual(c.execute(
                'SELECT title,body,rev FROM notes WHERE id=%s', (legacy_id,)
            ).fetchone()['title'], notes_legacy_title)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_heading_anchor_intents '
                'WHERE workspace_id=%s AND note_id=%s AND rev=1',
                (DEFAULT, legacy_id),
            ).fetchone()['n'], 1)
            after_notes = {
                str(r['id']): (r['title'], r['body'], int(r['rev']))
                for r in c.execute('SELECT id,title,body,rev FROM notes').fetchall()
            }
            for row in preserved_notes:
                key = str(row['id'])
                self.assertEqual(
                    after_notes[key], (row['title'], row['body'], int(row['rev'])),
                )
        # Failure rolls back DDL and marker in the same migration transaction.
        with self.db() as c:
            self._drop_v46(c)
            c.execute('CREATE TABLE note_heading_anchors(id int)')
        with self.assertRaises(Exception):
            with self.db() as c:
                from app.migrations import migrate as migrate_fail
                migrate_fail(c)
        with self.db() as c:
            self.assertIsNone(c.execute(
                'SELECT 1 FROM schema_migrations WHERE version=46'
            ).fetchone())
            c.execute('DROP TABLE note_heading_anchors')
        with self.db() as c:
            from app.migrations import migrate as migrate_final
            migrate_final(c)
            self.assertIsNotNone(c.execute(
                'SELECT 1 FROM schema_migrations WHERE version=46'
            ).fetchone())

    def test_migration_46_bounded_backfill_restartable_stale_and_disabled_trigger(self):
        with self.db() as c:
            self._drop_v46(c)
        preexisting = []
        with self.db() as c:
            for index in range(5):
                nid = str(uuid.uuid4())
                c.execute(
                    'INSERT INTO notes(id,workspace_id,title,body) '
                    'VALUES(%s,%s,%s,%s)',
                    (nid, DEFAULT, self.unique_title(f'Pre {index}'),
                     f'# Pre {index}\nbody\n'),
                )
                preexisting.append(nid)
            expected_order = [
                str(row['id']) for row in c.execute(
                    'SELECT id FROM notes ORDER BY workspace_id,id'
                ).fetchall()
            ]
        self.assertGreaterEqual(len(expected_order), 5)
        with patch.object(heading_anchor_store, 'BACKFILL_BATCH_SIZE', 2):
            with self.db() as c:
                migrate(c)
        with self.db() as c:
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM schema_migrations WHERE version=46'
            ).fetchone()['n'], 1)
            state = c.execute(
                'SELECT last_workspace_id,last_note_id,completed '
                'FROM note_heading_anchor_backfill WHERE id=1'
            ).fetchone()
            self.assertFalse(state['completed'])
            self.assertEqual(str(state['last_note_id']), expected_order[1])
            seeded = {
                str(r['note_id']) for r in c.execute(
                    'SELECT note_id FROM note_heading_anchor_intents'
                ).fetchall()
            }
            self.assertEqual(seeded, set(expected_order[:2]))
            # Existing notes beyond the bounded first batch remain untouched.
            self.assertTrue(set(expected_order[2:]).isdisjoint(seeded))
        # A concurrent-style direct revision update is captured by the trigger;
        # bounded backfill rechecks the current revision and never seeds stale revs.
        stale_note = expected_order[2]
        with patch.dict(os.environ, {'HEADING_ANCHORS_ENABLED': ''}):
            with self.db() as c:
                c.execute(
                    'UPDATE notes SET rev=2,body=%s WHERE id=%s',
                    ('# Updated\nbody\n', stale_note),
                )
        with self.db() as c:
            self.assertEqual([
                int(r['rev']) for r in c.execute(
                    'SELECT rev FROM note_heading_anchor_intents WHERE note_id=%s '
                    'ORDER BY rev', (stale_note,),
                ).fetchall()
            ], [2])
        first = heading_anchor_store.backfill_heading_anchor_intents(batch_size=2)
        self.assertEqual(first['processed'], 2)
        self.assertEqual(first['seeded'], 1)
        self.assertTrue(first['completed'] is False)
        self.assertEqual(first['last_note_id'], expected_order[3])
        with self.db() as c:
            seeded_now = {
                str(r['note_id']) for r in c.execute(
                    'SELECT note_id FROM note_heading_anchor_intents'
                ).fetchall()
            }
        self.assertTrue(set(expected_order[:4]) <= seeded_now)
        self.assertNotIn(expected_order[4], seeded_now)
        with self.db() as c:
            self.assertEqual([
                int(r['rev']) for r in c.execute(
                    'SELECT rev FROM note_heading_anchor_intents WHERE note_id=%s '
                    'ORDER BY rev', (stale_note,),
                ).fetchall()
            ], [2])
        # Restartable subsequent bounded batches finish and then stay complete.
        rest = []
        for _ in range(4):
            rest.append(heading_anchor_store.backfill_heading_anchor_intents(batch_size=2))
            if rest[-1]['completed']:
                break
        self.assertTrue(rest[-1]['completed'])
        with self.db() as c:
            seeded_final = {
                str(r['note_id']) for r in c.execute(
                    'SELECT note_id FROM note_heading_anchor_intents'
                ).fetchall()
            }
            for nid in expected_order:
                note = c.execute(
                    'SELECT rev FROM notes WHERE id=%s', (nid,)
                ).fetchone()
                self.assertTrue(c.execute(
                    'SELECT 1 FROM note_heading_anchor_intents '
                    'WHERE workspace_id=%s AND note_id=%s AND rev=%s',
                    (DEFAULT, nid, int(note['rev'])),
                ).fetchone())
            self.assertTrue(set(preexisting) <= seeded_final)
            count_before = len(seeded_final)
        done = heading_anchor_store.backfill_heading_anchor_intents(batch_size=2)
        self.assertEqual(done['processed'], 0)
        self.assertEqual(done['seeded'], 0)
        self.assertTrue(done['completed'])
        with self.db() as c:
            self.assertEqual(
                len({
                    str(r['note_id']) for r in c.execute(
                        'SELECT note_id FROM note_heading_anchor_intents'
                    ).fetchall()
                }), count_before,
            )
        # Disabled API still captures new edits through the installed trigger.
        with patch.dict(os.environ, {'HEADING_ANCHORS_ENABLED': ''}):
            off_note = self.save_note('# Disabled Edit\nbody\n')
        with self.db() as c:
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_heading_anchor_intents '
                'WHERE note_id=%s AND rev=1', (off_note,),
            ).fetchone()['n'], 1)

    def test_migration_46_backfill_continuation_path_for_134_notes(self):
        with self.db() as c:
            self._drop_v46(c)
        with self.db() as c:
            current = int(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'])
            for index in range(max(0, 134 - current)):
                c.execute(
                    'INSERT INTO notes(id,workspace_id,title,body) '
                    'VALUES(%s,%s,%s,%s)',
                    (str(uuid.uuid4()), DEFAULT,
                     self.unique_title(f'Bulk {index}'),
                     f'# Bulk {index}\nbody\n'),
                )
            total = int(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'])
            self.assertGreaterEqual(total, 134)
        with self.db() as c:
            migrate(c)
        with self.db() as c:
            state = c.execute(
                'SELECT completed FROM note_heading_anchor_backfill WHERE id=1'
            ).fetchone()
            self.assertFalse(state['completed'])
            seeded = int(c.execute(
                'SELECT count(*) AS n FROM note_heading_anchor_intents'
            ).fetchone()['n'])
            self.assertEqual(seeded, 128)
        # Supported application continuation path: each replayable migration
        # call runs one short transaction for the next bounded backfill batch.
        with self.db() as c:
            migrate(c)
        with self.db() as c:
            state = c.execute(
                'SELECT completed FROM note_heading_anchor_backfill WHERE id=1'
            ).fetchone()
            self.assertTrue(state['completed'])
            self.assertEqual(int(c.execute(
                'SELECT count(*) AS n FROM note_heading_anchor_intents'
            ).fetchone()['n']), total)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM notes n '
                'WHERE NOT EXISTS (SELECT 1 FROM note_heading_anchor_intents i '
                'WHERE i.workspace_id=n.workspace_id AND i.note_id=n.id AND i.rev=n.rev)'
            ).fetchone()['n'], 0)
        # Replaying migration again does not reset completion or duplicate rows.
        with self.db() as c:
            migrate(c)
            self.assertTrue(c.execute(
                'SELECT completed FROM note_heading_anchor_backfill WHERE id=1'
            ).fetchone()['completed'])
            self.assertEqual(int(c.execute(
                'SELECT count(*) AS n FROM note_heading_anchor_intents'
            ).fetchone()['n']), total)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM schema_migrations WHERE version=46'
            ).fetchone()['n'], 1)

    def test_migration_46_endpoint_continuation_after_migrate(self):
        with self.db() as c:
            self._drop_v46(c)
        with self.db() as c:
            for index in range(2):
                c.execute(
                    'INSERT INTO notes(id,workspace_id,title,body) '
                    'VALUES(%s,%s,%s,%s)',
                    (str(uuid.uuid4()), DEFAULT,
                     self.unique_title(f'Endpoint Continuation {index}'),
                     f'# Endpoint {index}\nbody\n'),
                )
            total = int(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'])
            self.assertGreaterEqual(total, 3)
            request_id = str(c.execute(
                'SELECT id FROM notes ORDER BY workspace_id,id LIMIT 1'
            ).fetchone()['id'])
        with patch.object(heading_anchor_store, 'BACKFILL_BATCH_SIZE', 2):
            with self.db() as c:
                migrate(c)
            with self.db() as c:
                self.assertFalse(c.execute(
                    'SELECT completed FROM note_heading_anchor_backfill WHERE id=1'
                ).fetchone()['completed'])
                self.assertEqual(int(c.execute(
                    'SELECT count(*) AS n FROM note_heading_anchor_intents'
                ).fetchone()['n']), 2)
            response = self.http(OWNER, 'GET', f'/api/notes/{request_id}/headings')
            self.assertEqual(response.status_code, 200, response.text)
        with self.db() as c:
            self.assertTrue(c.execute(
                'SELECT completed FROM note_heading_anchor_backfill WHERE id=1'
            ).fetchone()['completed'])
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM notes n '
                'WHERE NOT EXISTS (SELECT 1 FROM note_heading_anchor_intents i '
                'WHERE i.workspace_id=n.workspace_id AND i.note_id=n.id AND i.rev=n.rev) '
                'AND NOT EXISTS (SELECT 1 FROM note_heading_anchor_status s '
                'WHERE s.workspace_id=n.workspace_id AND s.note_id=n.id '
                'AND s.evaluated_rev=n.rev)'
            ).fetchone()['n'], 0)
        # Completed backfill fast path: ordinary GETs take no exclusive policy
        # lock and no FOR UPDATE on the cursor row, while the shared delivery
        # policy gate still runs.
        anchor = response.json()['headings'][0]['anchor_id']
        statements = []
        real_execute = SQLFixture.execute

        def spy_execute(fixture, sql, args=None):
            statements.append(str(sql))
            return real_execute(fixture, sql, args)

        with patch.object(
            SQLFixture, 'execute', new=spy_execute,
        ), patch.object(
            heading_anchor_store, '_backfill_batch',
            side_effect=AssertionError('completed backfill must not run a batch'),
        ):
            for path in (
                f'/api/notes/{request_id}/headings',
                f'/api/notes/{request_id}/headings/{anchor}',
                f'/api/notes/{request_id}/section-backlinks',
            ):
                statements.clear()
                ordinary = self.http(OWNER, 'GET', path)
                self.assertEqual(ordinary.status_code, 200, ordinary.text)
                lowered = [sql.lower() for sql in statements]
                self.assertTrue(any(
                    'pg_advisory_xact_lock_shared' in sql for sql in lowered
                ), path)
                self.assertFalse(any(
                    'pg_advisory_xact_lock' in sql
                    and 'pg_advisory_xact_lock_shared' not in sql
                    for sql in lowered
                ), path)
                self.assertFalse(any('for update' in sql for sql in lowered), path)

    # ---- headings, gate, CSRF, offsets --------------------------------
    def test_headings_gate_csrf_korean_nfd_bom_crlf_duplicates_and_pending(self):
        body = (
            '\ufeff# 제목\r\n'
            '내용 Cafe\u0301\r\n\r\n'
            '## 하위\r\n'
            '```markdown\r\n'
            '# 가짜\r\n'
            '```\r\n\r\n'
            '## 제목\r\n'
            '둘째\r\n'
            '# Cafe\u0301\r\n'
            '# Café\r\n'
        )
        nid = self.save_note(body)
        payload = self.get_headings(nid)
        self.assertEqual(payload['note_id'], nid)
        self.assertEqual(payload['rev'], 1)
        self.assertEqual(payload['parser_version'], 'heading-anchors-v1')
        titles = [h['title'] for h in payload['headings']]
        self.assertEqual(titles, ['제목', '하위', '제목', 'Cafe\u0301', 'Café'])
        self.assertEqual(len({h['anchor_id'] for h in payload['headings']}), 5)
        self.assertNotEqual(payload['headings'][3]['title'], payload['headings'][4]['title'])
        raw = body.encode('utf-8')
        self.assertEqual(payload['headings'][0]['start'], 3)
        self.assertEqual(
            raw[payload['headings'][0]['start']:payload['headings'][0]['end']],
            '# 제목'.encode('utf-8'),
        )
        self.assertIn(b'\r\n', raw[payload['headings'][0]['start']:payload['headings'][0]['section_end']])
        self.assertEqual(
            raw[payload['headings'][3]['start']:payload['headings'][3]['end']],
            '# Cafe\u0301'.encode('utf-8'),
        )
        self.assertEqual(
            raw[payload['headings'][4]['start']:payload['headings'][4]['end']],
            '# Café'.encode('utf-8'),
        )
        # Duplicate titles have distinct IDs and distinct positions.
        duplicates = [h for h in payload['headings'] if h['title'] == '제목']
        self.assertEqual(len(duplicates), 2)
        self.assertNotEqual(duplicates[0]['anchor_id'], duplicates[1]['anchor_id'])
        self.assertLess(duplicates[0]['start'], duplicates[1]['start'])
        # Single live heading lookup and uniform 404 for unknown IDs.
        anchor = payload['headings'][0]['anchor_id']
        live = self.http(OWNER, 'GET', f'/api/notes/{nid}/headings/{anchor}')
        self.assertEqual(live.status_code, 200, live.text)
        self.assertEqual(live.headers.get('cache-control'), 'no-store')
        self.assertEqual(live.json()['title'], '제목')
        self.assertEqual(live.json()['state'], 'live')
        missing = self.http(OWNER, 'GET', f'/api/notes/{nid}/headings/{uuid.uuid4()}')
        self.assertEqual(missing.status_code, 404)
        malformed = self.http(OWNER, 'GET', f'/api/notes/{nid}/headings/nope')
        self.assertEqual(malformed.status_code, 404)
        # Closed leading frontmatter is skipped for ATX and Setext alike.
        fm_prefix = (
            '\ufeff---\r\ntitle: Example\r\n# Metadata\r\nFake Setext\r\n---\r\n'
        )
        fm_note = self.save_note(fm_prefix + '# Real\r\n')
        fm_heads = self.get_headings(fm_note)['headings']
        self.assertEqual([h['title'] for h in fm_heads], ['Real'])
        self.assertEqual(fm_heads[0]['start'], len(fm_prefix.encode('utf-8')))

        # Default-off gate hides endpoints; intent capture stays durable.
        with patch.dict(os.environ, {'HEADING_ANCHORS_ENABLED': ''}):
            off_note = self.save_note('# Off Intent\nbody\n')
            self.assertEqual(self.http(OWNER, 'GET', f'/api/notes/{nid}/headings').status_code, 404)
            self.assertEqual(self.http(
                OWNER, 'GET', f'/api/notes/{nid}/headings/{anchor}',
            ).status_code, 404)
            self.assertEqual(self.http(
                OWNER, 'POST', f'/api/notes/{nid}/section-links', {},
            ).status_code, 404)
            with self.db() as c:
                self.assertEqual(c.execute(
                    'SELECT count(*) AS n FROM note_heading_anchor_intents WHERE note_id=%s',
                    (off_note,),
                ).fetchone()['n'], 1)

        # Anonymous and CSRF guards.
        anonymous = TestClient(self.main.app, base_url=self.origin)
        self.addCleanup(anonymous.close)
        self.assertEqual(anonymous.get(f'/api/notes/{nid}/headings').status_code, 401)
        self.assertEqual(self.http(
            OWNER, 'POST', f'/api/notes/{nid}/section-links', {},
            csrf=False, raw=b'{}', headers={'Content-Type': 'application/json'},
        ).status_code, 403)
        self.assertEqual(self.http(
            self.viewer_uid, 'POST', f'/api/notes/{nid}/section-links',
            {
                'expected_source_rev': 1,
                'target_note_id': nid,
                'target_anchor_id': anchor,
                'expected_target_rev': 1,
                'label_mode': 'live',
            },
        ).status_code, 404)

        # Pending reconciliation returns 202 without stale labels.
        with patch.object(
            heading_anchor_store, 'reconcile_pending',
            return_value={
                'exists': True, 'ready': False, 'pending': True,
                'note_id': nid, 'rev': 1, 'evaluated_rev': None,
            },
        ):
            pending = self.http(OWNER, 'GET', f'/api/notes/{nid}/headings')
            self.assertEqual(pending.status_code, 202)
            self.assertEqual(pending.headers.get('cache-control'), 'no-store')
            self.assertEqual(pending.json()['status'], 'pending')
            pending_anchor = self.http(
                OWNER, 'GET', f'/api/notes/{nid}/headings/{anchor}',
            )
            self.assertEqual(pending_anchor.status_code, 202)
            pending_backlinks = self.http(
                OWNER, 'GET', f'/api/notes/{nid}/section-backlinks',
            )
            self.assertEqual(pending_backlinks.status_code, 202)

    # ---- lineage across revisions, trash and history ------------------
    def test_lineage_reorder_rename_duplicate_split_merge_delete_restore_and_history(self):
        # Rename/reorder/body edit preserves proven IDs and updates spans.
        nid = self.save_note('# One\nbody one\n# Two\nbody two\n# Three\nbody three\n')
        first = self.get_headings(nid)
        ids = {h['title']: h['anchor_id'] for h in first['headings']}
        self.update_note(nid, '# Three\nbody three edited\n# One\nbody one\n# Uno\nbody two\n')
        second = self.get_headings(nid)
        map_second = {h['title']: h['anchor_id'] for h in second['headings']}
        self.assertEqual(map_second['One'], ids['One'])
        self.assertNotEqual(map_second['Three'], ids['Three'])
        self.assertEqual(map_second['Uno'], ids['Two'])
        self.assertEqual(second['rev'], 2)
        moved_edited = self.http(
            OWNER, 'GET', f'/api/notes/{nid}/headings/{ids["Three"]}',
        )
        self.assertEqual(moved_edited.status_code, 410)
        self.assertEqual(moved_edited.json()['state'], 'ambiguous')
        # Renamed and reordered heading spans point at the new source bytes.
        uno = next(h for h in second['headings'] if h['title'] == 'Uno')
        body2 = '# Three\nbody three edited\n# One\nbody one\n# Uno\nbody two\n'
        self.assertEqual(
            body2.encode('utf-8')[uno['start']:uno['end']], b'# Uno',
        )

        # Duplicate titles: unique unchanged subtree preserves only that anchor.
        dup = self.save_note('# Same\nAlpha\n# Same\nBeta\n')
        dup_heads = self.get_headings(dup)
        old_second = [
            h['anchor_id'] for h in dup_heads['headings']
        ][1]
        self.update_note(dup, '# Same\nAlpha edited\n# Same\nBeta\n')
        dup_after = self.get_headings(dup)
        self.assertEqual(dup_after['headings'][1]['anchor_id'], old_second)
        self.assertNotEqual(dup_after['headings'][0]['anchor_id'], dup_heads['headings'][0]['anchor_id'])
        retired_first = dup_heads['headings'][0]['anchor_id']
        gone = self.http(OWNER, 'GET', f'/api/notes/{dup}/headings/{retired_first}')
        self.assertEqual(gone.status_code, 410)
        self.assertEqual(gone.json()['state'], 'ambiguous')

        # Both duplicate bodies rewritten: no proof, both old IDs ambiguous.
        dup2 = self.save_note('# Same\nAlpha\n# Same\nAlpha\n')
        dup2_heads = self.get_headings(dup2)
        self.update_note(dup2, '# Same\nGamma\n# Same\nDelta\n')
        dup2_after = self.get_headings(dup2)
        self.assertEqual(len({
            dup2_after['headings'][0]['anchor_id'],
            dup2_after['headings'][1]['anchor_id'],
        }), 2)
        for old_heading in dup2_heads['headings']:
            old_resp = self.http(
                OWNER, 'GET', f'/api/notes/{dup2}/headings/{old_heading["anchor_id"]}',
            )
            self.assertEqual(old_resp.status_code, 410)
            self.assertEqual(old_resp.json()['state'], 'ambiguous')

        # Split and merge retire affected parents as ambiguous and mint fresh.
        split = self.save_note('# One\nAlpha\nBeta\n')
        split_old = self.get_headings(split)['headings'][0]['anchor_id']
        self.update_note(split, '# One\nAlpha\n# Two\nBeta\n')
        split_new = self.get_headings(split)['headings']
        self.assertNotIn(split_old, {h['anchor_id'] for h in split_new})
        split_old_resp = self.http(OWNER, 'GET', f'/api/notes/{split}/headings/{split_old}')
        self.assertEqual(split_old_resp.status_code, 410)
        self.assertEqual(split_old_resp.json()['state'], 'ambiguous')

        merge = self.save_note('# Left\nGamma\n# Right\nDelta\n')
        merge_old = [h['anchor_id'] for h in self.get_headings(merge)['headings']]
        self.update_note(merge, '# Left\nGamma\nDelta\n')
        merge_new = self.get_headings(merge)['headings']
        self.assertNotIn(merge_new[0]['anchor_id'], merge_old)
        for anchor_id in merge_old:
            resp = self.http(OWNER, 'GET', f'/api/notes/{merge}/headings/{anchor_id}')
            self.assertEqual(resp.status_code, 410)
            self.assertEqual(resp.json()['state'], 'ambiguous')

        # Delete/tombstone, then later lookalike receives a fresh ID.
        retype = self.save_note('# Keep\nstay\n# Drop\ngone\n')
        retype_heads = self.get_headings(retype)['headings']
        keep_id, drop_id = retype_heads[0]['anchor_id'], retype_heads[1]['anchor_id']
        self.update_note(retype, '# Keep\nstay\n')
        after_delete = self.get_headings(retype)['headings']
        self.assertEqual(after_delete[0]['anchor_id'], keep_id)
        tomb = self.http(OWNER, 'GET', f'/api/notes/{retype}/headings/{drop_id}')
        self.assertEqual(tomb.status_code, 410)
        self.assertEqual(tomb.json()['state'], 'deleted')
        self.update_note(retype, '# Keep\nstay\n# Drop\ngone\n')
        retyped = self.get_headings(retype)['headings']
        self.assertEqual(retyped[0]['anchor_id'], keep_id)
        self.assertNotEqual(retyped[1]['anchor_id'], drop_id)
        still_tomb = self.http(OWNER, 'GET', f'/api/notes/{retype}/headings/{drop_id}')
        self.assertEqual(still_tomb.status_code, 410)
        self.assertEqual(still_tomb.json()['state'], 'deleted')

        # Trash hides headings and byte-identical restore resumes the same ID.
        trash = self.save_note('# Trash Heading\nbody\n')
        trash_anchor = self.anchor_for(trash, 'Trash Heading')
        self.update_note(trash, '# Trash Heading\nbody\n', deleted=True)
        self.assertEqual(
            self.http(OWNER, 'GET', f'/api/notes/{trash}/headings').status_code, 404,
        )
        restored = self.http(OWNER, 'POST', f'/api/trash/{trash}/restore', {
            'expected_rev': 2, 'restore_to_root': False,
        })
        self.assertEqual(restored.status_code, 200, restored.text)
        self.assertEqual(restored.json()['rev'], 3)
        restored_headings = self.get_headings(trash)['headings']
        self.assertEqual(restored_headings[0]['anchor_id'], trash_anchor)

        # Version restore is a new revision against current tree; no historical
        # title or anchor resurrection occurs.
        history = self.save_note('# Original\norig body\n')
        original_anchor = self.anchor_for(history, 'Original')
        self.update_note(history, '# Changed\nchanged body\n')
        changed_anchor = self.anchor_for(history, 'Changed')
        self.assertNotEqual(changed_anchor, original_anchor)
        restore_version = self.http(
            OWNER, 'POST', f'/api/notes/{history}/versions/1/restore',
            {'expected_rev': 2, 'confirm_current_access': True},
        )
        self.assertEqual(restore_version.status_code, 200, restore_version.text)
        self.assertEqual(restore_version.json()['rev'], 3)
        after_history = self.get_headings(history)['headings']
        self.assertEqual(after_history[0]['title'], 'Original')
        self.assertNotEqual(after_history[0]['anchor_id'], original_anchor)
        self.assertEqual(
            self.http(OWNER, 'GET', f'/api/notes/{history}/headings/{original_anchor}').status_code,
            410,
        )
        self.assertEqual(
            self.http(OWNER, 'GET', f'/api/notes/{history}/headings/{changed_anchor}').status_code,
            410,
        )

    def test_queued_backlog_and_racing_save_converge_to_ready(self):
        # Initial backlog [1, 2] without any prior reconciliation read.
        initial = self.save_note('# Initial\nold\n')
        self.update_note(initial, '# Initial\nnew\n')
        with self.db() as c:
            self.assertEqual([
                int(r['rev']) for r in c.execute(
                    'SELECT rev FROM note_heading_anchor_intents WHERE note_id=%s '
                    'ORDER BY rev', (initial,),
                ).fetchall()
            ], [1, 2])
        response = self.http(OWNER, 'GET', f'/api/notes/{initial}/headings')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['rev'], 2)
        anchor = response.json()['headings'][0]['anchor_id']
        resolver = self.http(OWNER, 'GET', f'/api/notes/{initial}/headings/{anchor}')
        self.assertEqual(resolver.status_code, 200, resolver.text)
        self.assertEqual(
            self.http(OWNER, 'GET', f'/api/notes/{initial}/section-backlinks').status_code,
            200,
        )
        with self.db() as c:
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_heading_anchor_intents WHERE note_id=%s',
                (initial,),
            ).fetchone()['n'], 0)
            self.assertEqual(
                int(c.execute(
                    'SELECT evaluated_rev FROM note_heading_anchor_status WHERE note_id=%s',
                    (initial,),
                ).fetchone()['evaluated_rev']),
                2,
            )

        # Post-rev-1 backlog [2, 3] preserves the published rev-1 anchor.
        later = self.save_note('# Later\nv1\n')
        first_anchor = self.get_headings(later)['headings'][0]['anchor_id']
        self.update_note(later, '# Later\nv2\n')
        self.update_note(later, '# Later\nv3\n')
        with self.db() as c:
            self.assertEqual([
                int(r['rev']) for r in c.execute(
                    'SELECT rev FROM note_heading_anchor_intents WHERE note_id=%s '
                    'ORDER BY rev', (later,),
                ).fetchall()
            ], [2, 3])
        response = self.http(OWNER, 'GET', f'/api/notes/{later}/headings')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['rev'], 3)
        self.assertEqual(
            response.json()['headings'][0]['anchor_id'], first_anchor,
        )
        self.assertEqual(self.http(
            OWNER, 'GET', f'/api/notes/{later}/headings/{first_anchor}',
        ).status_code, 200)
        self.assertEqual(
            self.http(OWNER, 'GET', f'/api/notes/{later}/section-backlinks').status_code,
            200,
        )

        # A save racing publication converges by retrying and publishing adjacent
        # revisions in ascending order across list, resolver and backlinks.
        racing = self.save_note('# Racing\nr1\n')
        race_anchor = self.anchor_for(racing, 'Racing')
        self.update_note(racing, '# Racing\nr2\n')
        real_reconcile = heading_anchor_store.domain.reconcile_lineage
        fired = {'done': False}
        racing_title = self.title(racing)

        def racing_lineage(old_doc, old_anchors, new_doc):
            result = real_reconcile(old_doc, old_anchors, new_doc)
            if not fired['done']:
                fired['done'] = True
                with self.db() as c:
                    current_rev = int(c.execute(
                        'SELECT rev FROM notes WHERE id=%s', (racing,),
                    ).fetchone()['rev'])
                store.save(
                    racing_title, '# Racing\nr3 racing\n', racing,
                    current_rev, scope=self.scope,
                )
            return result

        with patch.object(
            heading_anchor_store.domain, 'reconcile_lineage',
            side_effect=racing_lineage,
        ):
            raced = self.http(OWNER, 'GET', f'/api/notes/{racing}/headings')
            for _ in range(3):
                if raced.status_code != 409:
                    break
                raced = self.http(OWNER, 'GET', f'/api/notes/{racing}/headings')
        self.assertTrue(fired['done'])
        self.assertEqual(raced.status_code, 200, raced.text)
        self.assertEqual(raced.json()['rev'], 3)
        self.assertEqual(raced.json()['headings'][0]['anchor_id'], race_anchor)
        resolver = self.http(
            OWNER, 'GET', f'/api/notes/{racing}/headings/{race_anchor}',
        )
        for _ in range(3):
            if resolver.status_code != 409:
                break
            resolver = self.http(
                OWNER, 'GET', f'/api/notes/{racing}/headings/{race_anchor}',
            )
        self.assertEqual(resolver.status_code, 200, resolver.text)
        backlinks = self.http(
            OWNER, 'GET', f'/api/notes/{racing}/section-backlinks',
        )
        for _ in range(3):
            if backlinks.status_code != 409:
                break
            backlinks = self.http(
                OWNER, 'GET', f'/api/notes/{racing}/section-backlinks',
            )
        self.assertEqual(backlinks.status_code, 200, backlinks.text)

    def test_history_gap_missing_version_or_intent_never_resurrects_ids(self):
        # Missing rev 2 immutable version row.
        gap = self.save_note('# Keep\nkeep\n# Gone\ngone\n')
        old_heads = self.get_headings(gap)['headings']
        old_gone = old_heads[1]['anchor_id']
        self.update_note(gap, '# Keep\nkeep\n')
        self.update_note(gap, '# Keep\nkeep\n# Gone\ngone\n')
        with self.db() as c:
            self.assertEqual([
                int(r['rev']) for r in c.execute(
                    'SELECT rev FROM note_heading_anchor_intents WHERE note_id=%s '
                    'ORDER BY rev', (gap,),
                ).fetchall()
            ], [2, 3])
            c.execute(
                'DELETE FROM versions WHERE note_id=%s AND rev=2', (gap,),
            )
        response = self.http(OWNER, 'GET', f'/api/notes/{gap}/headings')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['rev'], 3)
        self.assertEqual(
            [h['title'] for h in response.json()['headings']], ['Keep', 'Gone'],
        )
        new_gone = response.json()['headings'][1]['anchor_id']
        self.assertNotEqual(new_gone, old_gone)
        retired = self.http(OWNER, 'GET', f'/api/notes/{gap}/headings/{old_gone}')
        self.assertEqual(retired.status_code, 410)
        self.assertEqual(retired.json()['state'], 'ambiguous')

        # Missing rev 2 intent with exact text restored at rev 3.
        missing = self.save_note('# One\nbody\n')
        old_one = self.get_headings(missing)['headings'][0]['anchor_id']
        self.update_note(missing, '# One\nchanged\n')
        with self.db() as c:
            c.execute(
                'DELETE FROM note_heading_anchor_intents '
                'WHERE note_id=%s AND rev=2', (missing,),
            )
        self.update_note(missing, '# One\nbody\n')
        response = self.http(OWNER, 'GET', f'/api/notes/{missing}/headings')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['rev'], 3)
        self.assertNotEqual(
            response.json()['headings'][0]['anchor_id'], old_one,
        )
        retired = self.http(
            OWNER, 'GET', f'/api/notes/{missing}/headings/{old_one}',
        )
        self.assertEqual(retired.status_code, 410)
        self.assertEqual(retired.json()['state'], 'ambiguous')

    def test_moved_rewritten_heading_and_child_plus_child_only_transfers(self):
        swapped = self.save_note('# A\nold\n# B\nstable\n')
        swapped_heads = self.get_headings(swapped)['headings']
        old_a = swapped_heads[0]['anchor_id']
        old_b = swapped_heads[1]['anchor_id']
        self.update_note(swapped, '# B\nstable\n# A\nunrelated\n')
        after = self.get_headings(swapped)['headings']
        by_title = {h['title']: h['anchor_id'] for h in after}
        self.assertEqual(by_title['B'], old_b)
        self.assertNotEqual(by_title['A'], old_a)
        self.assertEqual(
            self.http(OWNER, 'GET', f'/api/notes/{swapped}/headings/{old_a}').status_code,
            410,
        )

        moved = self.save_note(
            '# Parent\npbody\n## Child\nold child\n# Other\nqbody\n'
        )
        old_child = self.anchor_for(moved, 'Child')
        self.update_note(
            moved, '# Parent\npbody\n# Other\nqbody\n## Child\nnew child\n'
        )
        new_child = self.anchor_for(moved, 'Child')
        self.assertNotEqual(new_child, old_child)
        self.assertEqual(
            self.http(OWNER, 'GET', f'/api/notes/{moved}/headings/{old_child}').status_code,
            410,
        )

        # Block reorder carrying a neighboring heading still retires rewritten A.
        block = self.save_note('# B\nb\n# A\nold\n# C\nc\n# D\nd\n# E\ne\n')
        old_block = {h['title']: h['anchor_id'] for h in self.get_headings(block)['headings']}
        self.update_note(
            block, '# C\nc\n# D\nd\n# B\nb\n# A\nunrelated\n# E\ne\n'
        )
        new_block = {h['title']: h['anchor_id'] for h in self.get_headings(block)['headings']}
        self.assertNotEqual(new_block['A'], old_block['A'])
        block_a = self.http(
            OWNER, 'GET', f'/api/notes/{block}/headings/{old_block["A"]}',
        )
        self.assertEqual(block_a.status_code, 410)
        self.assertEqual(block_a.json()['state'], 'ambiguous')

        # A rewritten Child moving with its Group between parents also retires.
        group_move = self.save_note(
            '# Root\nroot\n# Left\nleft\n## Group\ngroup\n'
            '### Child\nold child\n# Right\nright\n'
        )
        old_group_heads = {
            h['title']: h['anchor_id']
            for h in self.get_headings(group_move)['headings']
        }
        self.update_note(
            group_move,
            '# Root\nroot\n# Right\nright\n## Group\ngroup\n'
            '### Child\nunrelated child\n',
        )
        new_group_heads = {
            h['title']: h['anchor_id']
            for h in self.get_headings(group_move)['headings']
        }
        self.assertNotEqual(new_group_heads['Group'], old_group_heads['Group'])
        self.assertNotEqual(new_group_heads['Child'], old_group_heads['Child'])
        for old_id in (old_group_heads['Group'], old_group_heads['Child']):
            resp = self.http(
                OWNER, 'GET', f'/api/notes/{group_move}/headings/{old_id}',
            )
            self.assertEqual(resp.status_code, 410)
            self.assertEqual(resp.json()['state'], 'ambiguous')

        # Child-only split shifts a whole child subtree to a new peer parent.
        split = self.save_note(
            '# P\npbody\n## X\nxbody\n## Y\nybody\n'
        )
        split_heads = {h['title']: h['anchor_id'] for h in self.get_headings(split)['headings']}
        self.update_note(
            split, '# P\npbody\n## X\nxbody\n# Q\nqbody\n## Y\nybody\n'
        )
        split_after = {h['title']: h['anchor_id'] for h in self.get_headings(split)['headings']}
        self.assertNotEqual(split_after['P'], split_heads['P'])
        self.assertNotEqual(split_after['Q'], split_heads['P'])
        self.assertEqual(split_after['X'], split_heads['X'])
        self.assertEqual(split_after['Y'], split_heads['Y'])
        split_retired = self.http(
            OWNER, 'GET', f'/api/notes/{split}/headings/{split_heads["P"]}',
        )
        self.assertEqual(split_retired.status_code, 410)
        self.assertEqual(split_retired.json()['state'], 'ambiguous')

        # Reverse child-only merge removes Q and moves Y back under P.
        merge = self.save_note(
            '# P\npbody\n## X\nxbody\n# Q\nqbody\n## Y\nybody\n'
        )
        merge_heads = {h['title']: h['anchor_id'] for h in self.get_headings(merge)['headings']}
        self.update_note(merge, '# P\npbody\n## X\nxbody\n## Y\nybody\n')
        merge_after = {h['title']: h['anchor_id'] for h in self.get_headings(merge)['headings']}
        self.assertNotEqual(merge_after['P'], merge_heads['P'])
        self.assertEqual(merge_after['X'], merge_heads['X'])
        self.assertEqual(merge_after['Y'], merge_heads['Y'])
        for retired_id in (merge_heads['P'], merge_heads['Q']):
            retired = self.http(
                OWNER, 'GET', f'/api/notes/{merge}/headings/{retired_id}',
            )
            self.assertEqual(retired.status_code, 410)
            self.assertEqual(retired.json()['state'], 'ambiguous')

        # Nested split/merge beneath a shared Root keeps branches distinct.
        nested_split = self.save_note(
            '# Root\nroot\n## P\np\n### X\nx\n### Y\ny\n'
        )
        nested_split_heads = {
            h['title']: h['anchor_id']
            for h in self.get_headings(nested_split)['headings']
        }
        self.update_note(
            nested_split,
            '# Root\nroot\n## P\np\n### X\nx\n## Q\nq\n### Y\ny\n',
        )
        nested_split_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(nested_split)['headings']
        }
        self.assertEqual(nested_split_after['Root'], nested_split_heads['Root'])
        self.assertNotEqual(nested_split_after['P'], nested_split_heads['P'])
        self.assertNotEqual(nested_split_after['Q'], nested_split_heads['P'])
        self.assertEqual(nested_split_after['X'], nested_split_heads['X'])
        self.assertEqual(nested_split_after['Y'], nested_split_heads['Y'])
        nested_split_retired = self.http(
            OWNER, 'GET',
            f'/api/notes/{nested_split}/headings/{nested_split_heads["P"]}',
        )
        self.assertEqual(nested_split_retired.status_code, 410)
        self.assertEqual(nested_split_retired.json()['state'], 'ambiguous')

        nested_merge = self.save_note(
            '# Root\nroot\n## P\np\n### X\nx\n## Q\nq\n### Y\ny\n'
        )
        nested_merge_heads = {
            h['title']: h['anchor_id']
            for h in self.get_headings(nested_merge)['headings']
        }
        self.update_note(
            nested_merge,
            '# Root\nroot\n## P\np\n### X\nx\n### Y\ny\n',
        )
        nested_merge_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(nested_merge)['headings']
        }
        self.assertEqual(nested_merge_after['Root'], nested_merge_heads['Root'])
        self.assertNotEqual(nested_merge_after['P'], nested_merge_heads['P'])
        self.assertEqual(nested_merge_after['X'], nested_merge_heads['X'])
        self.assertEqual(nested_merge_after['Y'], nested_merge_heads['Y'])
        for old_id in (nested_merge_heads['P'], nested_merge_heads['Q']):
            retired = self.http(
                OWNER, 'GET', f'/api/notes/{nested_merge}/headings/{old_id}',
            )
            self.assertEqual(retired.status_code, 410)
            self.assertEqual(retired.json()['state'], 'ambiguous')

        # Shared boilerplate is not false split/merge evidence.
        boilerplate = self.save_note(
            '# A\ncommon\none\n# B\ncommon\ntwo\n'
        )
        boiler_heads = {h['title']: h['anchor_id'] for h in self.get_headings(boilerplate)['headings']}
        self.update_note(boilerplate, '# A\ncommon\nedited\n# B\ncommon\ntwo\n')
        boiler_after = {h['title']: h['anchor_id'] for h in self.get_headings(boilerplate)['headings']}
        self.assertEqual(boiler_after, boiler_heads)

    def test_transient_read_failure_pending_and_confirmed_missing_object_baseline(self):
        transient = self.save_note('# A\nold\n')
        old_a = self.anchor_for(transient, 'A')
        self.update_note(transient, '# A\nnew\n')
        with patch.object(
            self.fake_s3, 'get_object', side_effect=TimeoutError('upstream timeout'),
        ):
            pending = self.http(OWNER, 'GET', f'/api/notes/{transient}/headings')
        self.assertEqual(pending.status_code, 202, pending.text)
        with self.db() as c:
            self.assertEqual(int(c.execute(
                'SELECT evaluated_rev FROM note_heading_anchor_status WHERE note_id=%s',
                (transient,),
            ).fetchone()['evaluated_rev']), 1)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_heading_anchor_intents '
                'WHERE note_id=%s AND rev=2', (transient,),
            ).fetchone()['n'], 1)
            self.assertEqual(c.execute(
                'SELECT state FROM note_heading_anchors WHERE note_id=%s AND anchor_id=%s',
                (transient, old_a),
            ).fetchone()['state'], 'live')
        recovered = self.http(OWNER, 'GET', f'/api/notes/{transient}/headings')
        self.assertEqual(recovered.status_code, 200, recovered.text)
        self.assertEqual(recovered.json()['rev'], 2)
        self.assertEqual(recovered.json()['headings'][0]['anchor_id'], old_a)
        self.assertEqual(
            self.http(OWNER, 'GET', f'/api/notes/{transient}/headings/{old_a}').status_code,
            200,
        )

        # Generic/bucket 404 and NotFound codes are inconclusive, not key loss.
        for error_code in ('NoSuchBucket', '404', 'NotFound'):
            with self.subTest(error_code=error_code):
                bucket = self.save_note('# B\nold\n')
                old_b = self.anchor_for(bucket, 'B')
                self.update_note(bucket, '# B\nnew\n')
                bucket_error = ClientError(
                    {'Error': {'Code': error_code},
                     'ResponseMetadata': {'HTTPStatusCode': 404}},
                    'GetObject',
                )
                with patch.object(self.fake_s3, 'get_object', side_effect=bucket_error):
                    pending_bucket = self.http(
                        OWNER, 'GET', f'/api/notes/{bucket}/headings',
                    )
                self.assertEqual(pending_bucket.status_code, 202, pending_bucket.text)
                with self.db() as c:
                    self.assertEqual(int(c.execute(
                        'SELECT evaluated_rev FROM note_heading_anchor_status '
                        'WHERE note_id=%s', (bucket,),
                    ).fetchone()['evaluated_rev']), 1)
                    self.assertEqual(c.execute(
                        'SELECT count(*) AS n FROM note_heading_anchor_intents '
                        'WHERE note_id=%s AND rev=2', (bucket,),
                    ).fetchone()['n'], 1)
                    self.assertEqual(c.execute(
                        'SELECT state FROM note_heading_anchors '
                        'WHERE note_id=%s AND anchor_id=%s', (bucket, old_b),
                    ).fetchone()['state'], 'live')
                recovered_bucket = self.http(
                    OWNER, 'GET', f'/api/notes/{bucket}/headings',
                )
                self.assertEqual(recovered_bucket.status_code, 200, recovered_bucket.text)
                self.assertEqual(
                    recovered_bucket.json()['headings'][0]['anchor_id'], old_b,
                )

        # A truncated stream is retryable too, closes its stream, and preserves ID.
        short = self.save_note('# S\nold\n')
        old_s = self.anchor_for(short, 'S')
        self.update_note(short, '# S\nnew\n')
        with self.db() as c:
            short_key = c.execute(
                'SELECT object_key FROM versions WHERE note_id=%s AND rev=1',
                (short,),
            ).fetchone()['object_key']
        short_data = self.fake_s3.objects[short_key]
        self.assertEqual(len(short_data), 8)
        stream = ShortObjectStream(short_data, limit=4)
        with patch.object(
            self.fake_s3, 'get_object',
            return_value={'Body': stream, 'ContentLength': len(short_data)},
        ):
            pending_short = self.http(
                OWNER, 'GET', f'/api/notes/{short}/headings',
            )
        self.assertEqual(pending_short.status_code, 202, pending_short.text)
        self.assertTrue(stream.closed)
        with self.db() as c:
            self.assertEqual(int(c.execute(
                'SELECT evaluated_rev FROM note_heading_anchor_status WHERE note_id=%s',
                (short,),
            ).fetchone()['evaluated_rev']), 1)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_heading_anchor_intents '
                'WHERE note_id=%s AND rev=2', (short,),
            ).fetchone()['n'], 1)
            self.assertEqual(c.execute(
                'SELECT state FROM note_heading_anchors WHERE note_id=%s AND anchor_id=%s',
                (short, old_s),
            ).fetchone()['state'], 'live')
        recovered_short = self.http(OWNER, 'GET', f'/api/notes/{short}/headings')
        self.assertEqual(recovered_short.status_code, 200, recovered_short.text)
        self.assertEqual(
            recovered_short.json()['headings'][0]['anchor_id'], old_s,
        )
        self.assertEqual(
            self.http(OWNER, 'GET', f'/api/notes/{short}/headings/{old_s}').status_code,
            200,
        )

        # Confirmed NoSuchKey loss establishes a fresh baseline retiring old IDs.
        missing = self.save_note('# M\nold\n')
        old_m = self.anchor_for(missing, 'M')
        self.update_note(missing, '# M\nnew\n')
        missing_error = ClientError(
            {'Error': {'Code': 'NoSuchKey'},
             'ResponseMetadata': {'HTTPStatusCode': 404}},
            'GetObject',
        )
        with patch.object(self.fake_s3, 'get_object', side_effect=missing_error):
            response = self.http(OWNER, 'GET', f'/api/notes/{missing}/headings')
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['rev'], 2)
        self.assertNotEqual(response.json()['headings'][0]['anchor_id'], old_m)
        retired = self.http(OWNER, 'GET', f'/api/notes/{missing}/headings/{old_m}')
        self.assertEqual(retired.status_code, 410)
        self.assertEqual(retired.json()['state'], 'ambiguous')

    def test_crossing_move_prepend_and_pure_parent_rename_api(self):
        crossing = self.save_note('# B\nb\n# A\nold\n# C\nc\n# D\nd\n# E\ne\n')
        crossing_heads = {
            h['title']: h['anchor_id']
            for h in self.get_headings(crossing)['headings']
        }
        self.update_note(
            crossing, '# D\nd\n# A\nunrelated\n# B\nb\n# C\nc\n# E\ne\n',
        )
        crossing_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(crossing)['headings']
        }
        self.assertNotEqual(crossing_after['A'], crossing_heads['A'])
        retired = self.http(
            OWNER, 'GET',
            f'/api/notes/{crossing}/headings/{crossing_heads["A"]}',
        )
        self.assertEqual(retired.status_code, 410)
        self.assertEqual(retired.json()['state'], 'ambiguous')

        prepended = self.save_note('# B\nb\n# A\nold\n# C\nc\n')
        prepended_a = self.anchor_for(prepended, 'A')
        self.update_note(prepended, '# New\nn\n# B\nb\n# A\nedited\n# C\nc\n')
        prepended_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(prepended)['headings']
        }
        self.assertEqual(prepended_after['A'], prepended_a)
        self.assertEqual(
            self.http(
                OWNER, 'GET', f'/api/notes/{prepended}/headings/{prepended_a}',
            ).status_code, 200,
        )

        top_rename = self.save_note('# P\n## X\nalpha\n## Y\nbeta\n')
        top_before = {
            h['title']: h['anchor_id']
            for h in self.get_headings(top_rename)['headings']
        }
        self.update_note(top_rename, '# Renamed\n## X\nalpha\n## Y\nbeta\n')
        top_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(top_rename)['headings']
        }
        self.assertEqual(top_after['Renamed'], top_before['P'])
        self.assertEqual(top_after['X'], top_before['X'])
        self.assertEqual(top_after['Y'], top_before['Y'])

        nested_rename = self.save_note(
            '# Book\nbook\n## P\n### X\nalpha\n### Y\nbeta\n'
        )
        nested_before = {
            h['title']: h['anchor_id']
            for h in self.get_headings(nested_rename)['headings']
        }
        self.update_note(
            nested_rename,
            '# Book\nbook\n## Renamed\n### X\nalpha\n### Y\nbeta\n',
        )
        nested_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(nested_rename)['headings']
        }
        self.assertEqual(nested_after['Book'], nested_before['Book'])
        self.assertEqual(nested_after['Renamed'], nested_before['P'])
        self.assertEqual(nested_after['X'], nested_before['X'])
        self.assertEqual(nested_after['Y'], nested_before['Y'])

        reparented = self.save_note('# Left\nleft\n## Child\nold\n')
        reparented_child = self.anchor_for(reparented, 'Child')
        self.update_note(
            reparented,
            '# Left\nleft\n# Right\nright\n## Child\nunrelated\n',
        )
        reparented_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(reparented)['headings']
        }
        self.assertNotEqual(reparented_after['Child'], reparented_child)
        retired_child = self.http(
            OWNER, 'GET',
            f'/api/notes/{reparented}/headings/{reparented_child}',
        )
        self.assertEqual(retired_child.status_code, 410)
        self.assertEqual(retired_child.json()['state'], 'ambiguous')

        siblings = self.save_note('# Root\n## A\nold\n## B\nold2\n')
        siblings_before = {
            h['title']: h['anchor_id']
            for h in self.get_headings(siblings)['headings']
        }
        self.update_note(siblings, '# Root\n## B\nedited2\n## A\nedited\n')
        siblings_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(siblings)['headings']
        }
        self.assertEqual(siblings_after['Root'], siblings_before['Root'])
        self.assertNotEqual(siblings_after['A'], siblings_before['A'])
        self.assertNotEqual(siblings_after['B'], siblings_before['B'])
        self.assertEqual(
            self.http(
                OWNER, 'GET',
                f'/api/notes/{siblings}/headings/{siblings_before["Root"]}',
            ).status_code, 200,
        )
        for old_id in (siblings_before['A'], siblings_before['B']):
            retired = self.http(
                OWNER, 'GET', f'/api/notes/{siblings}/headings/{old_id}',
            )
            self.assertEqual(retired.status_code, 410)
            self.assertEqual(retired.json()['state'], 'ambiguous')

    def test_prose_child_transfers_and_renamed_child_api(self):
        wrappers = '# Book\nbook\n## Root\nroot\n'
        split_old = wrappers + '### P\nprose\n#### Y\nbeta\n'
        split_new = wrappers + '### P\nprose\n### Q\nqbody\n#### Y\nbeta\n'
        split_note = self.save_note(split_old)
        split_before = {
            h['title']: h['anchor_id']
            for h in self.get_headings(split_note)['headings']
        }
        self.update_note(split_note, split_new)
        split_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(split_note)['headings']
        }
        self.assertEqual(split_after['Book'], split_before['Book'])
        self.assertEqual(split_after['Root'], split_before['Root'])
        self.assertEqual(split_after['Y'], split_before['Y'])
        self.assertNotEqual(split_after['P'], split_before['P'])
        self.assertNotEqual(split_after['Q'], split_before['P'])
        retired = self.http(
            OWNER, 'GET',
            f'/api/notes/{split_note}/headings/{split_before["P"]}',
        )
        self.assertEqual(retired.status_code, 410)
        self.assertEqual(retired.json()['state'], 'ambiguous')

        merge_note = self.save_note(split_new)
        merge_before = {
            h['title']: h['anchor_id']
            for h in self.get_headings(merge_note)['headings']
        }
        self.update_note(merge_note, split_old)
        merge_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(merge_note)['headings']
        }
        self.assertEqual(merge_after['Book'], merge_before['Book'])
        self.assertEqual(merge_after['Root'], merge_before['Root'])
        self.assertEqual(merge_after['Y'], merge_before['Y'])
        self.assertNotEqual(merge_after['P'], merge_before['P'])
        for old_key in ('P', 'Q'):
            retired = self.http(
                OWNER, 'GET',
                f'/api/notes/{merge_note}/headings/{merge_before[old_key]}',
            )
            self.assertEqual(retired.status_code, 410)
            self.assertEqual(retired.json()['state'], 'ambiguous')

        renamed_note = self.save_note('# P\n## X\nalpha\n## Y\nbeta\n')
        renamed_before = {
            h['title']: h['anchor_id']
            for h in self.get_headings(renamed_note)['headings']
        }
        self.update_note(renamed_note, '# P\n## X\nalpha\n# Q\n## New Y\nbeta\n')
        renamed_after = {
            h['title']: h['anchor_id']
            for h in self.get_headings(renamed_note)['headings']
        }
        self.assertEqual(renamed_after['X'], renamed_before['X'])
        self.assertEqual(renamed_after['New Y'], renamed_before['Y'])
        self.assertNotEqual(renamed_after['P'], renamed_before['P'])
        self.assertNotEqual(renamed_after['Q'], renamed_before['P'])
        retired_p = self.http(
            OWNER, 'GET',
            f'/api/notes/{renamed_note}/headings/{renamed_before["P"]}',
        )
        self.assertEqual(retired_p.status_code, 410)
        self.assertEqual(retired_p.json()['state'], 'ambiguous')

    def test_deep_nested_split_merge_and_outer_ancestors_api(self):
        nested_cases = [
            ['Root'],
            ['Book', 'Root'],
            ['Library', 'Book', 'Root'],
        ]
        for wrappers in nested_cases:
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                p_heading = f'{"#" * p_level} P\npbody\n'
                x_heading = f'{"#" * child_level} X\nalpha\n'
                q_heading = f'{"#" * p_level} Q\nqbody\n'
                y_heading = f'{"#" * child_level} Y\nbeta\n'
                split_old = prefix + p_heading + x_heading + y_heading
                split_new = prefix + p_heading + x_heading + q_heading + y_heading

                note = self.save_note(split_old)
                before = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(note)['headings']
                }
                self.update_note(note, split_new)
                after = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(note)['headings']
                }
                for name in wrappers:
                    self.assertEqual(after[name], before[name])
                self.assertEqual(after['X'], before['X'])
                self.assertEqual(after['Y'], before['Y'])
                self.assertNotEqual(after['P'], before['P'])
                self.assertNotEqual(after['Q'], before['P'])
                retired_p = self.http(
                    OWNER, 'GET', f'/api/notes/{note}/headings/{before["P"]}',
                )
                self.assertEqual(retired_p.status_code, 410)
                self.assertEqual(retired_p.json()['state'], 'ambiguous')

                merge_note = self.save_note(split_new)
                merge_before = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(merge_note)['headings']
                }
                self.update_note(merge_note, split_old)
                merge_after = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(merge_note)['headings']
                }
                for name in wrappers:
                    self.assertEqual(merge_after[name], merge_before[name])
                self.assertEqual(merge_after['X'], merge_before['X'])
                self.assertEqual(merge_after['Y'], merge_before['Y'])
                self.assertNotEqual(merge_after['P'], merge_before['P'])
                for old_key in ('P', 'Q'):
                    retired = self.http(
                        OWNER, 'GET',
                        f'/api/notes/{merge_note}/headings/{merge_before[old_key]}',
                    )
                    self.assertEqual(retired.status_code, 410)
                    self.assertEqual(retired.json()['state'], 'ambiguous')

    def test_edited_child_promotion_demotion_and_intact_swap_root_api(self):
        for wrappers in ([], ['Root'], ['Book', 'Root']):
            with self.subTest(edited_child=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                p_heading = f'{"#" * p_level} P\npbody\n'
                x_old = f'{"#" * child_level} X\nalpha\n'
                x_edited = f'{"#" * child_level} X\nalpha edited\n'
                y_heading = f'{"#" * child_level} Y\nbeta\n'
                q_heading = f'{"#" * p_level} Q\nqbody\n'
                split_old = prefix + p_heading + x_old + y_heading
                split_new = prefix + p_heading + x_edited + q_heading + y_heading
                merge_old = split_new
                merge_new = prefix + p_heading + x_edited + y_heading

                note = self.save_note(split_old)
                before = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(note)['headings']
                }
                self.update_note(note, split_new)
                after = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(note)['headings']
                }
                for name in wrappers:
                    self.assertEqual(after[name], before[name])
                self.assertEqual(after['X'], before['X'])
                self.assertEqual(after['Y'], before['Y'])
                self.assertNotEqual(after['P'], before['P'])
                self.assertNotEqual(after['Q'], before['P'])
                retired = self.http(
                    OWNER, 'GET', f'/api/notes/{note}/headings/{before["P"]}',
                )
                self.assertEqual(retired.status_code, 410)
                self.assertEqual(retired.json()['state'], 'ambiguous')

                merge_note = self.save_note(merge_old)
                merge_before = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(merge_note)['headings']
                }
                self.update_note(merge_note, merge_new)
                merge_after = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(merge_note)['headings']
                }
                for name in wrappers:
                    self.assertEqual(merge_after[name], merge_before[name])
                self.assertEqual(merge_after['X'], merge_before['X'])
                self.assertEqual(merge_after['Y'], merge_before['Y'])
                self.assertNotEqual(merge_after['P'], merge_before['P'])
                for key in ('P', 'Q'):
                    retired = self.http(
                        OWNER, 'GET',
                        f'/api/notes/{merge_note}/headings/{merge_before[key]}',
                    )
                    self.assertEqual(retired.status_code, 410)
                    self.assertEqual(retired.json()['state'], 'ambiguous')

        for wrappers in ([], ['Root'], ['Book', 'Root'], ['Library', 'Book', 'Root']):
            with self.subTest(promotion=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                p_heading = f'{"#" * p_level} P\npbody\n'
                x_heading = f'{"#" * child_level} X\nalpha\n'
                y_child = f'{"#" * child_level} Y\nbeta\n'
                y_promoted = f'{"#" * p_level} Y\nbeta\n'
                promote_old = prefix + p_heading + x_heading + y_child
                promote_new = prefix + p_heading + x_heading + y_promoted

                note = self.save_note(promote_old)
                before = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(note)['headings']
                }
                self.update_note(note, promote_new)
                after = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(note)['headings']
                }
                for name in wrappers:
                    self.assertEqual(after[name], before[name])
                self.assertEqual(after['X'], before['X'])
                self.assertEqual(after['Y'], before['Y'])
                self.assertNotEqual(after['P'], before['P'])
                retired = self.http(
                    OWNER, 'GET', f'/api/notes/{note}/headings/{before["P"]}',
                )
                self.assertEqual(retired.status_code, 410)
                self.assertEqual(retired.json()['state'], 'ambiguous')

                demote_note = self.save_note(promote_new)
                demote_before = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(demote_note)['headings']
                }
                self.update_note(demote_note, promote_old)
                demote_after = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(demote_note)['headings']
                }
                for name in wrappers:
                    self.assertEqual(demote_after[name], demote_before[name])
                self.assertEqual(demote_after['X'], demote_before['X'])
                self.assertEqual(demote_after['Y'], demote_before['Y'])
                self.assertNotEqual(demote_after['P'], demote_before['P'])
                retired = self.http(
                    OWNER, 'GET',
                    f'/api/notes/{demote_note}/headings/{demote_before["P"]}',
                )
                self.assertEqual(retired.status_code, 410)
                self.assertEqual(retired.json()['state'], 'ambiguous')

        for prose in ('', 'rootprose\n'):
            with self.subTest(swap_prose=bool(prose)):
                swap = self.save_note(
                    f'# Root\n{prose}## A\nold\n## B\nold2\n'
                )
                swap_before = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(swap)['headings']
                }
                self.update_note(
                    swap, f'# Root\n{prose}## B\nold2\n## A\nold\n',
                )
                swap_after = {
                    h['title']: h['anchor_id']
                    for h in self.get_headings(swap)['headings']
                }
                self.assertEqual(swap_after, swap_before)
                self.assertEqual(self.http(
                    OWNER, 'GET',
                    f'/api/notes/{swap}/headings/{swap_before["Root"]}',
                ).status_code, 200)

    def test_round6_repeated_body_promotions_prose_split_duplicate_and_reversal_api(self):
        # P1.1: unrelated repeated body still exposes the split and merge.
        old_body = '# P\n## X\nalpha\n## Y\nbeta\n# Other\nbeta\n'
        split_body = (
            '# P\n## X\nalpha\n# Q\nqbody\n'
            '## Y\nbeta\n# Other\nbeta\n'
        )
        split_note = self.save_note(old_body)
        split_before = self.headings_by_title(split_note)
        self.update_note(split_note, split_body)
        split_after = self.headings_by_title(split_note)
        self.assertEqual(split_after['X'], split_before['X'])
        self.assertEqual(split_after['Other'], split_before['Other'])
        self.assertNotEqual(split_after['P'], split_before['P'])
        self.assertNotEqual(split_after['Q'], split_before['P'])
        self.assertNotEqual(split_after['Y'], split_before['Y'])
        self.assertNotEqual(split_after['Y'], split_before['P'])
        self.assert_live(split_note, split_before['X'])
        self.assert_live(split_note, split_before['Other'])
        self.assert_retired_ambiguous(split_note, split_before['P'])
        self.assert_retired_ambiguous(split_note, split_before['Y'])

        merge_note = self.save_note(split_body)
        merge_before = self.headings_by_title(merge_note)
        self.update_note(merge_note, old_body)
        merge_after = self.headings_by_title(merge_note)
        self.assertEqual(merge_after['X'], merge_before['X'])
        self.assertEqual(merge_after['Other'], merge_before['Other'])
        self.assertNotEqual(merge_after['P'], merge_before['P'])
        self.assertNotEqual(merge_after['Y'], merge_before['Y'])
        self.assert_live(merge_note, merge_before['X'])
        self.assert_live(merge_note, merge_before['Other'])
        for key in ('P', 'Q', 'Y'):
            self.assert_retired_ambiguous(merge_note, merge_before[key])

        # P1.2: both promoted/demoted children retire P, preserving X, Y, Root.
        for wrappers in ([], ['Root'], ['Book', 'Root']):
            with self.subTest(both_children=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                old_body = (
                    prefix + f'{"#" * p_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * child_level} Y\nbeta\n'
                )
                promoted_body = (
                    prefix + f'{"#" * p_level} P\nunrelated\n'
                    + f'{"#" * p_level} X\nalpha\n'
                    + f'{"#" * p_level} Y\nbeta\n'
                )
                promote_note = self.save_note(old_body)
                promote_before = self.headings_by_title(promote_note)
                self.update_note(promote_note, promoted_body)
                promote_after = self.headings_by_title(promote_note)
                for name in wrappers:
                    self.assertEqual(promote_after[name], promote_before[name])
                self.assertEqual(promote_after['X'], promote_before['X'])
                self.assertEqual(promote_after['Y'], promote_before['Y'])
                self.assertNotEqual(promote_after['P'], promote_before['P'])
                self.assert_retired_ambiguous(promote_note, promote_before['P'])

                demote_note = self.save_note(promoted_body)
                demote_before = self.headings_by_title(demote_note)
                self.update_note(demote_note, old_body)
                demote_after = self.headings_by_title(demote_note)
                for name in wrappers:
                    self.assertEqual(demote_after[name], demote_before[name])
                self.assertEqual(demote_after['X'], demote_before['X'])
                self.assertEqual(demote_after['Y'], demote_before['Y'])
                self.assertNotEqual(demote_after['P'], demote_before['P'])
                self.assert_retired_ambiguous(demote_note, demote_before['P'])

        # P1.3: direct prose split into a child retires P in both directions.
        for wrappers in ([], ['Root']):
            with self.subTest(prose_split=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                old_body = prefix + f'{"#" * p_level} P\nalpha\nbeta\n'
                split_body = (
                    prefix + f'{"#" * p_level} P\nalpha\n'
                    + f'{"#" * child_level} New\nbeta\n'
                )
                prose_note = self.save_note(old_body)
                prose_before = self.headings_by_title(prose_note)
                self.update_note(prose_note, split_body)
                prose_after = self.headings_by_title(prose_note)
                for name in wrappers:
                    self.assertEqual(prose_after[name], prose_before[name])
                self.assertNotEqual(prose_after['P'], prose_before['P'])
                self.assertNotEqual(prose_after['New'], prose_before['P'])
                self.assert_retired_ambiguous(prose_note, prose_before['P'])

                prose_merge_note = self.save_note(split_body)
                prose_merge_before = self.headings_by_title(prose_merge_note)
                self.update_note(prose_merge_note, old_body)
                prose_merge_after = self.headings_by_title(prose_merge_note)
                for name in wrappers:
                    self.assertEqual(
                        prose_merge_after[name], prose_merge_before[name],
                    )
                self.assertNotEqual(
                    prose_merge_after['P'], prose_merge_before['P'],
                )
                self.assertNotEqual(
                    prose_merge_after['P'], prose_merge_before['New'],
                )
                for key in ('P', 'New'):
                    self.assert_retired_ambiguous(
                        prose_merge_note, prose_merge_before[key],
                    )

        # P2: duplicate title outside the matched parent keeps Left/Notes.
        dup_old = (
            '# Left\n## A\nfirst\n## Notes\none\n## B\nsecond\n'
            '# Right\n## Notes\ntwo\n'
        )
        dup_new = (
            '# Left\n## A\nfirst\n## Notes\none edited\n## B\nsecond\n'
            '# Right\n## Notes\ntwo\n'
        )
        dup_note = self.save_note(dup_old)
        dup_before = self.get_headings(dup_note)['headings']
        self.update_note(dup_note, dup_new)
        dup_after = self.get_headings(dup_note)['headings']
        self.assertEqual(
            [heading['title'] for heading in dup_after],
            ['Left', 'A', 'Notes', 'B', 'Right', 'Notes'],
        )
        self.assertEqual(
            [heading['anchor_id'] for heading in dup_after],
            [heading['anchor_id'] for heading in dup_before],
        )
        for index in range(len(dup_before)):
            self.assert_live(dup_note, dup_before[index]['anchor_id'])

        # A genuine duplicate-title tie in the same parent scope stays ambiguous.
        tie_old = (
            '# Left\n## A\nfirst\n## Notes\none\n## Notes\ntwo\n'
            '## B\nsecond\n'
        )
        tie_new = (
            '# Left\n## A\nfirst\n## Notes\none edited\n'
            '## Notes\ntwo edited\n## B\nsecond\n'
        )
        tie_note = self.save_note(tie_old)
        tie_before = self.get_headings(tie_note)['headings']
        self.update_note(tie_note, tie_new)
        tie_after = self.get_headings(tie_note)['headings']
        self.assertEqual(
            [heading['title'] for heading in tie_after],
            ['Left', 'A', 'Notes', 'Notes', 'B'],
        )
        for index in (0, 1, 4):
            self.assertEqual(
                tie_after[index]['anchor_id'], tie_before[index]['anchor_id'],
            )
        old_notes = {
            tie_before[2]['anchor_id'], tie_before[3]['anchor_id'],
        }
        new_notes = {
            tie_after[2]['anchor_id'], tie_after[3]['anchor_id'],
        }
        self.assertEqual(old_notes & new_notes, set())
        for old_id in old_notes:
            self.assert_retired_ambiguous(tie_note, old_id)

        # P3: no-prose edited-X reversal relies on X's parent-scoped range match.
        split_old = '# P\n## X\nalpha\n## Y\nbeta\n'
        split_new = (
            '# P\n## X\nalpha edited\n# Q\n## Y\nbeta\n'
        )
        edited_note = self.save_note(split_old)
        edited_before = self.headings_by_title(edited_note)
        self.update_note(edited_note, split_new)
        edited_after = self.headings_by_title(edited_note)
        self.assertEqual(edited_after['X'], edited_before['X'])
        self.assertEqual(edited_after['Y'], edited_before['Y'])
        self.assertNotEqual(edited_after['P'], edited_before['P'])
        self.assertNotEqual(edited_after['Q'], edited_before['P'])
        self.assert_retired_ambiguous(edited_note, edited_before['P'])

        reversal_note = self.save_note(split_new)
        reversal_before = self.headings_by_title(reversal_note)
        self.update_note(reversal_note, split_old)
        reversal_after = self.headings_by_title(reversal_note)
        self.assertEqual(reversal_after['X'], reversal_before['X'])
        self.assertEqual(reversal_after['Y'], reversal_before['Y'])
        self.assertNotEqual(reversal_after['P'], reversal_before['P'])
        self.assertNotEqual(reversal_after['P'], reversal_before['Q'])
        self.assert_live(reversal_note, reversal_before['X'])
        self.assert_live(reversal_note, reversal_before['Y'])
        for key in ('P', 'Q'):
            self.assert_retired_ambiguous(reversal_note, reversal_before[key])

    def test_round7_body_rotation_and_prose_child_merge_api(self):
        # P1.1: both three-way rotations conflict all three headings.
        for wrappers in ([], ['Root']):
            with self.subTest(rotation_wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                level = len(wrappers) + 1
                old_body = (
                    prefix
                    + f'{"#" * level} A\none\n'
                    + f'{"#" * level} B\ntwo\n'
                    + f'{"#" * level} C\nthree\n'
                )
                rotations = (
                    prefix
                    + f'{"#" * level} A\nthree\n'
                    + f'{"#" * level} B\none\n'
                    + f'{"#" * level} C\ntwo\n',
                    prefix
                    + f'{"#" * level} A\ntwo\n'
                    + f'{"#" * level} B\nthree\n'
                    + f'{"#" * level} C\none\n',
                )
                for rotated_body in rotations:
                    with self.subTest(wrappers=wrappers, body=rotated_body):
                        note = self.save_note(old_body)
                        before = self.headings_by_title(note)
                        self.update_note(note, rotated_body)
                        after = self.headings_by_title(note)
                        for name in wrappers:
                            self.assertEqual(after[name], before[name])
                            self.assert_live(note, before[name])
                        for name in ('A', 'B', 'C'):
                            self.assertNotEqual(after[name], before[name])
                            self.assert_retired_ambiguous(note, before[name])

        # P1.2: merging Q prose into P with retained child X retires both.
        for wrappers in ([], ['Root']):
            with self.subTest(merge_wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                parent_level = len(wrappers) + 1
                child_level = parent_level + 1
                split_body = (
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * parent_level} Q\nbeta\n'
                )
                merged_body = (
                    prefix
                    + f'{"#" * parent_level} P\nbeta\n'
                    + f'{"#" * child_level} X\nalpha\n'
                )
                merge_note = self.save_note(split_body)
                merge_before = self.headings_by_title(merge_note)
                self.update_note(merge_note, merged_body)
                merge_after = self.headings_by_title(merge_note)
                for name in wrappers:
                    self.assertEqual(merge_after[name], merge_before[name])
                    self.assert_live(merge_note, merge_before[name])
                self.assertEqual(merge_after['X'], merge_before['X'])
                self.assert_live(merge_note, merge_before['X'])
                self.assertNotEqual(merge_after['P'], merge_before['P'])
                for key in ('P', 'Q'):
                    self.assert_retired_ambiguous(merge_note, merge_before[key])

                split_note = self.save_note(merged_body)
                split_before = self.headings_by_title(split_note)
                self.update_note(split_note, split_body)
                split_after = self.headings_by_title(split_note)
                for name in wrappers:
                    self.assertEqual(split_after[name], split_before[name])
                    self.assert_live(split_note, split_before[name])
                self.assertEqual(split_after['X'], split_before['X'])
                self.assert_live(split_note, split_before['X'])
                self.assertNotEqual(split_after['P'], split_before['P'])
                self.assertNotEqual(split_after['Q'], split_before['P'])
                self.assert_retired_ambiguous(split_note, split_before['P'])

    def test_round7_container_promotion_and_interval_duplicates_api(self):
        # P2.1 Repro A: inserted/removed Group under Root preserves Root.
        for wrappers in (['Root'], ['Book', 'Root']):
            for root_prose in ('', 'rootbody\n'):
                with self.subTest(
                    wrappers=wrappers, root_prose=bool(root_prose),
                ):
                    prefix = ''
                    for index, name in enumerate(wrappers[:-1]):
                        level = index + 1
                        prefix += f'{"#" * level} {name}\n{name}body\n'
                    root_level = len(wrappers)
                    root_name = wrappers[-1]
                    prefix += f'{"#" * root_level} {root_name}\n'
                    if root_prose:
                        prefix += root_prose
                    child_level = root_level + 1
                    old_body = (
                        prefix
                        + f'{"#" * child_level} A\nfoo\n'
                        + f'{"#" * child_level} B\nbar\n'
                    )
                    grouped_body = (
                        prefix
                        + f'{"#" * child_level} Group\ngbody\n'
                        + f'{"#" * (child_level + 1)} A\nfoo\n'
                        + f'{"#" * (child_level + 1)} B\nbar\n'
                    )
                    group_note = self.save_note(old_body)
                    group_before = self.headings_by_title(group_note)
                    self.update_note(group_note, grouped_body)
                    group_after = self.headings_by_title(group_note)
                    self.assertEqual(
                        group_after[root_name], group_before[root_name],
                    )
                    self.assertEqual(group_after['A'], group_before['A'])
                    self.assertEqual(group_after['B'], group_before['B'])
                    for name in wrappers:
                        self.assertEqual(group_after[name], group_before[name])
                        self.assert_live(group_note, group_before[name])
                    self.assert_live(group_note, group_before['A'])
                    self.assert_live(group_note, group_before['B'])

                    ungroup_note = self.save_note(grouped_body)
                    ungroup_before = self.headings_by_title(ungroup_note)
                    self.update_note(ungroup_note, old_body)
                    ungroup_after = self.headings_by_title(ungroup_note)
                    self.assertEqual(
                        ungroup_after[root_name], ungroup_before[root_name],
                    )
                    self.assertNotIn('Group', ungroup_after)
                    for name in wrappers:
                        self.assertEqual(
                            ungroup_after[name], ungroup_before[name],
                        )
                        self.assert_live(ungroup_note, ungroup_before[name])
                    self.assertEqual(ungroup_after['A'], ungroup_before['A'])
                    self.assertEqual(ungroup_after['B'], ungroup_before['B'])

        # P2.1 Repro B: renaming P during promotion preserves Root both ways.
        for p_prose in ('', 'pbody\n'):
            with self.subTest(rename_promotion=bool(p_prose)):
                old_body = (
                    '# Root\nrootbody\n## P\n'
                    + p_prose
                    + '### X\nalpha\n### Y\nbeta\n'
                )
                promoted_body = (
                    '# Root\nrootbody\n## Renamed\n'
                    + p_prose
                    + '### X\nalpha\n## Y\nbeta\n'
                )
                promoted_note = self.save_note(old_body)
                promoted_before = self.headings_by_title(promoted_note)
                self.update_note(promoted_note, promoted_body)
                promoted_after = self.headings_by_title(promoted_note)
                self.assertEqual(
                    promoted_after['Root'], promoted_before['Root'],
                )
                self.assertEqual(
                    promoted_after['X'], promoted_before['X'],
                )
                self.assertEqual(
                    promoted_after['Y'], promoted_before['Y'],
                )
                self.assertNotEqual(
                    promoted_after['Renamed'], promoted_before['P'],
                )
                self.assert_live(promoted_note, promoted_before['Root'])
                self.assert_retired_ambiguous(promoted_note, promoted_before['P'])

                reversed_note = self.save_note(promoted_body)
                reversed_before = self.headings_by_title(reversed_note)
                self.update_note(reversed_note, old_body)
                reversed_after = self.headings_by_title(reversed_note)
                self.assertEqual(
                    reversed_after['Root'], reversed_before['Root'],
                )
                self.assertEqual(
                    reversed_after['X'], reversed_before['X'],
                )
                self.assertEqual(
                    reversed_after['Y'], reversed_before['Y'],
                )
                self.assertNotEqual(
                    reversed_after['P'], reversed_before['Renamed'],
                )
                self.assert_live(reversed_note, reversed_before['Root'])
                self.assert_retired_ambiguous(
                    reversed_note, reversed_before['Renamed'],
                )

        # P2.2: duplicate titles in distinct proven intervals keep their IDs.
        dup_old = (
            '# Root\n## A\nfirst\n## Notes\none\n## B\nsecond\n'
            '## Notes\ntwo\n## C\nthird\n'
        )
        for edited_body in (
            '# Root\n## A\nfirst\n## Notes\none edited\n## B\nsecond\n'
            '## Notes\ntwo\n## C\nthird\n',
            '# Root\n## A\nfirst\n## Notes\none edited\n## B\nsecond\n'
            '## Notes\ntwo edited\n## C\nthird\n',
        ):
            with self.subTest(distinct_intervals=edited_body):
                interval_note = self.save_note(dup_old)
                interval_before = self.get_headings(interval_note)['headings']
                self.update_note(interval_note, edited_body)
                interval_after = self.get_headings(interval_note)['headings']
                self.assertEqual(
                    [heading['anchor_id'] for heading in interval_after],
                    [heading['anchor_id'] for heading in interval_before],
                )
                for index in (0, 2, 4):
                    self.assert_live(
                        interval_note, interval_before[index]['anchor_id'],
                    )

        # Genuine same-interval duplicate tie stays ambiguous.
        tie_old = (
            '# Root\n## A\nfirst\n## Notes\none\n## Notes\ntwo\n'
            '## B\nsecond\n'
        )
        tie_new = (
            '# Root\n## A\nfirst\n## Notes\none edited\n'
            '## Notes\ntwo edited\n## B\nsecond\n'
        )
        tie_note = self.save_note(tie_old)
        tie_before = self.get_headings(tie_note)['headings']
        self.update_note(tie_note, tie_new)
        tie_after = self.get_headings(tie_note)['headings']
        self.assertEqual(
            [heading['title'] for heading in tie_after],
            ['Root', 'A', 'Notes', 'Notes', 'B'],
        )
        for index in (0, 1, 4):
            self.assertEqual(
                tie_after[index]['anchor_id'], tie_before[index]['anchor_id'],
            )
        old_notes = {
            tie_before[2]['anchor_id'], tie_before[3]['anchor_id'],
        }
        new_notes = {
            tie_after[2]['anchor_id'], tie_after[3]['anchor_id'],
        }
        self.assertEqual(old_notes & new_notes, set())
        for old_id in old_notes:
            self.assert_retired_ambiguous(tie_note, old_id)

    def test_round8_enclosing_prose_edited_branch_and_common_token_api(self):
        # P1.1: enclosing P's own prose transfer into New still retires P/Q.
        for wrappers in ([], ['Root']):
            with self.subTest(enclosing_prose=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                parent_level = len(wrappers) + 1
                child_level = parent_level + 1
                old_body = (
                    prefix
                    + f'{"#" * parent_level} P\nalpha\n'
                    + f'{"#" * parent_level} Q\nbeta\n'
                )
                new_body = (
                    prefix
                    + f'{"#" * parent_level} P\nunrelated\n'
                    + f'{"#" * child_level} New\nalpha\nbeta\n'
                )
                note = self.save_note(old_body)
                before = self.headings_by_title(note)
                self.update_note(note, new_body)
                after = self.headings_by_title(note)
                for name in wrappers:
                    self.assertEqual(after[name], before[name])
                    self.assert_live(note, before[name])
                self.assertNotEqual(after['P'], before['P'])
                self.assertNotEqual(after['New'], before['P'])
                for key in ('P', 'Q'):
                    self.assert_retired_ambiguous(note, before[key])

        # P1.2: edited intermediate Y still attributes Z crossing P <-> Q.
        for wrappers in ([], ['Root']):
            with self.subTest(edited_branch=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                parent_level = len(wrappers) + 1
                child_level = parent_level + 1
                grandchild_level = child_level + 1
                old_body = (
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * child_level} Y\nbeta\n'
                    + f'{"#" * grandchild_level} Z\nstable\n'
                )
                edited_body = (
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * parent_level} Q\n'
                    + f'{"#" * child_level} Y\nbeta\nedited\n'
                    + f'{"#" * grandchild_level} Z\nstable\n'
                )
                split_note = self.save_note(old_body)
                split_before = self.headings_by_title(split_note)
                self.update_note(split_note, edited_body)
                split_after = self.headings_by_title(split_note)
                for name in wrappers:
                    self.assertEqual(split_after[name], split_before[name])
                    self.assert_live(split_note, split_before[name])
                self.assertEqual(split_after['X'], split_before['X'])
                self.assertEqual(split_after['Z'], split_before['Z'])
                self.assertNotEqual(split_after['P'], split_before['P'])
                self.assertNotEqual(split_after['Q'], split_before['P'])
                self.assertNotEqual(split_after['Y'], split_before['Y'])
                self.assert_live(split_note, split_before['X'])
                self.assert_live(split_note, split_before['Z'])
                for key in ('P', 'Y'):
                    self.assert_retired_ambiguous(split_note, split_before[key])

                merge_note = self.save_note(edited_body)
                merge_before = self.headings_by_title(merge_note)
                self.update_note(merge_note, old_body)
                merge_after = self.headings_by_title(merge_note)
                for name in wrappers:
                    self.assertEqual(merge_after[name], merge_before[name])
                    self.assert_live(merge_note, merge_before[name])
                self.assertEqual(merge_after['X'], merge_before['X'])
                self.assertEqual(merge_after['Z'], merge_before['Z'])
                self.assertNotEqual(merge_after['P'], merge_before['P'])
                self.assertNotEqual(merge_after['P'], merge_before['Q'])
                self.assertNotEqual(merge_after['Y'], merge_before['Y'])
                self.assert_live(merge_note, merge_before['X'])
                self.assert_live(merge_note, merge_before['Z'])
                for key in ('P', 'Q', 'Y'):
                    self.assert_retired_ambiguous(merge_note, merge_before[key])

        # P2: incidental common token does not create a prose merge.
        common_note = self.save_note(
            '# Plan\nthe cat sleeps\n# Next\nbirds fly\n'
        )
        common_before = self.headings_by_title(common_note)
        self.update_note(
            common_note,
            '# Plan\nfish swim\n# Next\nthe sky clears\n',
        )
        common_after = self.headings_by_title(common_note)
        self.assertEqual(common_after, common_before)
        self.assert_live(common_note, common_before['Plan'])
        self.assert_live(common_note, common_before['Next'])

    def test_round9_subline_boundary_and_promoted_grandchild_api(self):
        # Owner decision item 2211 (e29617): sub-line free-text splits/merges
        # are out of scope without exact whole-line or subtree transfer; the
        # matched P stays live and reverse removal tombstones the fresh Q.
        for old_body, split_body_name in (
            (
                '# P\nred maple and blue cedar\n',
                '# P\nred maple details\n# Q\nblue cedar notes\n',
            ),
            (
                '# P\nAlpha and Beta\n',
                '# P\nAlpha\n# Q\nBeta\n',
            ),
        ):
            with self.subTest(sub_line_boundary=old_body):
                split_note = self.save_note(old_body)
                split_before = self.headings_by_title(split_note)
                self.update_note(split_note, split_body_name)
                split_after = self.headings_by_title(split_note)
                self.assertEqual(split_after['P'], split_before['P'])
                self.assert_live(split_note, split_before['P'])
                self.assertNotEqual(split_after['Q'], split_before['P'])

                merge_note = self.save_note(split_body_name)
                merge_before = self.headings_by_title(merge_note)
                self.update_note(merge_note, old_body)
                merge_after = self.headings_by_title(merge_note)
                self.assertEqual(merge_after['P'], merge_before['P'])
                self.assert_live(merge_note, merge_before['P'])
                response = self.http(
                    OWNER, 'GET',
                    f'/api/notes/{merge_note}/headings/{merge_before["Q"]}',
                )
                self.assertEqual(response.status_code, 410, response.text)
                self.assertEqual(response.json()['state'], 'deleted')

        # P2: incidental article with retained text does not transfer prose.
        article_note = self.save_note(
            '# Plan\nthe cat sleeps\n# Next\nbirds fly\n'
        )
        article_before = self.headings_by_title(article_note)
        self.update_note(
            article_note,
            '# Plan\ncat sleeps\n# Next\nthe sky clears\n',
        )
        article_after = self.headings_by_title(article_note)
        self.assertEqual(article_after, article_before)
        self.assert_live(article_note, article_before['Plan'])
        self.assert_live(article_note, article_before['Next'])

        # P1.2: promoting Z past removed Y retires P both directions.
        for wrappers in ([], ['Root']):
            with self.subTest(promoted_grandchild=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                parent_level = len(wrappers) + 1
                child_level = parent_level + 1
                grandchild_level = child_level + 1
                old_body = (
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * child_level} Y\nbeta\n'
                    + f'{"#" * grandchild_level} Z\nstable\n'
                )
                promoted_body = (
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * parent_level} Z\nstable\n'
                )
                split_note = self.save_note(old_body)
                split_before = self.headings_by_title(split_note)
                self.update_note(split_note, promoted_body)
                split_after = self.headings_by_title(split_note)
                for name in wrappers:
                    self.assertEqual(split_after[name], split_before[name])
                    self.assert_live(split_note, split_before[name])
                self.assertEqual(split_after['X'], split_before['X'])
                self.assertEqual(split_after['Z'], split_before['Z'])
                self.assertNotEqual(split_after['P'], split_before['P'])
                self.assert_live(split_note, split_before['X'])
                self.assert_live(split_note, split_before['Z'])
                self.assert_retired_ambiguous(split_note, split_before['P'])
                self.assert_retired_ambiguous(split_note, split_before['Y'])

                merge_note = self.save_note(promoted_body)
                merge_before = self.headings_by_title(merge_note)
                self.update_note(merge_note, old_body)
                merge_after = self.headings_by_title(merge_note)
                for name in wrappers:
                    self.assertEqual(merge_after[name], merge_before[name])
                    self.assert_live(merge_note, merge_before[name])
                self.assertEqual(merge_after['X'], merge_before['X'])
                self.assertEqual(merge_after['Z'], merge_before['Z'])
                self.assertNotEqual(merge_after['P'], merge_before['P'])
                self.assert_live(merge_note, merge_before['X'])
                self.assert_live(merge_note, merge_before['Z'])
                self.assert_retired_ambiguous(merge_note, merge_before['P'])

    def test_round10_subline_boundary_false_positives_and_trailing_leaf_api(self):
        # Owner decision item 2211 (e29617): short-label/single-letter partial
        # line edits are out of scope; matched P stays live across both updates.
        for old_body, split_body in (
            ('# P\nON OFF\n', '# P\nON\n# Q\nOFF\n'),
            ('# P\nX Y\n', '# P\nX\n# Q\nY\n'),
        ):
            with self.subTest(sub_line_boundary=old_body):
                split_note = self.save_note(old_body)
                split_before = self.headings_by_title(split_note)
                self.update_note(split_note, split_body)
                split_after = self.headings_by_title(split_note)
                self.assertEqual(split_after['P'], split_before['P'])
                self.assert_live(split_note, split_before['P'])
                self.assertNotEqual(split_after['Q'], split_before['P'])

                merge_note = self.save_note(split_body)
                merge_before = self.headings_by_title(merge_note)
                self.update_note(merge_note, old_body)
                merge_after = self.headings_by_title(merge_note)
                self.assertEqual(merge_after['P'], merge_before['P'])
                self.assert_live(merge_note, merge_before['P'])
                response = self.http(
                    OWNER, 'GET',
                    f'/api/notes/{merge_note}/headings/{merge_before["Q"]}',
                )
                self.assertEqual(response.status_code, 410, response.text)
                self.assertEqual(response.json()['state'], 'deleted')

        # Exact whole-line transfer is not hidden by an unchanged sibling that
        # shares one line, while that sibling itself stays live.
        sibling_note = self.save_note(
            '# P\nPhase 1\nPhase 2\n# Other\nPhase 2\n'
        )
        sibling_before = self.headings_by_title(sibling_note)
        self.update_note(
            sibling_note,
            '# P\nPhase 1\n# Q\nPhase 2\n# Other\nPhase 2\n',
        )
        sibling_after = self.headings_by_title(sibling_note)
        self.assertEqual(sibling_after['Other'], sibling_before['Other'])
        self.assert_live(sibling_note, sibling_before['Other'])
        self.assertNotEqual(sibling_after['P'], sibling_before['P'])
        self.assertNotEqual(sibling_after['Q'], sibling_before['P'])
        self.assert_retired_ambiguous(sibling_note, sibling_before['P'])

        sibling_merge = self.save_note(
            '# P\nPhase 1\n# Q\nPhase 2\n# Other\nPhase 2\n'
        )
        sibling_merge_before = self.headings_by_title(sibling_merge)
        self.update_note(
            sibling_merge,
            '# P\nPhase 1\nPhase 2\n# Other\nPhase 2\n',
        )
        sibling_merge_after = self.headings_by_title(sibling_merge)
        self.assertEqual(
            sibling_merge_after['Other'], sibling_merge_before['Other'],
        )
        self.assert_live(sibling_merge, sibling_merge_before['Other'])
        self.assertNotEqual(
            sibling_merge_after['P'], sibling_merge_before['P'],
        )
        self.assert_retired_ambiguous(
            sibling_merge, sibling_merge_before['P'],
        )
        self.assert_retired_ambiguous(
            sibling_merge, sibling_merge_before['Q'],
        )

        # P2: incidental Korean or emphasized English word does not transfer.
        for old_body, new_body in (
            (
                '# Plan\n오늘 고양이가 잔다\n# Next\n새가 난다\n',
                '# Plan\n물고기가 헤엄친다\n# Next\n오늘 하늘이 맑다\n',
            ),
            (
                '# Plan\n**the** cat sleeps\n# Next\nbirds fly\n',
                '# Plan\nfish swim\n# Next\n**the** sky clears\n',
            ),
        ):
            with self.subTest(incidental=old_body):
                incidental_note = self.save_note(old_body)
                incidental_before = self.headings_by_title(incidental_note)
                self.update_note(incidental_note, new_body)
                incidental_after = self.headings_by_title(incidental_note)
                self.assertEqual(incidental_after, incidental_before)
                self.assert_live(
                    incidental_note, incidental_before['Plan'],
                )
                self.assert_live(
                    incidental_note, incidental_before['Next'],
                )

        # P1.2: trailing blank or appended line on moved leaf retires parents.
        for wrappers in ([], ['Root']):
            prefix = ''
            for index, name in enumerate(wrappers):
                level = index + 1
                prefix += f'{"#" * level} {name}\n{name}body\n'
            parent_level = len(wrappers) + 1
            child_level = parent_level + 1
            old_body = (
                prefix
                + f'{"#" * parent_level} P\n'
                + f'{"#" * child_level} X\nalpha\n'
                + f'{"#" * child_level} Y\nbeta\n'
            )
            split_bodies = (
                prefix
                + f'{"#" * parent_level} P\n'
                + f'{"#" * child_level} X\nalpha\n'
                + f'{"#" * parent_level} Q\n'
                + f'{"#" * child_level} Y\nbeta\n\n',
                prefix
                + f'{"#" * parent_level} P\n'
                + f'{"#" * child_level} X\nalpha\n'
                + f'{"#" * parent_level} Q\n'
                + f'{"#" * child_level} Y\nbeta\nedited\n',
            )
            for split_body in split_bodies:
                with self.subTest(wrappers=wrappers, split=split_body):
                    split_note = self.save_note(old_body)
                    split_before = self.headings_by_title(split_note)
                    self.update_note(split_note, split_body)
                    split_after = self.headings_by_title(split_note)
                    for name in wrappers:
                        self.assertEqual(
                            split_after[name], split_before[name],
                        )
                        self.assert_live(split_note, split_before[name])
                    self.assertEqual(
                        split_after['X'], split_before['X'],
                    )
                    self.assertNotEqual(
                        split_after['P'], split_before['P'],
                    )
                    self.assertNotEqual(
                        split_after['Q'], split_before['P'],
                    )
                    self.assertNotEqual(
                        split_after['Y'], split_before['Y'],
                    )
                    self.assert_live(split_note, split_before['X'])
                    self.assert_retired_ambiguous(
                        split_note, split_before['P'],
                    )
                    self.assert_retired_ambiguous(
                        split_note, split_before['Y'],
                    )

                    merge_note = self.save_note(split_body)
                    merge_before = self.headings_by_title(merge_note)
                    self.update_note(merge_note, old_body)
                    merge_after = self.headings_by_title(merge_note)
                    for name in wrappers:
                        self.assertEqual(
                            merge_after[name], merge_before[name],
                        )
                        self.assert_live(merge_note, merge_before[name])
                    self.assertEqual(
                        merge_after['X'], merge_before['X'],
                    )
                    self.assertNotEqual(
                        merge_after['P'], merge_before['P'],
                    )
                    self.assertNotEqual(
                        merge_after['Y'], merge_before['Y'],
                    )
                    self.assert_live(merge_note, merge_before['X'])
                    for key in ('P', 'Q', 'Y'):
                        self.assert_retired_ambiguous(
                            merge_note, merge_before[key],
                        )

    def test_round11_subline_boundary_and_false_positive_api(self):
        # Owner decision item 2211 (e29617): repeated-word partial-line edits
        # are not heuristically guessed into split/merge.
        for old_body, split_body in (
            (
                '# P\nPhase 1 Phase 2\n',
                '# P\nPhase 1\n# Q\nPhase 2\n',
            ),
            (
                '# P\nNew York New Jersey\n',
                '# P\nNew York\n# Q\nNew Jersey\n',
            ),
        ):
            with self.subTest(repeated_fragment=old_body):
                split_note = self.save_note(old_body)
                split_before = self.headings_by_title(split_note)
                self.update_note(split_note, split_body)
                split_after = self.headings_by_title(split_note)
                self.assertEqual(split_after['P'], split_before['P'])
                self.assert_live(split_note, split_before['P'])
                self.assertNotEqual(split_after['Q'], split_before['P'])

                merge_note = self.save_note(split_body)
                merge_before = self.headings_by_title(merge_note)
                self.update_note(merge_note, old_body)
                merge_after = self.headings_by_title(merge_note)
                self.assertEqual(merge_after['P'], merge_before['P'])
                self.assert_live(merge_note, merge_before['P'])
                response = self.http(
                    OWNER, 'GET',
                    f'/api/notes/{merge_note}/headings/{merge_before["Q"]}',
                )
                self.assertEqual(response.status_code, 410, response.text)
                self.assertEqual(response.json()['state'], 'deleted')

        # P2: reversed prepositions / break and repeated intensifier stay live.
        transitions = (
            (
                '# Plan\nthe cat sleeps in bed\n# Next\nbirds fly\n',
                '# Plan\nfish swim\n# Next\nin spring the sky clears\n',
            ),
            (
                '# Plan\nthe cat sleeps in bed\n# Next\nbirds fly\n',
                '# Plan\nfish swim\n# Next\nin spring\nthe sky clears\n',
            ),
            (
                '# Plan\nvery very sleepy\n# Next\nbirds fly\n',
                '# Plan\nvery windy\n# Next\nbirds fly\n',
            ),
        )
        for old_body, new_body in transitions:
            for label, first_body, second_body in (
                ('forward', old_body, new_body),
                ('reverse', new_body, old_body),
            ):
                with self.subTest(direction=label, old=old_body):
                    note = self.save_note(first_body)
                    before = self.headings_by_title(note)
                    self.update_note(note, second_body)
                    after = self.headings_by_title(note)
                    self.assertEqual(after, before)
                    self.assert_live(note, before['Plan'])
                    self.assert_live(note, before['Next'])

        # Unchanged sibling sharing a whole line keeps Summary/First/Second live.
        last_note = self.save_note(
            '# Summary\nsummary body\n# First\ncat\n'
            '# Second\nsecond body\n# Last\ncat\n'
        )
        last_before = self.headings_by_title(last_note)
        self.update_note(
            last_note,
            '# Summary\nsummary body\n# First\ncat\n'
            '# Second\nsecond body\n# Last\ndog\n',
        )
        last_after = self.headings_by_title(last_note)
        self.assertEqual(last_after, last_before)
        for key in ('Summary', 'First', 'Second', 'Last'):
            self.assert_live(last_note, last_before[key])

    def test_round13_stationary_sibling_and_edited_prose_child_api(self):
        # P1.1: editing a descendant under Other keeps its stationary direct
        # phase line eligible as settled ownership, so P<->Q still resolves.
        for wrappers in ([], ['Root']):
            with self.subTest(stationary_sibling=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                last_level = p_level + 1
                old_body = (
                    prefix
                    + f'{"#" * p_level} P\nPhase 1\nPhase 2\n'
                    + f'{"#" * p_level} Other\nPhase 2\n'
                    + f'{"#" * last_level} Last\ncat\n'
                )
                split_body = (
                    prefix
                    + f'{"#" * p_level} P\nPhase 1\n'
                    + f'{"#" * p_level} Q\nPhase 2\n'
                    + f'{"#" * p_level} Other\nPhase 2\n'
                    + f'{"#" * last_level} Last\ndog\n'
                )
                split_note = self.save_note(old_body)
                split_before = self.headings_by_title(split_note)
                self.update_note(split_note, split_body)
                split_after = self.headings_by_title(split_note)
                for name in wrappers:
                    self.assertEqual(split_after[name], split_before[name])
                    self.assert_live(split_note, split_before[name])
                for key in ('Other', 'Last'):
                    self.assertEqual(split_after[key], split_before[key])
                    self.assert_live(split_note, split_before[key])
                self.assertNotEqual(split_after['P'], split_before['P'])
                self.assertNotEqual(split_after['Q'], split_before['P'])
                self.assert_retired_ambiguous(split_note, split_before['P'])

                merge_note = self.save_note(split_body)
                merge_before = self.headings_by_title(merge_note)
                self.update_note(merge_note, old_body)
                merge_after = self.headings_by_title(merge_note)
                for name in wrappers:
                    self.assertEqual(merge_after[name], merge_before[name])
                    self.assert_live(merge_note, merge_before[name])
                for key in ('Other', 'Last'):
                    self.assertEqual(merge_after[key], merge_before[key])
                    self.assert_live(merge_note, merge_before[key])
                self.assertNotEqual(merge_after['P'], merge_before['P'])
                self.assertNotEqual(merge_after['P'], merge_before['Q'])
                self.assert_retired_ambiguous(merge_note, merge_before['P'])
                self.assert_retired_ambiguous(merge_note, merge_before['Q'])

        # P1.2: edited retained direct prose does not hide a whole-line split
        # into a new child heading; enclosing ancestors stay live.
        for wrappers in ([], ['Root'], ['Book', 'Root']):
            with self.subTest(edited_prose_child=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                old_body = prefix + f'{"#" * p_level} P\nalpha\nbeta\n'
                split_body = (
                    prefix
                    + f'{"#" * p_level} P\nalpha edited\n'
                    + f'{"#" * child_level} New\nbeta\n'
                )
                split_note = self.save_note(old_body)
                split_before = self.headings_by_title(split_note)
                self.update_note(split_note, split_body)
                split_after = self.headings_by_title(split_note)
                for name in wrappers:
                    self.assertEqual(split_after[name], split_before[name])
                    self.assert_live(split_note, split_before[name])
                self.assertNotEqual(split_after['P'], split_before['P'])
                self.assertNotEqual(split_after['New'], split_before['P'])
                self.assert_retired_ambiguous(split_note, split_before['P'])

                merge_note = self.save_note(split_body)
                merge_before = self.headings_by_title(merge_note)
                self.update_note(merge_note, old_body)
                merge_after = self.headings_by_title(merge_note)
                for name in wrappers:
                    self.assertEqual(merge_after[name], merge_before[name])
                    self.assert_live(merge_note, merge_before[name])
                self.assertNotEqual(merge_after['P'], merge_before['P'])
                self.assertNotEqual(merge_after['P'], merge_before['New'])
                self.assert_retired_ambiguous(merge_note, merge_before['P'])
                self.assert_retired_ambiguous(merge_note, merge_before['New'])

    # ---- dual endpoint ACL, hidden counts and grouped backlinks -------
    def test_dual_endpoint_backlinks_hidden_counts_pagination_and_revocation(self):
        target = self.save_note('# Target One\nalpha\n# Target Two\nbeta\n')
        target_heads = self.get_headings(target)['headings']
        t1, t2 = target_heads[0]['anchor_id'], target_heads[1]['anchor_id']
        source_a = self.save_note('# Source A\nalpha\n')
        source_b = self.save_note('# Source B\nbeta\n')
        hidden = self.save_note('# Hidden Secret\nalpha\n')
        link_a = self.create_link(
            source_a, target, t1, label_mode='static', caption='VISIBLE-CAPTION',
        )
        self.assertEqual(link_a.status_code, 201, link_a.text)
        self.assertEqual(self.create_link(source_b, target, t1).status_code, 201)
        self.assertEqual(self.create_link(source_b, target, t2).status_code, 201)
        self.assertEqual(self.create_link(
            hidden, target, t1, label_mode='static', caption='HIDDEN-CAPTION-SECRET',
        ).status_code, 201)
        self.assertEqual(self.create_link(hidden, target, t2).status_code, 201)

        overview = self.http(OWNER, 'GET', f'/api/notes/{target}/section-backlinks')
        self.assertEqual(overview.status_code, 200, overview.text)
        self.assertEqual(overview.headers.get('cache-control'), 'no-store')
        groups = overview.json()['groups']
        self.assertEqual([g['anchor_id'] for g in groups], [t1, t2])
        self.assertEqual([g['source_count'] for g in groups], [3, 2])
        self.assertEqual([g['title'] for g in groups], ['Target One', 'Target Two'])
        # Owner pagination within a group is ordered by source ID with bound cursor.
        group1 = self.http(
            OWNER, 'GET',
            f'/api/notes/{target}/section-backlinks?anchor={t1}&limit=2',
        )
        self.assertEqual(group1.status_code, 200, group1.text)
        page1 = group1.json()
        self.assertEqual(page1['source_count'], 3)
        self.assertTrue(page1['has_more'])
        self.assertIsNotNone(page1['next_cursor'])
        self.assertEqual(len(page1['entries']), 2)
        cursor = page1['next_cursor']
        group1_page2 = self.http(
            OWNER, 'GET',
            f'/api/notes/{target}/section-backlinks?anchor={t1}&limit=2&cursor={cursor}',
        )
        self.assertEqual(group1_page2.status_code, 200, group1_page2.text)
        page2 = group1_page2.json()
        self.assertFalse(page2['has_more'])
        self.assertIsNone(page2['next_cursor'])
        self.assertEqual(len(page2['entries']), 1)
        all_source_ids = [
            entry['source_note_id'] for entry in page1['entries'] + page2['entries']
        ]
        self.assertEqual(all_source_ids, sorted(all_source_ids))
        self.assertEqual(set(all_source_ids), {source_a, source_b, hidden})
        # Cursor is bound to scope, policy version and revision.
        self.assertEqual(self.http(
            self.editor_uid, 'GET',
            f'/api/notes/{target}/section-backlinks?anchor={t1}&limit=2&cursor={cursor}',
        ).status_code, 409)
        self.assertEqual(self.http(
            OWNER, 'GET',
            f'/api/notes/{target}/section-backlinks?anchor={t1}&cursor=bad!',
        ).status_code, 400)
        self.update_note(target, '# Target One\nalpha edited\n# Target Two\nbeta\n')
        self.assertEqual(self.http(
            OWNER, 'GET',
            f'/api/notes/{target}/section-backlinks?anchor={t1}&cursor={cursor}',
        ).status_code, 409)
        t1 = self.anchor_for(target, 'Target One')
        t2 = self.anchor_for(target, 'Target Two')
        target_rev = self.rev(target)

        # Source-only visitor cannot read target headings or backlinks.
        self.add_share(source_a, self.nonmember_uid, 'viewer')
        self.assertEqual(self.http(
            self.nonmember_uid, 'GET', f'/api/notes/{target}/headings',
        ).status_code, 404)
        self.assertEqual(self.http(
            self.nonmember_uid, 'GET', f'/api/notes/{target}/section-backlinks',
        ).status_code, 404)
        self.assertEqual(self.http(
            self.nonmember_uid, 'GET', f'/api/notes/{source_a}/headings',
        ).status_code, 200)

        # Target-only visitor sees no source groups, counts or hidden labels.
        self.revoke_share(source_a, self.nonmember_uid)
        self.add_share(target, self.nonmember_uid, 'viewer')
        self.assertEqual(self.http(
            self.nonmember_uid, 'GET', f'/api/notes/{target}/headings',
        ).status_code, 200)
        target_only = self.http(
            self.nonmember_uid, 'GET', f'/api/notes/{target}/section-backlinks',
        )
        self.assertEqual(target_only.status_code, 200, target_only.text)
        self.assertEqual(target_only.json()['groups'], [])
        for forbidden in (
            source_a, source_b, hidden, 'Hidden Secret',
            'HIDDEN-CAPTION-SECRET', 'VISIBLE-CAPTION',
        ):
            self.assertNotIn(forbidden, target_only.text)
        for anchor_id in (t1, t2):
            hidden_group = self.http(
                self.nonmember_uid, 'GET',
                f'/api/notes/{target}/section-backlinks?anchor={anchor_id}',
            )
            self.assertEqual(hidden_group.status_code, 404)
            self.assertEqual(hidden_group.json(), {'detail': 'Section backlinks not found'})

        # Share one source: only its visible links, labels and distinct count appear.
        self.add_share(source_b, self.nonmember_uid, 'viewer')
        shared = self.http(
            self.nonmember_uid, 'GET', f'/api/notes/{target}/section-backlinks',
        )
        self.assertEqual(shared.status_code, 200, shared.text)
        self.assertEqual([g['source_count'] for g in shared.json()['groups']], [1, 1])
        shared_group = self.http(
            self.nonmember_uid, 'GET',
            f'/api/notes/{target}/section-backlinks?anchor={t1}',
        )
        self.assertEqual(shared_group.status_code, 200, shared_group.text)
        shared_json = shared_group.json()
        self.assertEqual(shared_json['source_count'], 1)
        self.assertEqual(
            [e['source_note_id'] for e in shared_json['entries']], [source_b],
        )
        for forbidden in (
            source_a, hidden, 'Hidden Secret', 'HIDDEN-CAPTION-SECRET',
            'VISIBLE-CAPTION',
        ):
            self.assertNotIn(forbidden, shared_group.text)
        # Adding another hidden source leaves visible pages and counts identical.
        hidden2 = self.save_note('# Another Hidden\nbeta\n')
        self.assertEqual(self.create_link(
            hidden2, target, t1, label_mode='static', caption='ALSO-HIDDEN',
        ).status_code, 201)
        shared_again = self.http(
            self.nonmember_uid, 'GET',
            f'/api/notes/{target}/section-backlinks?anchor={t1}',
        )
        self.assertEqual(shared_again.json(), shared_json)
        self.assertEqual(shared_again.status_code, 200)
        self.assertNotIn(hidden2, shared_again.text)

        # Revoking the source share removes its entries and counts immediately.
        self.revoke_share(source_b, self.nonmember_uid)
        revoked_source = self.http(
            self.nonmember_uid, 'GET', f'/api/notes/{target}/section-backlinks',
        )
        self.assertEqual(revoked_source.status_code, 200)
        self.assertEqual(revoked_source.json()['groups'], [])
        self.assertNotIn(source_b, revoked_source.text)
        self.assertEqual(self.http(
            self.nonmember_uid, 'GET',
            f'/api/notes/{target}/section-backlinks?anchor={t1}',
        ).status_code, 404)
        # Revoking the target removes labels, resolver responses and all backlinks.
        self.revoke_share(target, self.nonmember_uid)
        for path in (
            f'/api/notes/{target}/headings',
            f'/api/notes/{target}/headings/{t1}',
            f'/api/notes/{target}/section-backlinks',
        ):
            denied = self.http(self.nonmember_uid, 'GET', path)
            self.assertEqual(denied.status_code, 404)
            self.assertNotIn('Target One', denied.text)
            self.assertNotIn(source_a, denied.text)

    # ---- link CRUD, stale preconditions and tombstones ----------------
    def test_link_crud_stale_preconditions_and_tombstone_ambiguous_repairs(self):
        source = self.save_note('# Source\nsource body\n')
        target = self.save_note('# Gone\nalpha\n# Stay\nbeta\n')
        target_heads = self.get_headings(target)['headings']
        gone_anchor, stay_anchor = (
            target_heads[0]['anchor_id'], target_heads[1]['anchor_id'],
        )
        source_rev = self.rev(source)
        target_rev = self.rev(target)
        created = self.create_link(
            source, target, gone_anchor, label_mode='static', caption='한국어 캡션',
        )
        self.assertEqual(created.status_code, 201, created.text)
        self.assertEqual(created.headers.get('cache-control'), 'no-store')
        link = created.json()
        self.assertEqual(link['version'], 1)
        self.assertEqual(link['label_mode'], 'static')
        self.assertEqual(link['caption'], '한국어 캡션')
        link_id = link['id']
        # Second sibling binding to the same anchor.
        sibling = self.create_link(source, target, gone_anchor).json()
        self.assertEqual(sibling['version'], 1)
        # Stale preconditions are rejected with 409 and change nothing.
        self.assertEqual(self.create_link(
            source, target, gone_anchor, source_rev=source_rev + 1,
        ).status_code, 409)
        self.assertEqual(self.create_link(
            source, target, gone_anchor, target_rev=target_rev + 1,
        ).status_code, 409)
        self.assertEqual(self.create_link(
            source, target, str(uuid.uuid4()),
        ).status_code, 409)
        self.assertEqual(self.patch_link(
            source, link_id, target, stay_anchor,
            source_rev=source_rev + 1, old_target_rev=target_rev,
            target_rev=target_rev, link_version=1,
        ).status_code, 409)
        self.assertEqual(self.patch_link(
            source, link_id, target, stay_anchor,
            source_rev=source_rev, old_target_rev=target_rev + 1,
            target_rev=target_rev, link_version=1,
        ).status_code, 409)
        self.assertEqual(self.patch_link(
            source, link_id, target, stay_anchor,
            source_rev=source_rev, old_target_rev=target_rev,
            target_rev=target_rev + 1, link_version=1,
        ).status_code, 409)
        self.assertEqual(self.patch_link(
            source, link_id, target, stay_anchor,
            source_rev=source_rev, old_target_rev=target_rev,
            target_rev=target_rev, link_version=2,
        ).status_code, 409)
        self.assertEqual(self.delete_link(
            source, link_id, old_target_rev=target_rev, link_version=2,
        ).status_code, 409)
        # CSRF/origin guards on link mutations.
        for call in (
            lambda: self.create_link(source, target, gone_anchor, csrf=False),
            lambda: self.patch_link(
                source, link_id, target, stay_anchor,
                old_target_rev=target_rev, link_version=1, csrf=False,
            ),
            lambda: self.delete_link(
                source, link_id, old_target_rev=target_rev, csrf=False,
            ),
        ):
            self.assertEqual(call().status_code, 403)
        wrong_origin = self.http(
            OWNER, 'PATCH', f'/api/notes/{source}/section-links/{link_id}',
            {
                'expected_source_rev': source_rev,
                'expected_old_target_rev': target_rev,
                'expected_target_rev': target_rev,
                'target_note_id': target,
                'target_anchor_id': stay_anchor,
                'label_mode': 'live',
                'expected_link_version': 1,
            },
            headers={'origin': 'https://evil.invalid'},
        )
        self.assertEqual(wrong_origin.status_code, 403)

        # PATCH retarget updates only the selected binding and increments version.
        patched = self.patch_link(
            source, link_id, target, stay_anchor,
            source_rev=source_rev, old_target_rev=target_rev,
            target_rev=target_rev, link_version=1,
        )
        self.assertEqual(patched.status_code, 200, patched.text)
        self.assertEqual(patched.json()['id'], link_id)
        self.assertEqual(patched.json()['version'], 2)
        self.assertEqual(patched.json()['target_anchor_id'], stay_anchor)
        rows = self.links_for(source)
        by_id = {str(r['link_id']): r for r in rows}
        self.assertEqual(int(by_id[link_id]['version']), 2)
        self.assertEqual(str(by_id[link_id]['target_anchor_id']), stay_anchor)
        self.assertEqual(int(by_id[sibling['id']]['version']), 1)
        self.assertEqual(str(by_id[sibling['id']]['target_anchor_id']), gone_anchor)

        # Delete tombstone heading -> old binding state deleted. Four bindings:
        # two for DELETE isolation, two for PATCH isolation.
        tomb_source = self.save_note('# Tomb Source\nsource\n')
        tomb_target = self.save_note('# Remove\nAlpha\nBeta\n# Keep\nstay\n')
        remove_anchor = self.anchor_for(tomb_target, 'Remove')
        keep_anchor = self.anchor_for(tomb_target, 'Keep')
        links = [
            self.create_link(tomb_source, tomb_target, remove_anchor, label_mode='static',
                             caption='tomb-caption-%d' % i)
            for i in range(4)
        ]
        for response in links:
            self.assertEqual(response.status_code, 201, response.text)
        link_ids = [response.json()['id'] for response in links]
        self.update_note(tomb_target, '# Keep\nstay\n')
        self.assertEqual(self.rev(tomb_target), 2)
        tomb_row = self.http(
            OWNER, 'GET', f'/api/notes/{tomb_target}/headings/{remove_anchor}',
        )
        self.assertEqual(tomb_row.status_code, 410)
        self.assertEqual(tomb_row.json()['state'], 'deleted')
        delete_id, delete_sibling, patch_id, patch_sibling = link_ids
        # Stale inputs on tombstone authorized requests return 409.
        self.assertEqual(self.delete_link(
            tomb_source, delete_id, old_target_rev=2, link_version=2,
        ).status_code, 409)
        self.assertEqual(self.patch_link(
            tomb_source, patch_id, tomb_target, keep_anchor,
            old_target_rev=1, link_version=1,
        ).status_code, 409)
        # DELETE selected tombstone binding leaves sibling pointing tombstone.
        deleted = self.delete_link(
            tomb_source, delete_id, old_target_rev=2, link_version=1,
        )
        self.assertEqual(deleted.status_code, 200, deleted.text)
        self.assertEqual(deleted.json(), {'id': delete_id, 'deleted': True})
        remaining = {str(r['link_id']): r for r in self.links_for(tomb_source)}
        self.assertNotIn(delete_id, remaining)
        self.assertIn(delete_sibling, remaining)
        self.assertEqual(str(remaining[delete_sibling]['target_anchor_id']), remove_anchor)
        self.assertEqual(int(remaining[delete_sibling]['version']), 1)
        # PATCH another tombstone binding to live destination; sibling untouched.
        patched_tomb = self.patch_link(
            tomb_source, patch_id, tomb_target, keep_anchor,
            old_target_rev=2, link_version=1,
        )
        self.assertEqual(patched_tomb.status_code, 200, patched_tomb.text)
        self.assertEqual(patched_tomb.json()['version'], 2)
        remaining = {str(r['link_id']): r for r in self.links_for(tomb_source)}
        self.assertEqual(str(remaining[patch_id]['target_anchor_id']), keep_anchor)
        self.assertEqual(int(remaining[patch_id]['version']), 2)
        self.assertEqual(str(remaining[patch_sibling]['target_anchor_id']), remove_anchor)
        self.assertEqual(int(remaining[patch_sibling]['version']), 1)
        # Ambiguous destination (deleted/tombstoned replacement) is rejected.
        self.assertEqual(self.patch_link(
            tomb_source, patch_sibling, tomb_target, remove_anchor,
            old_target_rev=2, link_version=1,
        ).status_code, 409)
        self.assertEqual(str({
            str(r['link_id']): r for r in self.links_for(tomb_source)
        }[patch_sibling]['target_anchor_id']), remove_anchor)

        # Ambiguous split heading bindings behave the same way.
        amb_source = self.save_note('# Amb Source\nsource\n')
        amb_target = self.save_note('# One\nAlpha\nBeta\n')
        amb_anchor = self.anchor_for(amb_target, 'One')
        amb_links = [
            self.create_link(amb_source, amb_target, amb_anchor, label_mode='static',
                             caption='amb-caption-%d' % i)
            for i in range(4)
        ]
        amb_ids = [response.json()['id'] for response in amb_links]
        self.update_note(amb_target, '# One\nAlpha\n# Two\nBeta\n')
        live_two = self.anchor_for(amb_target, 'Two')
        amb_row = self.http(
            OWNER, 'GET', f'/api/notes/{amb_target}/headings/{amb_anchor}',
        )
        self.assertEqual(amb_row.status_code, 410)
        self.assertEqual(amb_row.json()['state'], 'ambiguous')
        amb_del, amb_del_sibling, amb_patch, amb_patch_sibling = amb_ids
        self.assertEqual(self.delete_link(
            amb_source, amb_del, old_target_rev=2, link_version=2,
        ).status_code, 409)
        self.assertEqual(self.patch_link(
            amb_source, amb_patch, amb_target, live_two,
            old_target_rev=1, link_version=1,
        ).status_code, 409)
        self.assertEqual(self.delete_link(
            amb_source, amb_del, old_target_rev=2, link_version=1,
        ).status_code, 200)
        remaining = {str(r['link_id']): r for r in self.links_for(amb_source)}
        self.assertNotIn(amb_del, remaining)
        self.assertEqual(str(remaining[amb_del_sibling]['target_anchor_id']), amb_anchor)
        self.assertEqual(int(remaining[amb_del_sibling]['version']), 1)
        patched_amb = self.patch_link(
            amb_source, amb_patch, amb_target, live_two,
            old_target_rev=2, link_version=1,
        )
        self.assertEqual(patched_amb.status_code, 200, patched_amb.text)
        self.assertEqual(patched_amb.json()['version'], 2)
        remaining = {str(r['link_id']): r for r in self.links_for(amb_source)}
        self.assertEqual(str(remaining[amb_patch]['target_anchor_id']), live_two)
        self.assertEqual(int(remaining[amb_patch]['version']), 2)
        self.assertEqual(str(remaining[amb_patch_sibling]['target_anchor_id']), amb_anchor)
        self.assertEqual(int(remaining[amb_patch_sibling]['version']), 1)
        # Reject replacing with ambiguous/deleted destination anchors.
        self.assertEqual(self.patch_link(
            amb_source, amb_patch_sibling, amb_target, amb_anchor,
            old_target_rev=2, link_version=1,
        ).status_code, 409)
        self.assertEqual(self.patch_link(
            amb_source, amb_patch_sibling, tomb_target, remove_anchor,
            old_target_rev=2, link_version=1,
        ).status_code, 409)
        self.assertEqual(str({
            str(r['link_id']): r for r in self.links_for(amb_source)
        }[amb_patch_sibling]['target_anchor_id']), amb_anchor)

    # ---- 404 before 409, revoked old-target read access ---------------
    def test_revoked_old_target_returns_uniform_404_before_409_and_leaves_bindings(self):
        shared_source = self.save_note('# Shared Source\nbody\n')
        old_target = self.save_note('# Old One\nold\n# Old Two\nbody\n')
        live_target = self.save_note('# Live Destination\nlive\n')
        old_heading = self.anchor_for(old_target, 'Old One')
        live_heading = self.anchor_for(live_target, 'Live Destination')
        self.add_share(shared_source, self.nonmember_uid, 'editor')
        self.add_share(old_target, self.nonmember_uid, 'viewer')
        self.add_share(live_target, self.nonmember_uid, 'viewer')
        # Visitor with source editor and old/live target viewer can write a link.
        created = self.create_link(
            shared_source, old_target, old_heading, uid=self.nonmember_uid,
        )
        self.assertEqual(created.status_code, 201, created.text)
        link_id = created.json()['id']
        old_rev = self.rev(old_target)
        source_rev = self.rev(shared_source)
        # Authorized stale request receives 409.
        stale_patch = self.patch_link(
            shared_source, link_id, live_target, live_heading,
            source_rev=source_rev, old_target_rev=old_rev,
            target_rev=self.rev(live_target), link_version=2,
            uid=self.nonmember_uid,
        )
        self.assertEqual(stale_patch.status_code, 409)
        stale_delete = self.delete_link(
            shared_source, link_id, old_target_rev=old_rev,
            link_version=2, uid=self.nonmember_uid,
        )
        self.assertEqual(stale_delete.status_code, 409)
        # Revoke old-target read access; stale inputs must yield the same 404
        # as a missing binding, with no labels, state or revision details.
        self.revoke_share(old_target, self.nonmember_uid)
        missing = self.http(
            self.nonmember_uid, 'PATCH',
            f'/api/notes/{shared_source}/section-links/{uuid.uuid4()}',
            {
                'expected_source_rev': source_rev,
                'expected_old_target_rev': old_rev,
                'expected_target_rev': self.rev(live_target),
                'target_note_id': live_target,
                'target_anchor_id': live_heading,
                'label_mode': 'live',
                'expected_link_version': 2,
            },
        )
        self.assertEqual(missing.status_code, 404)
        for stale_source, stale_old_rev, stale_version in (
            (source_rev, old_rev, 2),
            (source_rev + 5, old_rev, 2),
            (source_rev, old_rev + 5, 2),
            (source_rev, old_rev, 99),
        ):
            response = self.patch_link(
                shared_source, link_id, live_target, live_heading,
                source_rev=stale_source, old_target_rev=stale_old_rev,
                target_rev=self.rev(live_target), link_version=stale_version,
                uid=self.nonmember_uid,
            )
            self.assertEqual(response.status_code, 404)
            self.assertEqual(response.json(), missing.json())
            self.assertNotIn(old_target, response.text)
            self.assertNotIn('Old One', response.text)
            self.assertNotIn('deleted', response.text)
            self.assertNotIn('ambiguous', response.text)
            delete_response = self.delete_link(
                shared_source, link_id, source_rev=stale_source,
                old_target_rev=stale_old_rev, link_version=stale_version,
                uid=self.nonmember_uid,
            )
            self.assertEqual(delete_response.status_code, 404)
            self.assertEqual(delete_response.json(), missing.json())
        rows = {str(r['link_id']): r for r in self.links_for(shared_source)}
        self.assertIn(link_id, rows)
        self.assertEqual(int(rows[link_id]['version']), 1)
        self.assertEqual(str(rows[link_id]['target_note_id']), old_target)
        # A surviving independent grant still resolves only its own endpoint.
        self.assertEqual(self.http(
            self.nonmember_uid, 'GET', f'/api/notes/{old_target}/headings',
        ).status_code, 404)
        self.assertEqual(self.http(
            self.nonmember_uid, 'GET',
            f'/api/notes/{old_target}/headings/{old_heading}',
        ).status_code, 404)
        self.assertEqual(self.http(
            self.nonmember_uid, 'GET', f'/api/notes/{shared_source}/headings',
        ).status_code, 200)
        self.assertEqual(self.http(
            self.nonmember_uid, 'GET', f'/api/notes/{live_target}/headings',
        ).status_code, 200)

    # ---- template/duplicate copy isolation ----------------------------
    def test_duplicate_and_template_copies_mint_fresh_anchors_without_bindings(self):
        original = self.save_note(
            '# Copy Heading\nbody\n# Second Heading\nsecond\n',
        )
        original_heads = self.get_headings(original)['headings']
        original_ids = {h['anchor_id'] for h in original_heads}
        linker = self.save_note('# Linker\nlinker\n')
        first_anchor = original_heads[0]['anchor_id']
        response = self.create_link(
            linker, original, first_anchor, label_mode='static',
            caption='PRIVATE-COPY-CAPTION',
        )
        self.assertEqual(response.status_code, 201, response.text)
        duplicated = self.http(OWNER, 'POST', f'/api/notes/{original}/duplicate', {
            'suffix': ' (Copy)',
        })
        self.assertEqual(duplicated.status_code, 200, duplicated.text)
        copy_id = duplicated.json()['id']
        copy_heads = self.get_headings(copy_id)['headings']
        copy_ids = {h['anchor_id'] for h in copy_heads}
        self.assertEqual(len(copy_ids), 2)
        self.assertTrue(copy_ids.isdisjoint(original_ids))
        self.assertEqual([h['title'] for h in copy_heads],
                         ['Copy Heading', 'Second Heading'])
        with self.db() as c:
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_section_links '
                'WHERE source_note_id=%s OR target_note_id=%s',
                (copy_id, copy_id),
            ).fetchone()['n'], 0)
        copy_backlinks = self.http(
            OWNER, 'GET', f'/api/notes/{copy_id}/section-backlinks',
        )
        self.assertEqual(copy_backlinks.status_code, 200, copy_backlinks.text)
        self.assertEqual(copy_backlinks.json()['groups'], [])
        self.assertNotIn('PRIVATE-COPY-CAPTION', copy_backlinks.text)
        original_backlinks = self.http(
            OWNER, 'GET', f'/api/notes/{original}/section-backlinks',
        )
        self.assertEqual(original_backlinks.status_code, 200, original_backlinks.text)
        self.assertEqual(original_backlinks.json()['groups'][0]['source_count'], 1)
        # Template preview/copy stores no anchors or links; instantiation parses
        # independently and mints fresh IDs.
        template = self.http(OWNER, 'POST', '/api/note-templates', {
            'name': 'Heading Template',
            'description': 'Synthetic template',
            'title_pattern': '{{date}} {{title}}',
            'body': '\ufeff# Template Heading\r\nBody\r\n',
            'icon': 'i:pen',
            'cover': 'gradient-mist',
            'properties': {},
            'collection_ids': [],
            'request_id': str(uuid.uuid4()),
        })
        self.assertEqual(template.status_code, 201, template.text)
        tid = template.json()['id']
        detail = self.http(OWNER, 'GET', f'/api/note-templates/{tid}')
        self.assertEqual(detail.status_code, 200, detail.text)
        self.assertNotIn('anchor', detail.text.lower())
        self.assertNotIn('PRIVATE-COPY-CAPTION', detail.text)
        applied = self.http(OWNER, 'POST', f'/api/note-templates/{tid}/apply', {
            'expected_rev': 1,
            'request_id': str(uuid.uuid4()),
            'parent_id': None,
            'title': 'Template Instance',
            'timezone': 'Asia/Seoul',
        })
        self.assertEqual(applied.status_code, 201, applied.text)
        instance_id = applied.json()['note_id']
        instance_heads = self.get_headings(instance_id)['headings']
        self.assertEqual(len(instance_heads), 1)
        self.assertEqual(instance_heads[0]['title'], 'Template Heading')
        self.assertTrue({h['anchor_id'] for h in instance_heads}.isdisjoint(original_ids))
        instance_backlinks = self.http(
            OWNER, 'GET', f'/api/notes/{instance_id}/section-backlinks',
        )
        self.assertEqual(instance_backlinks.status_code, 200, instance_backlinks.text)
        self.assertEqual(instance_backlinks.json()['groups'], [])
        with self.db() as c:
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM note_section_links '
                'WHERE source_note_id=%s OR target_note_id=%s',
                (instance_id, instance_id),
            ).fetchone()['n'], 0)
        # Folder move keeps note and anchor IDs within the workspace.
        folder = self.save_note('# Folder\nfolder body\n')
        with self.db() as c:
            c.execute(
                'UPDATE notes SET parent_id=%s WHERE id=%s AND workspace_id=%s',
                (folder, copy_id, DEFAULT),
            )
        moved_heads = self.get_headings(copy_id)['headings']
        self.assertEqual({h['anchor_id'] for h in moved_heads}, copy_ids)


if __name__ == '__main__':
    unittest.main()
