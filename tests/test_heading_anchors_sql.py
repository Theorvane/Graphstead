"""Disposable PostgreSQL coverage for heading anchors (migration 46, lineage, API)."""
import hashlib
import io
import os
import unittest
import uuid
from unittest.mock import patch

import psycopg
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
            raise KeyError(key)
        return {'Body': io.BytesIO(self.objects[key])}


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
                'note_heading_anchor_intents_order',
            ):
                self.assertIn(name, indexes)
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
        self.assertEqual(map_second['Three'], ids['Three'])
        self.assertEqual(map_second['Uno'], ids['Two'])
        self.assertEqual(second['rev'], 2)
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
