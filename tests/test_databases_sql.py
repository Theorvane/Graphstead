"""Disposable PostgreSQL coverage for Database Migration 33 Phase 1."""
import json
import os
import threading
import uuid
from unittest.mock import patch

import psycopg
from psycopg.rows import dict_row
from fastapi import HTTPException, Response

from app import databases_api, store, workspace_api
from app.access import AccessScope
from app.domain.access import Principal
from app.migrations import migrate
from app.workspace_migration import DEFAULT, OWNER, POLICY_LOCK
from test_knowledge_sql import _KnowledgeDatabaseFixture, SQLFixture


class DatabaseSQLFixture(_KnowledgeDatabaseFixture):
    def db(self):
        return SQLFixture(psycopg.connect(
            host=str(self.socket), port=15439, dbname='postgres',
            options=f'-c search_path={self.schema},public -c lock_timeout=5000 -c statement_timeout=60000',
            row_factory=dict_row,
        ))

    def setUp(self):
        super().setUp()
        with patch.dict(os.environ, ORIGIN='https://example.invalid'):
            from app import main
        self.main = main
        for module in (self.main, workspace_api, databases_api, store):
            self.patches.enter_context(patch.object(module, 'db', self.db))
        self.routes = {r.name: r.endpoint for r in self.main.app.routes if hasattr(r, 'endpoint')}
        self.editor_uid = str(uuid.uuid4())
        self.viewer_uid = str(uuid.uuid4())
        self.nonmember_uid = str(uuid.uuid4())
        self.foreign_wid = str(uuid.uuid4())
        self.foreign_uid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                "INSERT INTO app_users(id,username) VALUES(%s,'editor'),(%s,'viewer'),(%s,'outsider'),(%s,'foreign')",
                (self.editor_uid, self.viewer_uid, self.nonmember_uid, self.foreign_uid),
            )
            c.execute("INSERT INTO workspaces VALUES(%s,'Foreign')", (self.foreign_wid,))
            c.execute(
                "INSERT INTO workspace_members VALUES(%s,%s,'editor'),(%s,%s,'viewer'),(%s,%s,'owner')",
                (DEFAULT, self.editor_uid, DEFAULT, self.viewer_uid, self.foreign_wid, self.foreign_uid),
            )
        self.owner = {'scope': self.scope}
        self.editor = {'scope': AccessScope(Principal(self.editor_uid, DEFAULT))}
        self.viewer = {'scope': AccessScope(Principal(self.viewer_uid, DEFAULT))}
        self.nonmember = {'scope': AccessScope(Principal(self.nonmember_uid, DEFAULT))}
        self.foreign = {'scope': AccessScope(Principal(self.foreign_uid, self.foreign_wid))}

    def create_db(self, name='Test DB', properties=None, who=None, **extra):
        body = {'name': name, 'seed_samples': False, 'properties': properties or [], 'default_view': 'table'}
        body.update(extra)
        return self.routes['create_database'](body, who or self.owner)

    def db_meta(self, did):
        with self.db() as c:
            return c.execute('SELECT * FROM workspace_databases WHERE id=%s', (did,)).fetchone()

    def get_page(self, did, who=None, page=1):
        return self.routes['get_database'](did, page, who or self.owner)

    def add_row(self, did, body=None, who=None):
        payload = dict(body) if isinstance(body, dict) else {'title': 'Row', 'expected_db_rev': 1}
        payload.setdefault('create_page', False)
        return self.routes['create_row'](did, payload, who or self.owner)

    def s3_tracker(self):
        objects = self.objects
        class Tracker:
            def put_object(inner, **kw):
                objects[kw['Key']] = kw['Body']
            def delete_object(inner, **kw):
                objects.pop(kw['Key'], None)
        return Tracker()

    def make_note(self, title, *, workspace_id=DEFAULT, restricted=False, deleted=False, body='note body'):
        nid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body,restricted,deleted)
                   VALUES(%s,%s,%s,%s,%s,%s)""",
                (nid, workspace_id, title, body, restricted, deleted),
            )
        return nid


class DatabaseMigration33Tests(DatabaseSQLFixture):
    def test_fresh_and_seeded_32_migration_twice(self):
        with self.db() as c:
            versions = c.execute("SELECT version FROM schema_migrations WHERE version=33").fetchall()
            self.assertEqual(len(versions), 1)
            cols = {r['column_name'] for r in c.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_schema=%s AND table_name='workspace_databases'",
                (self.schema,),
            )}
            self.assertTrue({'rev', 'content_rev', 'views', 'default_view_id'} <= cols)
            row_cols = {r['column_name'] for r in c.execute(
                "SELECT column_name FROM information_schema.columns WHERE table_schema=%s AND table_name='database_rows'",
                (self.schema,),
            )}
            self.assertIn('rev', row_cols)
            # Simulate a seeded 32 database by removing 33's additive columns.
            c.execute('ALTER TABLE workspace_databases DROP COLUMN rev, DROP COLUMN content_rev, DROP COLUMN views, DROP COLUMN default_view_id')
            c.execute('ALTER TABLE database_rows DROP COLUMN rev')
            c.execute('DROP TABLE IF EXISTS note_properties, workspace_property_definitions')
            c.execute('DROP INDEX IF EXISTS database_rows_db_note_uidx')
            c.execute('DELETE FROM schema_migrations WHERE version IN (33, 40)')
            note_id = str(uuid.uuid4())
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'Linked','body')""",
                (note_id, DEFAULT),
            )
            db_id = str(uuid.uuid4())
            props = [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [{'value': 'One', 'color': 'gray'}]}]
            c.execute(
                """INSERT INTO workspace_databases(id,workspace_id,name,properties,default_view,created,updated)
                   VALUES(%s,%s,'Legacy',%s::jsonb,'board','2025-01-02 03:04:05+00','2025-01-02 03:04:05+00')""",
                (db_id, DEFAULT, json.dumps(props)),
            )
            row_id = str(uuid.uuid4())
            legacy_values = {'status': 'Other', 'unknown': 'keep'}
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position,created,updated)
                   VALUES(%s,%s,%s,%s,'Legacy row',%s::jsonb,0,'2025-01-02 03:04:05+00','2025-01-02 03:04:05+00')""",
                (row_id, db_id, DEFAULT, note_id, json.dumps(legacy_values)),
            )
            provider = c.execute(
                "INSERT INTO user_agent_providers(user_id,kind,name,base_url) "
                "VALUES(%s,'custom','Legacy','https://example.invalid') RETURNING provider_id",
                (OWNER,),
            ).fetchone()['provider_id']
            turn_id, session_id = str(uuid.uuid4()), str(uuid.uuid4())
            c.execute(
                """INSERT INTO chat_turn_commits(turn_id,user_id,workspace_id,session_id,expected_rev,committed_rev,
                   status,settled_at) VALUES(%s,%s,%s,%s,1,2,'legacy',clock_timestamp())""",
                (turn_id, OWNER, DEFAULT, session_id),
            )
            c.execute(
                """INSERT INTO agent_action_proposals(proposal_id,user_id,workspace_id,session_id,turn_id,
                   status,payload,created_at,expires_at)
                   VALUES(%s,%s,%s,%s,%s,'pending',%s,
                          '2025-01-01 00:00:00+00','2025-01-01 00:15:00+00')""",
                (str(uuid.uuid4()), OWNER, DEFAULT, session_id, turn_id, b'sealed'),
            )
        with self.db() as c:
            migrate(c)
            migrate(c)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=33').fetchone()['n'], 1)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=40').fetchone()['n'], 1)
            for idx_name in ('database_rows_db_note_uidx', 'database_rows_note_db_idx'):
                idx = c.execute(
                    """SELECT i.indisvalid, i.indisready FROM pg_index i
                       JOIN pg_class c ON c.oid=i.indexrelid
                       JOIN pg_namespace ns ON ns.oid=c.relnamespace
                       WHERE ns.nspname=%s AND c.relname=%s""",
                    (self.schema, idx_name),
                ).fetchone()
                self.assertIsNotNone(idx)
                self.assertTrue(idx['indisvalid'])
                self.assertTrue(idx['indisready'])
            for con_name in ('database_rows_note_workspace_fkey', 'database_rows_database_workspace_fkey'):
                con = c.execute(
                    """SELECT convalidated FROM pg_constraint
                       WHERE conrelid='database_rows'::regclass AND conname=%s""",
                    (con_name,),
                ).fetchone()
                self.assertIsNotNone(con)
                self.assertTrue(con['convalidated'])
            row = c.execute('SELECT * FROM workspace_databases WHERE id=%s', (db_id,)).fetchone()
            self.assertEqual((int(row['rev']), int(row['content_rev']), row['views'], row['default_view_id']), (1, 1, [], None))
            self.assertEqual(row['default_view'], 'board')
            self.assertEqual(row['name'], 'Legacy')
            self.assertEqual(row['properties'], props)
            dbrow = c.execute('SELECT * FROM database_rows WHERE id=%s', (row_id,)).fetchone()
            self.assertEqual(int(dbrow['rev']), 1)
            self.assertEqual(dbrow['values'], legacy_values)
            self.assertEqual(str(dbrow['note_id']), note_id)
            self.assertIsNotNone(c.execute('SELECT 1 FROM user_agent_providers WHERE provider_id=%s', (provider,)).fetchone())
            self.assertEqual(c.execute('SELECT count(*) AS n FROM agent_action_proposals').fetchone()['n'], 1)
        # Legacy four-view derivation works through the compatibility reader.
        page = self.get_page(db_id)
        self.assertEqual(page['database']['rev'], 1)
        self.assertEqual(page['database']['content_rev'], 1)
        self.assertEqual(page['database']['default_view_id'], 'legacy-board')
        self.assertEqual([v['id'] for v in page['database']['views']],
                         ['legacy-table', 'legacy-board', 'legacy-gallery', 'legacy-list'])
        self.assertEqual(page['rows'][0]['values'], {'status': 'Other'})

    def test_partial_additive_migration_33_installation(self):
        with self.db() as c:
            c.execute('ALTER TABLE workspace_databases DROP COLUMN views')
            c.execute('ALTER TABLE database_rows DROP COLUMN rev')
            c.execute('DELETE FROM schema_migrations WHERE version=33')
            db_id = str(uuid.uuid4())
            c.execute("INSERT INTO workspace_databases(id,workspace_id,name) VALUES(%s,%s,'Partial')", (db_id, DEFAULT))
        with self.db() as c:
            migrate(c)
            migrate(c)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=33').fetchone()['n'], 1)
            row = c.execute('SELECT rev, content_rev, views, default_view_id FROM workspace_databases WHERE id=%s', (db_id,)).fetchone()
            self.assertEqual((int(row['rev']), int(row['content_rev']), row['views'], row['default_view_id']), (1, 1, [], None))


class DatabaseTemplateLocaleTests(DatabaseSQLFixture):
    def test_starter_template_localization_and_valid_cover(self):
        default_db = self.routes['create_database']({'name': '기본 템플릿', 'template': 'tasks'}, self.owner)
        self.assertEqual(default_db['properties'][0]['name'], '상태')
        self.assertEqual(default_db['row_count'], 3)
        page = self.get_page(default_db['id'])
        self.assertEqual(page['rows'][0]['title'], 'LLM Wiki 아키텍처 정리')
        english = self.routes['create_database'](
            {'name': 'English template', 'template': 'wiki_hub', 'lang': 'en'}, self.owner)
        self.assertEqual(english['properties'][0]['name'], 'Category')
        self.assertEqual(english['properties'][0]['options'][0]['value'], 'Concept')
        en_page = self.get_page(english['id'])
        self.assertEqual(en_page['rows'][0]['title'], 'Graphstead RAG pipeline overview')
        covers = [r['cover'] for r in en_page['rows']]
        self.assertNotIn('gradient-aurora', covers)
        self.assertIn('gradient-lavender', covers)
        with self.assertRaises(ValueError):
            self.routes['create_database']({'name': 'Bad lang', 'lang': 'fr'}, self.owner)

    def test_blank_and_strict_template_defaults(self):
        for lang, table_name in (("ko", "표"), ("en", "Table")):
            blank = self.routes['create_database'](
                {'name': f'Blank {lang}', 'template': 'blank', 'lang': lang}, self.owner)
            self.assertEqual(blank['properties'], [])
            self.assertEqual(blank['row_count'], 0)
            self.assertEqual(blank['default_view'], 'table')
            self.assertEqual(blank['default_view_kind'], 'table')
            self.assertEqual(blank['views'][0]['kind'], 'table')
            self.assertEqual(blank['views'][0]['name'], table_name)
            self.assertEqual(self.get_page(blank['id'])['rows'], [])
        with self.db() as c:
            before_dbs = c.execute('SELECT count(*) AS n FROM workspace_databases').fetchone()['n']
        for bad in ('unknown', '', None, 5, ['blank']):
            with self.subTest(template=bad), self.assertRaises(ValueError):
                self.routes['create_database']({'name': 'Bad', 'template': bad}, self.owner)
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM workspace_databases').fetchone()['n'], before_dbs)
        default = self.routes['create_database']({'name': 'Implicit tasks'}, self.owner)
        self.assertEqual(default['default_view_kind'], 'board')
        self.assertEqual(default['row_count'], 3)
        self.assertEqual(default['properties'][0]['name'], '상태')
        for bad in ('true', 1, 0, None):
            with self.subTest(create_pages=bad), self.assertRaisesRegex(ValueError, 'create_pages'):
                self.routes['create_database'](
                    {'name': 'Bad flag', 'template': 'blank', 'create_pages': bad}, self.owner)

    def test_tasks_template_includes_tags_and_seeded_values(self):
        for lang, tag_name, expected_tag in (("ko", "태그", "기획"), ("en", "Tags", "Planning")):
            db = self.routes['create_database'](
                {'name': f'Tasks {lang}', 'template': 'tasks', 'lang': lang}, self.owner)
            by_id = {p['id']: p for p in db['properties']}
            self.assertTrue({'status', 'priority', 'due', 'tags', 'owner', 'done'} <= set(by_id))
            self.assertEqual(by_id['tags']['name'], tag_name)
            self.assertEqual(by_id['tags']['type'], 'multi_select')
            self.assertIn(expected_tag, [o['value'] for o in by_id['tags']['options']])
            page = self.get_page(db['id'])
            self.assertTrue(any(
                expected_tag in (r['values'].get('tags') or []) for r in page['rows']))
            self.assertTrue(all(
                r['values'].get('done') is not None for r in page['rows']))

    def test_explicit_old_tasks_schema_seeds_without_tags(self):
        for lang, catalog in (("ko", databases_api.STARTER_TEMPLATES), ("en", databases_api.STARTER_TEMPLATES_EN)):
            old_props = [p for p in catalog['tasks']['properties'] if p['id'] != 'tags']
            db = self.routes['create_database']({
                'name': f'Old tasks {lang}', 'template': 'tasks', 'lang': lang,
                'properties': old_props, 'seed_samples': True,
            }, self.owner)
            self.assertEqual(db['row_count'], 3)
            self.assertNotIn('tags', {p['id'] for p in db['properties']})
            page = self.get_page(db['id'])
            self.assertEqual(len(page['rows']), 3)
            for row in page['rows']:
                self.assertNotIn('tags', row['values'])
            new_db = self.routes['create_database']({
                'name': f'New tasks {lang}', 'template': 'tasks', 'lang': lang,
                'properties': catalog['tasks']['properties'], 'seed_samples': True,
            }, self.owner)
            new_page = self.get_page(new_db['id'])
            self.assertTrue(any(row['values'].get('tags') for row in new_page['rows']))
            with self.assertRaises(ValueError):
                databases_api.validate_row_values({'tags': ['RAG']}, old_props)
            old_wiki_props = [
                p for p in catalog['wiki_hub']['properties'] if p['id'] != 'tags'
            ]
            with self.assertRaisesRegex(ValueError, 'Unknown property id: tags'):
                self.routes['create_database']({
                    'name': f'Old wiki hub {lang}', 'template': 'wiki_hub', 'lang': lang,
                    'properties': old_wiki_props, 'seed_samples': True,
                }, self.owner)


class DatabasePOLifecycleTests(DatabaseSQLFixture):
    def test_linked_page_creation_paths_validation_and_rollback(self):
        with self.db() as c:
            before_notes = c.execute('SELECT count(*) AS n FROM notes').fetchone()['n']
        seeded = self.routes['create_database'](
            {'name': 'Linked tasks', 'template': 'tasks', 'create_pages': True}, self.editor)
        self.assertEqual(seeded['row_count'], 3)
        page = self.get_page(seeded['id'], self.editor)
        self.assertEqual(len(page['rows']), 3)
        self.assertEqual(len({r['note_id'] for r in page['rows']}), 3)
        for row in page['rows']:
            self.assertIsNotNone(row['note_id'])
            with self.db() as c:
                note = c.execute('SELECT * FROM notes WHERE id=%s', (row['note_id'],)).fetchone()
                self.assertEqual(note['title'], row['title'])
                self.assertEqual(str(note['workspace_id']), DEFAULT)
                self.assertTrue(note['body'].startswith('## Linked tasks\n'))
                self.assertEqual(
                    c.execute('SELECT wanted FROM jobs WHERE note_id=%s', (row['note_id'],)).fetchone()['wanted'], 1)
                ver = c.execute(
                    'SELECT object_key FROM versions WHERE note_id=%s AND rev=1',
                    (row['note_id'],),
                ).fetchone()
                self.assertIn(ver['object_key'], self.objects)
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'], before_notes + 3)
        before_objects = set(self.objects)
        unlinked = self.routes['create_database'](
            {'name': 'Unlinked tasks', 'template': 'tasks', 'create_pages': False}, self.editor)
        unlinked_page = self.get_page(unlinked['id'], self.editor)
        self.assertEqual(len(unlinked_page['rows']), 3)
        self.assertTrue(all(r['note_id'] is None for r in unlinked_page['rows']))
        self.assertEqual(set(self.objects), before_objects)

        props = [{'id': 'note', 'name': 'Note', 'type': 'text'}]
        db = self.create_db('Rows', props)
        did = db['id']
        for bad in ('yes', 1, None):
            with self.subTest(create_page=bad), self.assertRaisesRegex(ValueError, 'create_page'):
                self.routes['create_row'](
                    did, {'title': 'Row', 'expected_db_rev': 1, 'create_page': bad}, self.editor)
        before_objects = set(self.objects)
        for bad_title in ('x' * 181, '', '   ', '.hidden', 'bad/title', None, True, 5, {'x': 1}):
            with self.subTest(bad_title=bad_title), self.assertRaises(ValueError):
                self.routes['create_row'](
                    did, {'title': bad_title, 'expected_db_rev': 1, 'create_page': True}, self.editor)
        self.assertEqual(set(self.objects), before_objects)
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM database_rows WHERE database_id=%s', (did,)).fetchone()['n'], 0)
        linked = self.routes['create_row'](
            did,
            {
                'title': '  Cafe\u0301 task  ',
                'values': {'note': 'alpha'},
                'expected_db_rev': 1,
                'create_page': True,
                'icon': 'e:spark',
                'cover': 'gradient-ocean',
            },
            self.editor,
        )
        self.assertEqual(linked['title'], 'Caf\u00e9 task')
        self.assertIsNotNone(linked['note_id'])
        self.assertEqual(linked['values'], {'note': 'alpha'})
        with self.db() as c:
            note = c.execute('SELECT * FROM notes WHERE id=%s', (linked['note_id'],)).fetchone()
            self.assertEqual(note['title'], 'Caf\u00e9 task')
            self.assertEqual(note['icon'], 'spark')
            self.assertEqual(note['cover'], 'gradient-ocean')
            self.assertIn('- **Note**: alpha', note['body'])
        placeholder = self.routes['create_row'](
            did, {'expected_db_rev': 1, 'create_page': True}, self.editor)
        self.assertEqual(placeholder['title'], '제목 없음')
        self.assertIsNotNone(placeholder['note_id'])
        legacy = self.add_row(did, {'title': 'x' * 190, 'expected_db_rev': 1, 'create_page': False})
        before_objects = set(self.objects)
        for bad in ('yes', 1, None):
            with self.subTest(create_page=bad), self.assertRaisesRegex(ValueError, 'create_page'):
                self.routes['duplicate_row'](
                    did, legacy['id'],
                    {'expected_rev': 1, 'expected_db_rev': 1, 'create_page': bad}, self.editor)
        with self.assertRaises(ValueError):
            self.routes['duplicate_row'](
                did, legacy['id'],
                {'expected_rev': 1, 'expected_db_rev': 1, 'create_page': True}, self.editor)
        self.assertEqual(set(self.objects), before_objects)
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM database_rows WHERE database_id=%s', (did,)).fetchone()['n'], 3)
        source = self.add_row(
            did, {'title': 'Duplicate source', 'expected_db_rev': 1, 'values': {'note': 'copy'}, 'create_page': False})
        dup = self.routes['duplicate_row'](
            did, source['id'],
            {'expected_rev': 1, 'expected_db_rev': 1, 'create_page': True}, self.editor)
        self.assertEqual((dup['title'], dup['values']), ('Duplicate source', {'note': 'copy'}))
        self.assertIsNotNone(dup['note_id'])
        with self.db() as c:
            note = c.execute('SELECT * FROM notes WHERE id=%s', (dup['note_id'],)).fetchone()
            self.assertEqual(note['title'], 'Duplicate source')
            self.assertIn('- **Note**: copy', note['body'])
        unlinked_dup = self.routes['duplicate_row'](
            did, source['id'], {'expected_rev': 1, 'expected_db_rev': 1, 'create_page': False}, self.editor)
        self.assertIsNone(unlinked_dup['note_id'])
        before_objects = set(self.objects)
        with self.db() as c:
            before_rows = c.execute(
                'SELECT count(*) AS n FROM database_rows WHERE database_id=%s', (did,)).fetchone()['n']
            before_note_count = c.execute('SELECT count(*) AS n FROM notes').fetchone()['n']
        with patch.object(store, 'commit_uploaded_note', side_effect=RuntimeError('commit failed')):
            with self.assertRaisesRegex(RuntimeError, 'commit failed'):
                self.routes['create_row'](
                    did, {'title': 'Failing row', 'expected_db_rev': 1, 'create_page': True}, self.editor)
        self.assertEqual(set(self.objects), before_objects)
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM database_rows WHERE database_id=%s', (did,)).fetchone()['n'],
                before_rows,
            )
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'], before_note_count)

    def test_p0_1_open_page_upload_outside_lock_cleanup_and_ambiguous_commit(self):
        db = self.create_db('Open', [{'id': 'status', 'name': 'Status', 'type': 'text'}])
        did = db['id']
        row = self.add_row(did, {'title': 'Page row', 'expected_db_rev': 1, 'values': {'status': 'ready'}, 'create_page': False})
        rid = row['id']
        in_upload, release = threading.Event(), threading.Event()
        stored = self.objects
        keys = []
        class StalledS3:
            def put_object(inner, **kw):
                keys.append(kw['Key'])
                in_upload.set()
                if not release.wait(10):
                    raise AssertionError('stalled upload timeout')
                stored[kw['Key']] = kw['Body']
            def delete_object(inner, **kw):
                stored.pop(kw['Key'], None)
        result, errors = [], []
        def run():
            try:
                result.append(self.routes['open_or_create_row_page'](
                    did, rid, {'expected_rev': 1, 'expected_db_rev': 1}, self.editor))
            except BaseException as exc:
                errors.append(exc)
        with patch.object(store, 's3', return_value=StalledS3()):
            thread = threading.Thread(target=run)
            thread.start()
            try:
                self.assertTrue(in_upload.wait(5))
                with self.db() as c:
                    c.execute("SET LOCAL lock_timeout='250ms'")
                    c.execute('SELECT pg_advisory_xact_lock(%s)', (POLICY_LOCK,))
            finally:
                release.set()
                thread.join(10)
        self.assertFalse(thread.is_alive())
        self.assertEqual(errors, [])
        note_id = result[0]['note_id']
        self.assertEqual(len(keys), 1)
        self.assertIn(keys[0], self.objects)
        with self.db() as c:
            r = c.execute('SELECT note_id, rev FROM database_rows WHERE id=%s', (rid,)).fetchone()
            self.assertEqual(str(r['note_id']), note_id)
            self.assertEqual(int(r['rev']), 2)
            d = c.execute('SELECT content_rev, updated FROM workspace_databases WHERE id=%s', (did,)).fetchone()
            self.assertEqual(int(d['content_rev']), 3)
            self.assertEqual(c.execute('SELECT rev FROM notes WHERE id=%s AND NOT deleted', (note_id,)).fetchone()['rev'], 1)
            self.assertEqual(c.execute('SELECT wanted FROM jobs WHERE note_id=%s', (note_id,)).fetchone()['wanted'], 1)
        # Rollback cleanup when the row changes during the stalled upload.
        row2 = self.add_row(did, {'title': 'Row two', 'expected_db_rev': 1, 'create_page': False})
        rid2 = row2['id']
        in_upload2, release2 = threading.Event(), threading.Event()
        keys2, deleted2 = [], []
        class Stalled2:
            def put_object(inner, **kw):
                keys2.append(kw['Key'])
                stored[kw['Key']] = kw['Body']
                in_upload2.set()
                if not release2.wait(10):
                    raise AssertionError('timeout')
            def delete_object(inner, **kw):
                deleted2.append(kw['Key'])
                stored.pop(kw['Key'], None)
        errors2 = []
        def run2():
            try:
                self.routes['open_or_create_row_page'](did, rid2, {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
            except BaseException as exc:
                errors2.append(exc)
        with patch.object(store, 's3', return_value=Stalled2()):
            thread = threading.Thread(target=run2)
            thread.start()
            try:
                self.assertTrue(in_upload2.wait(5))
                # Concurrent row edit with the lock free after upload begins.
                self.routes['update_row'](did, rid2, {
                    'title': 'Changed during upload', 'expected_rev': 1, 'expected_db_rev': 1,
                }, self.editor)
            finally:
                release2.set()
                thread.join(10)
        self.assertEqual(len(errors2), 1)
        self.assertIsInstance(errors2[0], HTTPException)
        self.assertEqual(errors2[0].status_code, 409)
        self.assertEqual(deleted2, keys2)
        self.assertNotIn(keys2[0], self.objects)
        with self.db() as c:
            r = c.execute('SELECT note_id, rev, title FROM database_rows WHERE id=%s', (rid2,)).fetchone()
            self.assertIsNone(r['note_id'])
            self.assertEqual(r['title'], 'Changed during upload')
            self.assertEqual(int(r['rev']), 2)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes WHERE title=%s', ('Row two',)).fetchone()['n'], 0)
        # Stateful scope.stamp failure rolls back SQL and cleans up S3, never logs ambiguous.
        stamp_row = self.add_row(did, {'title': 'Stamp failure row', 'expected_db_rev': 1})
        stamp_rid = stamp_row['id']
        stamp_scope = AccessScope(Principal(self.editor_uid, DEFAULT), state={'policy_version': 1})
        before_stamp_objects = set(self.objects)
        with patch.object(store, 'log_ambiguous_commit') as ambiguous_stamp, \
                patch('app.access.version', side_effect=RuntimeError('policy read failed')):
            with self.assertRaisesRegex(RuntimeError, 'policy read failed'):
                self.routes['open_or_create_row_page'](
                    did, stamp_rid, {'expected_rev': 1, 'expected_db_rev': 1}, {'scope': stamp_scope})
        self.assertFalse(ambiguous_stamp.called)
        self.assertEqual(set(self.objects), before_stamp_objects)
        with self.db() as c:
            r = c.execute('SELECT note_id, rev FROM database_rows WHERE id=%s', (stamp_rid,)).fetchone()
            self.assertIsNone(r['note_id'])
            self.assertEqual(int(r['rev']), 1)
            self.assertEqual(
                c.execute("SELECT count(*) AS n FROM notes WHERE title='Stamp failure row'").fetchone()['n'],
                0,
            )
        # Ambiguous commit must retain the uploaded object and committed link.
        row3 = self.add_row(did, {'title': 'Ambiguous row', 'expected_db_rev': 1})
        rid3 = row3['id']
        uploaded3 = []
        class Tracking:
            def put_object(inner, **kw):
                uploaded3.append(kw['Key'])
                stored[kw['Key']] = kw['Body']
            def delete_object(inner, **kw):
                stored.pop(kw['Key'], None)
        class DropAfterCommit:
            def __init__(inner, inner_cm):
                inner._inner_cm = inner_cm
            def __enter__(inner):
                inner._inner_cm.__enter__()
                return inner._inner_cm
            def __exit__(inner, exc_type, exc, tb):
                res = inner._inner_cm.__exit__(exc_type, exc, tb)
                if exc_type is None:
                    raise psycopg.OperationalError('connection dropped after server COMMIT')
                return res
            def __getattr__(inner, name):
                return getattr(inner._inner_cm, name)
        with patch.object(store, 's3', return_value=Tracking()), \
                patch.object(workspace_api, 'db', lambda: DropAfterCommit(self.db())), \
                patch.object(store, 'log_ambiguous_commit') as ambiguous_commit:
            with self.assertRaises(psycopg.OperationalError):
                self.routes['open_or_create_row_page'](
                    did, rid3, {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
        ambiguous_commit.assert_called_once_with('policy_lock_open_page')
        self.assertEqual(len(uploaded3), 1)
        self.assertIn(uploaded3[0], self.objects)
        with self.db() as c:
            r = c.execute('SELECT note_id, rev FROM database_rows WHERE id=%s', (rid3,)).fetchone()
            self.assertEqual(int(r['rev']), 2)
            self.assertIsNotNone(r['note_id'])
            self.assertIsNotNone(c.execute('SELECT 1 FROM notes WHERE id=%s', (r['note_id'],)).fetchone())
        # Revoking editor rights during the upload rolls back and cleans up the uploaded object.
        row4 = self.add_row(did, {'title': 'Revoked row', 'expected_db_rev': 1})
        rid4 = row4['id']
        in_upload4, release4 = threading.Event(), threading.Event()
        keys4, deleted4 = [], []
        class Stalled4:
            def put_object(inner, **kw):
                keys4.append(kw['Key'])
                stored[kw['Key']] = kw['Body']
                in_upload4.set()
                if not release4.wait(10):
                    raise AssertionError('timeout')
            def delete_object(inner, **kw):
                deleted4.append(kw['Key'])
                stored.pop(kw['Key'], None)
        errors4 = []
        def run4():
            try:
                self.routes['open_or_create_row_page'](did, rid4, {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
            except BaseException as exc:
                errors4.append(exc)
        with patch.object(store, 's3', return_value=Stalled4()):
            thread = threading.Thread(target=run4)
            thread.start()
            try:
                self.assertTrue(in_upload4.wait(5))
                with self.db() as c:
                    c.execute("DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s", (DEFAULT, self.editor_uid))
            finally:
                release4.set()
                thread.join(10)
        self.assertEqual(len(errors4), 1)
        self.assertEqual(getattr(errors4[0], 'status_code', None), 403)
        self.assertEqual(deleted4, keys4)
        self.assertNotIn(keys4[0], self.objects)
        with self.db() as c:
            r = c.execute('SELECT note_id, rev FROM database_rows WHERE id=%s', (rid4,)).fetchone()
            self.assertIsNone(r['note_id'])
            self.assertEqual(int(r['rev']), 1)
            self.assertEqual(c.execute("SELECT count(*) AS n FROM notes WHERE title='Revoked row'").fetchone()['n'], 0)
        # Non-default workspace open-page preserves caller workspace, source, actor, readable link, and job.
        fdb = self.create_db('Foreign DB', [{'id': 'tag', 'name': 'Tag', 'type': 'text'}], who=self.foreign)
        frow = self.add_row(fdb['id'], {'title': 'Foreign page', 'expected_db_rev': 1}, who=self.foreign)
        with patch.object(store, 's3', return_value=self.s3_tracker()):
            fres = self.routes['open_or_create_row_page'](
                fdb['id'], frow['id'], {'expected_rev': 1, 'expected_db_rev': 1}, self.foreign)
        fnid = fres['note_id']
        with self.db() as c:
            fnote = c.execute('SELECT workspace_id, source_id, rev FROM notes WHERE id=%s', (fnid,)).fetchone()
            self.assertEqual(str(fnote['workspace_id']), self.foreign_wid)
            self.assertEqual(fnote['source_id'], 'workspace:' + self.foreign_wid)
            fver = c.execute('SELECT actor_id FROM version_metadata WHERE note_id=%s AND rev=1', (fnid,)).fetchone()
            self.assertEqual(str(fver['actor_id']), self.foreign_uid)
            self.assertEqual(c.execute('SELECT wanted FROM jobs WHERE note_id=%s', (fnid,)).fetchone()['wanted'], 1)
        fdetail = self.get_page(fdb['id'], who=self.foreign)
        self.assertEqual(fdetail['rows'][0]['note_id'], fnid)

    def test_p0_2_revisions_cas_bool_rejection_and_delete_bumps(self):
        db = self.create_db('CAS', [{'id': 'name', 'name': 'Name', 'type': 'text'}])
        did = db['id']
        self.assertEqual((db['rev'], db['content_rev']), (1, 1))
        row = self.add_row(did, {'title': 'One', 'expected_db_rev': 1, 'values': {'name': 'a'}})
        rid = row['id']
        self.assertEqual(row['rev'], 1)
        meta = self.db_meta(did)
        self.assertEqual((int(meta['rev']), int(meta['content_rev'])), (1, 2))
        # Two connections race on the same row revision.
        first = self.routes['update_row'](did, rid, {
            'title': 'Winner', 'expected_rev': 1, 'expected_db_rev': 1,
        }, self.editor)
        self.assertEqual(first['rev'], 2)
        with self.assertRaises(HTTPException) as stale:
            self.routes['update_row'](did, rid, {
                'title': 'Loser', 'expected_rev': 1, 'expected_db_rev': 1,
            }, self.editor)
        self.assertEqual(stale.exception.status_code, 409)
        with self.db() as c:
            stored = c.execute('SELECT title, rev FROM database_rows WHERE id=%s', (rid,)).fetchone()
            self.assertEqual((stored['title'], int(stored['rev'])), ('Winner', 2))
        # Independent rows both succeed.
        row2 = self.add_row(did, {'title': 'Two', 'expected_db_rev': 1})
        rid2 = row2['id']
        self.routes['update_row'](did, rid, {'expected_rev': 2, 'expected_db_rev': 1, 'values': {'name': 'b'}}, self.editor)
        self.routes['update_row'](did, rid2, {'expected_rev': 1, 'expected_db_rev': 1, 'values': {'name': 'c'}}, self.editor)
        # Strict revision validation rejects bool/absent/invalid.
        for bad in ({}, {'expected_rev': True, 'expected_db_rev': 1},
                    {'expected_rev': '3', 'expected_db_rev': 1},
                    {'expected_rev': 3, 'expected_db_rev': True}):
            body = {'title': 'bad'}
            body.update(bad)
            with self.assertRaises(ValueError):
                self.routes['update_row'](did, rid, body, self.editor)
        for bad in ({'title': 'x'}, {'title': 'x', 'expected_db_rev': True},
                    {'title': 'x', 'expected_db_rev': 0}, {'title': 'x', 'expected_db_rev': '1'}):
            with self.assertRaises(ValueError):
                self.routes['create_row'](did, bad, self.editor)
        for bad in ({}, {'expected_rev': True}, {'expected_rev': '1'},
                    {'expected_rev': 1, 'expected_content_rev': True},
                    {'expected_rev': 1, 'expected_content_rev': 1}):
            if bad == {'expected_rev': 1, 'expected_content_rev': 1}:
                continue
            with self.assertRaises(ValueError):
                self.routes['update_database'](did, {'name': 'X', **bad}, self.editor)
        for bad in ({'expected_rev': 1}, {'expected_rev': 1, 'expected_content_rev': True}):
            with self.assertRaises(ValueError):
                self.routes['delete_database'](did, bad, self.editor)
        # Stale row delete is rejected without deleting; valid delete bumps content_rev.
        with self.assertRaises(HTTPException) as stale_del:
            self.routes['delete_row'](did, rid, {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
        self.assertEqual(stale_del.exception.status_code, 409)
        before = self.db_meta(did)
        self.routes['delete_row'](did, rid, {'expected_rev': 3, 'expected_db_rev': 1}, self.editor)
        after = self.db_meta(did)
        self.assertEqual(int(after['rev']), int(before['rev']))
        self.assertEqual(int(after['content_rev']), int(before['content_rev']) + 1)
        self.assertGreaterEqual(after['updated'], before['updated'])
        # Metadata rename invalidates stale row create; bool revision rejected on open-page.
        self.routes['update_database'](did, {'name': 'Renamed', 'expected_rev': 1}, self.editor)
        with self.assertRaises(HTTPException) as stale_create:
            self.routes['create_row'](did, {'title': 'late', 'expected_db_rev': 1}, self.editor)
        self.assertEqual(stale_create.exception.status_code, 409)
        with self.assertRaises(ValueError):
            self.routes['open_or_create_row_page'](did, rid2, {'expected_rev': True, 'expected_db_rev': 2}, self.editor)
        with self.assertRaises(ValueError):
            self.routes['duplicate_row'](did, rid2, {'expected_rev': 1, 'expected_db_rev': True}, self.editor)
        # Stale duplicate source and DB delete preconditions.
        self.routes['update_row'](did, rid2, {'title': 'Two changed', 'expected_rev': 2, 'expected_db_rev': 2}, self.editor)
        with self.assertRaises(HTTPException) as stale_dup:
            self.routes['duplicate_row'](did, rid2, {'expected_rev': 1, 'expected_db_rev': 2}, self.editor)
        self.assertEqual(stale_dup.exception.status_code, 409)
        with self.assertRaises(HTTPException) as stale_db_del:
            self.routes['delete_database'](did, {'expected_rev': 1, 'expected_content_rev': int(after['content_rev'])}, self.editor)
        self.assertEqual(stale_db_del.exception.status_code, 409)
        current = self.db_meta(did)
        with self.assertRaises(HTTPException) as stale_content:
            self.routes['delete_database'](did, {'expected_rev': 2, 'expected_content_rev': 1}, self.editor)
        self.assertEqual(stale_content.exception.status_code, 409)
        linked = self.make_note('Survives DB delete')
        with self.db() as c:
            c.execute('UPDATE database_rows SET note_id=%s WHERE id=%s', (linked, rid2))
        self.routes['delete_database'](did, {
            'expected_rev': int(current['rev']), 'expected_content_rev': int(current['content_rev']),
        }, self.editor)
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM workspace_databases WHERE id=%s', (did,)).fetchone())
            self.assertIsNotNone(c.execute('SELECT 1 FROM notes WHERE id=%s AND NOT deleted', (linked,)).fetchone())

    def test_p0_3_strict_changed_keys_legacy_values_and_schema_remap_cap(self):
        props = [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'One', 'color': 'gray'}, {'value': 'Two', 'color': 'blue'},
                {'value': 'Three', 'color': 'green'}]},
            {'id': 'tags', 'name': 'Tags', 'type': 'multi_select', 'options': [
                {'value': 'RAG', 'color': 'blue'}, {'value': 'Wiki', 'color': 'purple'}]},
            {'id': 'done', 'name': 'Done', 'type': 'checkbox'},
            {'id': 'pts', 'name': 'Points', 'type': 'number'},
            {'id': 'due', 'name': 'Due', 'type': 'date'},
            {'id': 'link', 'name': 'Link', 'type': 'url'},
            {'id': 'note', 'name': 'Note', 'type': 'text'},
        ]
        db = self.create_db('Strict', props)
        did = db['id']
        bad_values = [
            ['not', 'object'], {'unknown': 'x'}, {1: 'x'}, {'note': 'a\x00b'},
            {'done': 'false'}, {'done': 1}, {'pts': '42'}, {'pts': True},
            {'due': '2026-02-31'}, {'due': '2026-1-1'}, {'link': 'javascript:alert(1)'},
            {'status': 'Other'}, {'tags': ['RAG', 'RAG']}, {'tags': ['Other']},
            {'tags': ['x'] * 21}, {'tags': ['a\x00b']}, {'tags': ['x' * 61]},
            {'tags': ['line\nbreak']}, {'note': 'x' * 301}, {'note': ''},
        ]
        for values in bad_values:
            with self.subTest(values=values), self.assertRaises(ValueError):
                self.routes['create_row'](did, {
                    'title': 'Bad', 'values': values, 'expected_db_rev': 1,
                }, self.editor)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM database_rows WHERE database_id=%s', (did,)).fetchone()['n'], 0)
        row = self.add_row(did, {
            'title': 'Valid', 'expected_db_rev': 1,
            'values': {'done': False, 'pts': 0, 'due': '2024-02-29', 'status': 'One',
                       'tags': ['RAG'], 'link': 'https://example.invalid/x', 'note': 'kept'},
        })
        rid = row['id']
        for values in ({'pts': '10'}, {'done': 'false'}, {'due': '2024-02-30'}, {'unknown': 'x'}, ['x']):
            with self.subTest(values=values), self.assertRaises(ValueError):
                self.routes['update_row'](did, rid, {
                    'values': values, 'expected_rev': 1, 'expected_db_rev': 1,
                }, self.editor)
        with self.db() as c:
            stored = c.execute('SELECT values, rev FROM database_rows WHERE id=%s', (rid,)).fetchone()
            self.assertEqual(int(stored['rev']), 1)
            self.assertEqual(stored['values']['pts'], 0)
            self.assertIs(stored['values']['done'], False)
        # Legacy row preserves untouched invalid/unknown values at rest; output hides unknown key.
        legacy_id = str(uuid.uuid4())
        legacy_values = {'done': 'false', 'pts': '42', 'due': '2026-02-31',
                         'status': 'Other', 'note': 'legacy', 'secretkey': 'secretlegacy'}
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Legacy',%s::jsonb,10)""",
                (legacy_id, did, DEFAULT, json.dumps(legacy_values)),
            )
            content_before = int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (did,)).fetchone()['content_rev'])
        updated = self.routes['update_row'](did, legacy_id, {
            'values': {'note': 'updated'}, 'expected_rev': 1, 'expected_db_rev': 1,
        }, self.editor)
        self.assertEqual(updated['rev'], 2)
        self.assertEqual(updated['values']['note'], 'updated')
        self.assertEqual(updated['values']['done'], 'false')
        self.assertEqual(updated['values']['due'], '2026-02-31')
        self.assertNotIn('secretkey', updated['values'])
        with self.db() as c:
            stored = c.execute('SELECT values FROM database_rows WHERE id=%s', (legacy_id,)).fetchone()['values']
            self.assertEqual(stored['secretkey'], 'secretlegacy')
            self.assertEqual(stored['status'], 'Other')
            self.assertEqual(stored['done'], 'false')
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (did,)).fetchone()['content_rev']),
                             content_before + 1)
        searched = self.routes['query_database'](did, {'q': 'secretlegacy'}, self.editor)
        self.assertEqual(searched['matched_count'], 0)
        # Schema rename/reorder + option remap with saved view rewrite.
        views = [{
            'id': 'main', 'name': 'Main', 'kind': 'table', 'visible_properties': ['count', 'status', 'tags'],
            'widths': {'title': 200, 'status': 120},
            'filters': [{'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'Two'}],
            'sorts': [{'field': {'kind': 'property', 'id': 'status'}, 'direction': 'asc'}],
            'group_by': 'status', 'date_property_id': None,
        }, {
            'id': 'cal', 'name': 'Calendar', 'kind': 'calendar', 'visible_properties': ['due'],
            'widths': {}, 'filters': [], 'sorts': [], 'group_by': None, 'date_property_id': 'due',
        }]
        db2 = self.create_db('Schema', [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'One', 'color': 'gray'}, {'value': 'Two', 'color': 'blue'},
                {'value': 'Three', 'color': 'green'}]},
            {'id': 'tags', 'name': 'Tags', 'type': 'multi_select', 'options': [
                {'value': 'RAG', 'color': 'blue'}, {'value': 'Wiki', 'color': 'purple'}]},
            {'id': 'count', 'name': 'Count', 'type': 'number'},
            {'id': 'due', 'name': 'Due', 'type': 'date'},
        ])
        did2 = db2['id']
        self.routes['update_database'](did2, {'views': views, 'default_view_id': 'main', 'expected_rev': 1}, self.editor)
        r1 = self.routes['create_row'](did2, {'title': 'R1', 'expected_db_rev': 2, 'create_page': False,
            'values': {'status': 'Two', 'tags': ['RAG', 'Wiki'], 'count': 1, 'due': '2024-02-29'}}, self.editor)
        r2 = self.routes['create_row'](did2, {'title': 'R2', 'expected_db_rev': 2, 'create_page': False,
            'values': {'status': 'One', 'tags': ['RAG'], 'count': 2}}, self.editor)
        r3 = self.routes['create_row'](did2, {'title': 'R3', 'expected_db_rev': 2, 'create_page': False,
            'values': {'status': 'Two', 'tags': ['Wiki'], 'count': 3}}, self.editor)
        meta2 = self.db_meta(did2)
        self.assertEqual(int(meta2['rev']), 2)
        self.assertEqual(int(meta2['content_rev']), 4)
        # Rename/reorder without rewriting rows leaves row revs and content_rev intact.
        renamed_props = [
            {'id': 'tags', 'name': 'Labels', 'type': 'multi_select', 'options': [
                {'value': 'RAG', 'color': 'blue'}, {'value': 'Wiki', 'color': 'purple'}]},
            {'id': 'status', 'name': 'Stage', 'type': 'select', 'options': [
                {'value': 'One', 'color': 'gray'}, {'value': 'Two', 'color': 'blue'},
                {'value': 'Three', 'color': 'green'}]},
            {'id': 'count', 'name': 'Total', 'type': 'number'},
            {'id': 'due', 'name': 'Due', 'type': 'date'},
        ]
        updated_db = self.routes['update_database'](did2, {
            'properties': renamed_props, 'expected_rev': 2,
        }, self.editor)
        self.assertEqual((updated_db['rev'], updated_db['content_rev']), (3, 4))
        self.assertEqual([p['id'] for p in updated_db['properties']], ['tags', 'status', 'count', 'due'])
        with self.db() as c:
            self.assertEqual(c.execute('SELECT rev FROM database_rows WHERE id=%s', (r1['id'],)).fetchone()['rev'], 1)
        # Type change with existing rows requires an explicit migration.
        bad_type = [dict(p) for p in renamed_props]
        bad_type[1] = {'id': 'status', 'name': 'Stage', 'type': 'text'}
        with self.assertRaises(HTTPException) as type_err:
            self.routes['update_database'](did2, {'properties': bad_type, 'expected_rev': 3}, self.editor)
        self.assertEqual(type_err.exception.status_code, 409)
        # Unmapped removed options are rejected before any change.
        removed_no_map = [dict(p) for p in renamed_props]
        removed_no_map[1] = {'id': 'status', 'name': 'Stage', 'type': 'select', 'options': [
            {'value': 'One', 'color': 'gray'}, {'value': 'Three', 'color': 'green'}]}
        with self.assertRaises(HTTPException) as map_err:
            self.routes['update_database'](did2, {
                'properties': removed_no_map, 'expected_rev': 3, 'expected_content_rev': 4,
            }, self.editor)
        self.assertEqual(map_err.exception.status_code, 409)
        # Missing expected_content_rev is required for rewrites.
        remapped_props = [
            {'id': 'tags', 'name': 'Labels', 'type': 'multi_select', 'options': [
                {'value': 'Wiki', 'color': 'purple'}]},
            {'id': 'status', 'name': 'Stage', 'type': 'select', 'options': [
                {'value': 'One', 'color': 'gray'}, {'value': 'Done', 'color': 'green'}]},
            {'id': 'count', 'name': 'Total', 'type': 'number'},
            {'id': 'due', 'name': 'Due', 'type': 'date'},
        ]
        option_remaps = {'status': {'Two': 'Done', 'Three': None}, 'tags': {'RAG': 'Wiki'}}
        with self.assertRaises(ValueError):
            self.routes['update_database'](did2, {
                'properties': remapped_props, 'option_remaps': option_remaps, 'expected_rev': 3,
            }, self.editor)
        with self.assertRaises(HTTPException) as stale_content:
            self.routes['update_database'](did2, {
                'properties': remapped_props, 'option_remaps': option_remaps,
                'expected_rev': 3, 'expected_content_rev': 3,
            }, self.editor)
        self.assertEqual(stale_content.exception.status_code, 409)
        remapped = self.routes['update_database'](did2, {
            'properties': remapped_props, 'option_remaps': option_remaps,
            'expected_rev': 3, 'expected_content_rev': 4,
        }, self.editor)
        self.assertEqual((remapped['rev'], remapped['content_rev']), (4, 5))
        self.assertEqual(remapped['views'][0]['filters'][0]['value'], 'Done')
        with self.db() as c:
            rows = {str(r['id']): r for r in c.execute('SELECT * FROM database_rows WHERE database_id=%s', (did2,))}
            self.assertEqual(rows[r1['id']]['values']['status'], 'Done')
            self.assertEqual(rows[r1['id']]['values']['tags'], ['Wiki'])
            self.assertEqual(rows[r1['id']]['values']['count'], 1)
            self.assertEqual(int(rows[r1['id']]['rev']), 2)
            self.assertEqual(rows[r2['id']]['values']['status'], 'One')
            self.assertEqual(rows[r2['id']]['values']['tags'], ['Wiki'])
            self.assertEqual(rows[r3['id']]['values']['status'], 'Done')
            self.assertEqual(int(rows[r3['id']]['rev']), 2)
        # Removing a property rewrites all affected rows and bumps revs/content_rev.
        without_count = [p for p in remapped_props if p['id'] != 'count']
        cleaned = self.routes['update_database'](did2, {
            'properties': without_count, 'expected_rev': 4, 'expected_content_rev': 5,
        }, self.editor)
        self.assertEqual((cleaned['rev'], cleaned['content_rev']), (5, 6))
        self.assertEqual([p['id'] for p in cleaned['properties']], ['tags', 'status', 'due'])
        with self.db() as c:
            rows = {str(r['id']): r for r in c.execute('SELECT * FROM database_rows WHERE database_id=%s', (did2,))}
            for row in rows.values():
                self.assertNotIn('count', row['values'])
                self.assertEqual(int(row['rev']), 3)
        # Property ID reuse is rejected while a legacy row still holds that key.
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Legacy key',%s::jsonb,99)""",
                (str(uuid.uuid4()), did2, DEFAULT, json.dumps({'removed_key': 'live'})),
            )
        reuse = without_count + [{'id': 'removed_key', 'name': 'Reused', 'type': 'text'}]
        with self.assertRaises(HTTPException) as reuse_err:
            self.routes['update_database'](did2, {'properties': reuse, 'expected_rev': 5}, self.editor)
        self.assertEqual(reuse_err.exception.status_code, 409)
        # Rewrite cap: 501 affected rows fails atomically; 500 succeeds.
        cap_props = [{'id': 's', 'name': 'S', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]}]
        for count in (501, 500):
            cap_db = self.create_db(f'Cap{count}', cap_props)
            with self.db() as c:
                c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                       SELECT gen_random_uuid(),%s,%s,'R' || i,'{"s":"A"}'::jsonb,i-1
                       FROM generate_series(1,%s) i""",
                    (cap_db['id'], DEFAULT, count),
                )
            new_props = [{'id': 's', 'name': 'S', 'type': 'select', 'options': [
                {'value': 'B', 'color': 'blue'}]}]
            if count == 501:
                with self.assertRaises(HTTPException) as cap_err:
                    self.routes['update_database'](cap_db['id'], {
                        'properties': new_props, 'option_remaps': {'s': {'A': 'B'}},
                        'expected_rev': 1, 'expected_content_rev': 1,
                    }, self.editor)
                self.assertEqual(cap_err.exception.status_code, 409)
                with self.db() as c:
                    self.assertEqual(c.execute("SELECT count(*) AS n FROM database_rows WHERE values->>'s'='A'").fetchone()['n'], 501)
                    meta = c.execute('SELECT rev, content_rev, properties FROM workspace_databases WHERE id=%s', (cap_db['id'],)).fetchone()
                    self.assertEqual((int(meta['rev']), int(meta['content_rev'])), (1, 1))
            else:
                ok = self.routes['update_database'](cap_db['id'], {
                    'properties': new_props, 'option_remaps': {'s': {'A': 'B'}},
                    'expected_rev': 1, 'expected_content_rev': 1,
                }, self.editor)
                self.assertEqual((ok['rev'], ok['content_rev']), (2, 2))
                with self.db() as c:
                    self.assertEqual(c.execute("SELECT count(*) AS n FROM database_rows WHERE values->>'s'='B'").fetchone()['n'], 500)
                    self.assertEqual(c.execute("SELECT count(DISTINCT rev) AS n FROM database_rows WHERE database_id=%s", (cap_db['id'],)).fetchone()['n'], 1)

    def test_p0_4_link_redaction_and_cross_workspace_isolation(self):
        live = self.make_note('Live local')
        restricted = self.make_note('Restricted local', restricted=True)
        deleted = self.make_note('Deleted local', deleted=True)
        foreign_note = self.make_note('Foreign local', workspace_id=self.foreign_wid)
        with self.db() as c:
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (foreign_note, self.editor_uid, OWNER))
        db = self.create_db('Links', [{'id': 'note', 'name': 'Note', 'type': 'text'}])
        did = db['id']
        row_ids = []
        with self.db() as c:
            for idx, nid in enumerate((live, restricted, deleted)):
                rid = str(uuid.uuid4())
                row_ids.append(rid)
                c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,%s,'{}'::jsonb,%s)""",
                    (rid, did, DEFAULT, nid, f'Link {idx}', idx),
                )
            foreign_row = str(uuid.uuid4())
        with self.db() as c:
            # Workspace-bound foreign keys reject cross-workspace links outright.
            with self.assertRaises(psycopg.Error), c.transaction():
                c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,'Foreign note link','{}'::jsonb,999)""",
                    (str(uuid.uuid4()), did, DEFAULT, foreign_note),
                )
            with self.assertRaises(psycopg.Error), c.transaction():
                c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                       VALUES(%s,%s,%s,'Foreign row','{}'::jsonb,999)""",
                    (foreign_row, did, self.foreign_wid),
                )
        listed = self.routes['list_databases'](row=self.editor)
        entry = next(d for d in listed if d['id'] == did)
        # Zero-leak ACL: unreadable/deleted linked notes are completely hidden from counts and rows.
        self.assertEqual(entry['row_count'], 1)
        page = self.get_page(did, self.editor)
        self.assertEqual(page['database']['row_count'], 1)
        self.assertEqual([r['id'] for r in page['rows']], [row_ids[0]])
        self.assertEqual([r['note_id'] for r in page['rows']], [live])
        self.assertEqual(page['rows'][0]['position'], 0)
        query = self.routes['query_database'](did, {}, self.editor)
        self.assertEqual(query['row_count'], 1)
        self.assertEqual([r['note_id'] for r in query['rows']], [live])
        # Hidden row mutations are indistinguishable from missing rows.
        with self.assertRaises(HTTPException) as hidden_update:
            self.routes['update_row'](did, row_ids[1], {
                'title': 'nope', 'expected_rev': 1, 'expected_db_rev': 1,
            }, self.editor)
        self.assertEqual(hidden_update.exception.status_code, 404)
        with self.assertRaises(HTTPException) as missing_update:
            self.routes['update_row'](did, foreign_row, {
                'title': 'nope', 'expected_rev': 1, 'expected_db_rev': 1,
            }, self.editor)
        self.assertEqual(missing_update.exception.status_code, 404)
        with self.assertRaises(HTTPException) as hidden_delete:
            self.routes['delete_row'](did, row_ids[1], {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
        self.assertEqual(hidden_delete.exception.status_code, 404)
        with self.assertRaises(HTTPException) as hidden_page:
            self.routes['open_or_create_row_page'](did, row_ids[1], {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
        self.assertEqual(hidden_page.exception.status_code, 404)
        # Foreign workspace cannot read or mutate this database.
        with self.assertRaises(HTTPException) as foreign_get:
            self.routes['get_database'](did, 1, self.foreign)
        self.assertEqual(foreign_get.exception.status_code, 404)
        with self.assertRaises(HTTPException) as foreign_q:
            self.routes['query_database'](did, {}, self.foreign)
        self.assertIn(foreign_q.exception.status_code, (403, 404))
        with self.assertRaises(HTTPException) as foreign_put:
            self.routes['update_database'](did, {'name': 'x', 'expected_rev': 1}, self.foreign)
        self.assertGreaterEqual(foreign_put.exception.status_code, 403)
        # New row uses dense visible ordinal (only one visible row before it), despite hidden gaps.
        created = self.add_row(did, {'title': 'New', 'expected_db_rev': 1}, self.editor)
        self.assertEqual(created['position'], 1)
        with self.db() as c:
            stored = c.execute('SELECT position FROM database_rows WHERE id=%s', (created['id'],)).fetchone()
            self.assertEqual(int(stored['position']), 3)
        # Viewer can read rows but cannot create.
        viewer_page = self.get_page(did, self.viewer)
        self.assertEqual(viewer_page['database']['row_count'], 2)
        with self.assertRaises(HTTPException) as viewer_create:
            self.routes['create_row'](did, {'title': 'x', 'expected_db_rev': 1}, self.viewer)
        self.assertEqual(viewer_create.exception.status_code, 403)

    def test_multi_select_tags_lossless_cap_cas_and_denied_writes(self):
        props = [
            {'id': 'tags', 'name': 'Tags', 'type': 'multi_select', 'options': [
                {'value': 'In progress, review', 'color': 'blue'},
                {'value': 'RAG', 'color': 'purple'},
            ]},
            {'id': 'labels', 'name': 'Labels', 'type': 'multi_select', 'options': []},
            {'id': 'done', 'name': 'Done', 'type': 'checkbox'},
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'Todo', 'color': 'gray'}, {'value': 'Done', 'color': 'green'},
            ]},
        ]
        db = self.create_db('Tags', props)
        did = db['id']
        twenty = [f't{i}' for i in range(20)]
        row = self.add_row(did, {
            'title': 'Task', 'expected_db_rev': 1,
            'values': {
                'tags': ['In progress, review', 'RAG'],
                'labels': twenty,
                'done': False,
                'status': 'Todo',
            },
        })
        rid = row['id']
        self.assertEqual(row['values']['tags'], ['In progress, review', 'RAG'])
        self.assertEqual(row['values']['labels'], twenty)
        self.assertIs(row['values']['done'], False)
        updated = self.routes['update_row'](did, rid, {
            'values': {'tags': ['In progress, review'], 'done': False, 'status': None},
            'expected_rev': 1, 'expected_db_rev': 1,
        }, self.editor)
        self.assertEqual(updated['values']['tags'], ['In progress, review'])
        self.assertIs(updated['values']['done'], False)
        self.assertNotIn('status', updated['values'])
        self.assertEqual(updated['rev'], 2)
        bad_patches = (
            {'tags': ['x' * 61]},
            {'tags': ['a\x00b']},
            {'labels': twenty + ['t20']},
            {'labels': ['dup', 'dup']},
            {'tags': ['Other']},
            {'tags': 'RAG'},
        )
        for bad in bad_patches:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.routes['update_row'](did, rid, {
                    'values': bad, 'expected_rev': 2, 'expected_db_rev': 1,
                }, self.editor)
        with self.assertRaises(HTTPException) as stale:
            self.routes['update_row'](did, rid, {
                'values': {'tags': []}, 'expected_rev': 1, 'expected_db_rev': 1,
            }, self.editor)
        self.assertEqual(stale.exception.status_code, 409)
        with self.db() as c:
            stored = c.execute('SELECT rev, values FROM database_rows WHERE id=%s', (rid,)).fetchone()
            self.assertEqual(int(stored['rev']), 2)
            self.assertEqual(stored['values']['tags'], ['In progress, review'])
            self.assertEqual(stored['values']['labels'], twenty)
        for who in (self.viewer, self.nonmember, self.foreign):
            with self.subTest(who=who), self.assertRaises(HTTPException) as denied:
                self.routes['update_row'](did, rid, {
                    'values': {'tags': []}, 'expected_rev': 2, 'expected_db_rev': 1,
                }, who)
            self.assertIn(denied.exception.status_code, (403, 404))
        with self.db() as c:
            stored = c.execute('SELECT rev, values FROM database_rows WHERE id=%s', (rid,)).fetchone()
            self.assertEqual(int(stored['rev']), 2)
            self.assertEqual(stored['values']['tags'], ['In progress, review'])

    def test_p0_5_unavailable_links_titles_and_existing_page(self):
        db = self.create_db('Pages', [{'id': 'note', 'name': 'Note', 'type': 'text'}])
        did = db['id']
        trashed = self.make_note('Trashed', deleted=True)
        restricted = self.make_note('Restricted', restricted=True)
        live = self.make_note('Live')
        rows = {}
        with self.db() as c:
            for name, nid, pos in (('trashed', trashed, 0), ('restricted', restricted, 1), ('live', live, 2), ('unlinked', None, 3)):
                rid = str(uuid.uuid4())
                rows[name] = rid
                title = ('x' * 181) if name == 'unlinked' else name.title()
                c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,%s,'{}'::jsonb,%s)""",
                    (rid, did, DEFAULT, nid, title, pos),
                )
        before_objects = dict(self.objects)
        before_notes = None
        with self.db() as c:
            before_notes = c.execute('SELECT count(*) AS n FROM notes').fetchone()['n']
        for name in ('trashed', 'restricted'):
            with self.assertRaises(HTTPException) as err:
                self.routes['open_or_create_row_page'](
                    did, rows[name], {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
            self.assertEqual(err.exception.status_code, 404)
        # Existing readable link is returned without creating a note or uploading an object.
        existing = self.routes['open_or_create_row_page'](
            did, rows['live'], {'expected_rev': 1, 'expected_db_rev': 1}, self.viewer)
        self.assertEqual(existing, {'note_id': live})
        self.assertEqual(self.objects, before_objects)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'], before_notes)
            for name, nid in (('trashed', trashed), ('restricted', restricted)):
                self.assertEqual(str(c.execute('SELECT note_id FROM database_rows WHERE id=%s', (rows[name],)).fetchone()['note_id']), nid)
        # Viewer cannot create a page for an unlinked row; outsiders cannot open existing links.
        with self.assertRaises(HTTPException) as viewer_create:
            self.routes['open_or_create_row_page'](
                did, rows['unlinked'], {'expected_rev': 1, 'expected_db_rev': 1}, self.viewer)
        self.assertEqual(viewer_create.exception.status_code, 403)
        for who in (self.nonmember, self.foreign):
            with self.subTest(who=who), self.assertRaises(HTTPException) as denied:
                self.routes['open_or_create_row_page'](
                    did, rows['live'], {'expected_rev': 1, 'expected_db_rev': 1}, who)
            self.assertIn(denied.exception.status_code, (403, 404))
        # 181-character row title is rejected before uploading anything.
        with self.assertRaises(ValueError):
            self.routes['open_or_create_row_page'](
                did, rows['unlinked'], {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
        self.assertEqual(self.objects, before_objects)
        with self.db() as c:
            r = c.execute('SELECT note_id, rev FROM database_rows WHERE id=%s', (rows['unlinked'],)).fetchone()
            self.assertIsNone(r['note_id'])
            self.assertEqual(int(r['rev']), 1)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'], before_notes)
        # Fix the title and confirm a normal creation still works.
        with self.db() as c:
            c.execute("UPDATE database_rows SET title='Valid title' WHERE id=%s", (rows['unlinked'],))
        created = self.routes['open_or_create_row_page'](
            did, rows['unlinked'], {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
        with self.db() as c:
            r = c.execute('SELECT note_id, rev FROM database_rows WHERE id=%s', (rows['unlinked'],)).fetchone()
            self.assertEqual(str(r['note_id']), created['note_id'])
            self.assertEqual(int(r['rev']), 2)

    def test_duplicate_and_manual_reorder(self):
        db = self.create_db('Lifecycle', [{'id': 'note', 'name': 'Note', 'type': 'text'}])
        did = db['id']
        a = self.routes['create_row'](did, {'title': 'A', 'expected_db_rev': 1, 'values': {'note': 'alpha'}, 'create_page': False}, self.editor)
        b = self.routes['create_row'](did, {'title': 'B', 'expected_db_rev': 1, 'create_page': False}, self.editor)
        c = self.routes['create_row'](did, {'title': 'C', 'expected_db_rev': 1, 'create_page': False}, self.editor)
        self.assertEqual([a['position'], b['position'], c['position']], [0, 1, 2])
        linked = self.make_note('Duplicate source page')
        with self.db() as c:
            c.execute('UPDATE database_rows SET note_id=%s WHERE id=%s', (linked, a['id']))
            c.execute("INSERT INTO note_properties(workspace_id,note_id,properties,rev) VALUES(%s,%s,%s::jsonb,1)",
                      (DEFAULT, linked, json.dumps({'note': 'alpha'})))
        dup = self.routes['duplicate_row'](did, a['id'], {'expected_rev': 1, 'expected_db_rev': 1, 'create_page': False}, self.editor)
        self.assertNotEqual(dup['id'], a['id'])
        self.assertIsNone(dup['note_id'])
        self.assertEqual((dup['title'], dup['values'], dup['position'], dup['rev']), ('Duplicate source page', {'note': 'alpha'}, 3, 1))
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes WHERE title=%s', ('Duplicate source page',)).fetchone()['n'], 1)
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (did,)).fetchone()['content_rev']), 5)
        # Source update invalidates a stale duplicate.
        self.routes['update_row'](did, a['id'], {
            'title': 'A2', 'expected_rev': 1, 'expected_db_rev': 1,
            'expected_content_rev': int(self.db_meta(did)['content_rev']),
            'expected_note_rev': 1,
        }, self.editor)
        with self.assertRaises(HTTPException) as stale:
            self.routes['duplicate_row'](did, a['id'], {'expected_rev': 1, 'expected_db_rev': 1, 'create_page': False}, self.editor)
        self.assertEqual(stale.exception.status_code, 409)
        valid_dup = self.routes['duplicate_row'](did, a['id'], {'expected_rev': 2, 'expected_db_rev': 1, 'create_page': False}, self.editor)
        self.assertEqual(valid_dup['title'], 'A2')
        # Manual reorder: C before B, only affected rows bump revs.
        order_db = self.create_db('Order')
        odid = order_db['id']
        oa = self.routes['create_row'](odid, {'title': 'A', 'expected_db_rev': 1}, self.editor)
        ob = self.routes['create_row'](odid, {'title': 'B', 'expected_db_rev': 1}, self.editor)
        oc = self.routes['create_row'](odid, {'title': 'C', 'expected_db_rev': 1}, self.editor)
        meta = self.db_meta(odid)
        self.assertEqual(int(meta['content_rev']), 4)
        moved = self.routes['update_row'](odid, oc['id'], {
            'expected_rev': 1, 'expected_db_rev': 1,
            'expected_content_rev': int(meta['content_rev']),
            'before_row_id': ob['id'],
        }, self.editor)
        self.assertEqual((moved['position'], moved['rev']), (1, 2))
        with self.db() as c:
            order = c.execute(
                'SELECT id, position, rev FROM database_rows WHERE database_id=%s ORDER BY position, created, id', (odid,)
            ).fetchall()
            self.assertEqual([str(r['id']) for r in order], [oa['id'], oc['id'], ob['id']])
            by_id = {str(r['id']): r for r in order}
            self.assertEqual((int(by_id[oa['id']]['position']), int(by_id[oa['id']]['rev'])), (0, 1))
            self.assertEqual((int(by_id[oc['id']]['position']), int(by_id[oc['id']]['rev'])), (1, 2))
            self.assertEqual((int(by_id[ob['id']]['position']), int(by_id[ob['id']]['rev'])), (2, 2))
        meta2 = self.db_meta(odid)
        self.assertEqual(int(meta2['content_rev']), 5)
        # Missing/stale content revision and bad neighbors are rejected.
        with self.assertRaises(ValueError):
            self.routes['update_row'](odid, oc['id'], {
                'expected_rev': 2, 'expected_db_rev': 1, 'before_row_id': None,
            }, self.editor)
        with self.assertRaises(HTTPException) as stale_move:
            self.routes['update_row'](odid, oc['id'], {
                'expected_rev': 2, 'expected_db_rev': 1, 'before_row_id': None,
                'expected_content_rev': int(meta['content_rev']),
            }, self.editor)
        self.assertEqual(stale_move.exception.status_code, 409)
        with self.assertRaises(ValueError):
            self.routes['update_row'](odid, oc['id'], {
                'expected_rev': 2, 'expected_db_rev': 1, 'before_row_id': oc['id'],
                'expected_content_rev': int(meta2['content_rev']),
            }, self.editor)
        with self.assertRaises(HTTPException) as missing_neighbor:
            self.routes['update_row'](odid, oc['id'], {
                'expected_rev': 2, 'expected_db_rev': 1, 'before_row_id': str(uuid.uuid4()),
                'expected_content_rev': int(meta2['content_rev']),
            }, self.editor)
        self.assertEqual(missing_neighbor.exception.status_code, 404)
        # Move to end with null neighbor.
        ended = self.routes['update_row'](odid, oc['id'], {
            'expected_rev': 2, 'expected_db_rev': 1, 'before_row_id': None,
            'expected_content_rev': int(meta2['content_rev']),
        }, self.editor)
        self.assertEqual((ended['position'], ended['rev']), (2, 3))
        with self.db() as c:
            order = c.execute(
                'SELECT id, position, rev FROM database_rows WHERE database_id=%s ORDER BY position',
                (odid,),
            ).fetchall()
            self.assertEqual([str(r['id']) for r in order], [oa['id'], ob['id'], oc['id']])
            self.assertEqual([int(r['rev']) for r in order], [1, 3, 3])

    def test_saved_views_calendar_and_cap(self):
        due_db = self.create_db('Views', [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'One', 'color': 'gray'}, {'value': 'Two', 'color': 'blue'}]},
            {'id': 'due', 'name': 'Due', 'type': 'date'},
        ])
        did = due_db['id']
        self.assertEqual(due_db['views'][0]['id'], 'legacy-table')
        self.assertEqual([v['kind'] for v in due_db['views']], ['table', 'board', 'gallery', 'list'])
        self.assertEqual(due_db['default_view_id'], 'legacy-table')
        # Reading virtual views does not write.
        self.get_page(did)
        self.routes['list_databases'](row=self.owner)
        meta = self.db_meta(did)
        self.assertEqual((meta['views'], meta['default_view_id'], int(meta['rev'])), ([], None, 1))
        # First explicit shared save materializes the four virtual views with valid non-legacy IDs.
        materialized = self.routes['update_database'](did, {'default_view_id': 'legacy-board', 'expected_rev': 1}, self.editor)
        self.assertEqual([v['id'] for v in materialized['views']], ['view-table', 'view-board', 'view-gallery', 'view-list'])
        self.assertEqual([v['kind'] for v in materialized['views']], ['table', 'board', 'gallery', 'list'])
        self.assertEqual(materialized['default_view_id'], 'view-board')
        self.assertEqual(materialized['default_view'], 'board')
        self.assertEqual(materialized['rev'], 2)
        stored = self.db_meta(did)
        self.assertEqual(len(stored['views']), 4)
        self.assertEqual(stored['default_view_id'], 'view-board')
        # Subsequent schema edit validates the materialized views cleanly without legacy- ID rejection.
        renamed_props = [dict(p) for p in materialized['properties']]
        renamed_props[0]['name'] = 'State'
        after_prop = self.routes['update_database'](did, {
            'properties': renamed_props, 'expected_rev': 2, 'expected_content_rev': 1,
        }, self.editor)
        self.assertEqual(after_prop['default_view_id'], 'view-board')
        # Save named table + calendar views; calendar default mirrors legacy default_view to table.
        views = [
            {
                'id': 'tbl', 'name': 'Table', 'kind': 'table', 'visible_properties': ['status', 'due'],
                'widths': {'title': 180, 'status': 640, 'due': 96},
                'filters': [{'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'Two'}],
                'filter_match': 'or',
                'sorts': [{'field': {'kind': 'builtin', 'name': 'position'}, 'direction': 'asc'}],
                'group_by': 'status', 'date_property_id': None,
            },
            {
                'id': 'cal', 'name': 'Schedule', 'kind': 'calendar', 'visible_properties': ['due'],
                'widths': {'title': 640}, 'filters': [], 'filter_match': 'and', 'sorts': [], 'group_by': None,
                'date_property_id': 'due',
            },
        ]
        saved = self.routes['update_database'](did, {
            'views': views, 'default_view_id': 'cal', 'expected_rev': 3,
        }, self.editor)
        self.assertEqual(saved['default_view_id'], 'cal')
        self.assertEqual(saved['default_view_kind'], 'calendar')
        self.assertEqual(saved['default_view'], 'table')
        self.assertEqual(saved['rev'], 4)
        loaded = self.get_page(did, self.owner)
        self.assertEqual(loaded['database']['default_view_kind'], 'calendar')
        self.assertEqual(loaded['database']['views'][1]['id'], 'cal')
        self.assertEqual(loaded['database']['views'][0]['filter_match'], 'or')
        self.assertEqual(loaded['database']['views'][0]['widths'], {'title': 180, 'status': 640, 'due': 96})
        stored = self.db_meta(did)
        self.assertEqual(stored['default_view'], 'table')
        self.assertEqual(stored['default_view_id'], 'cal')
        # Invalid views are rejected without writes.
        base_rev = 4
        invalid_views = [
            'not-a-list',
            [{'id': f'v{i}', 'name': f'V{i}', 'kind': 'table'} for i in range(21)],
            [{'id': 'x', 'name': 'X', 'kind': 'table'}, {'id': 'x', 'name': 'Y', 'kind': 'table'}],
            [{'id': 'legacy-x', 'name': 'X', 'kind': 'table'}],
            [{'id': 'x', 'name': 'X', 'kind': 'timeline'}],
            [{'id': 'x', 'name': 'X', 'kind': 'table', 'widths': {'title': 179}}],
            [{'id': 'x', 'name': 'X', 'kind': 'table', 'widths': {'title': 641}}],
            [{'id': 'x', 'name': 'X', 'kind': 'table', 'widths': {'status': 95}}],
            [{'id': 'x', 'name': 'X', 'kind': 'table', 'widths': {'status': 641}}],
            [{'id': 'x', 'name': 'X', 'kind': 'table', 'visible_properties': ['missing']}],
            [{'id': 'x', 'name': 'X', 'kind': 'table', 'filters': [
                {'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'One'}] * 13}],
            [{'id': 'x', 'name': 'X', 'kind': 'table', 'sorts': [
                {'field': {'kind': 'builtin', 'name': 'title'}, 'direction': 'asc'}] * 4}],
            [{'id': 'x', 'name': 'X', 'kind': 'table', 'group_by': 'due'}],
            [{'id': 'x', 'name': 'X', 'kind': 'calendar', 'date_property_id': None}],
            [{'id': 'x', 'name': 'X', 'kind': 'calendar', 'date_property_id': 'status'}],
            [{'id': 'x', 'name': 'X', 'kind': 'table', 'filters': [
                {'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'Nope'}]}],
            [{'id': 'x', 'name': 'X', 'kind': 'table', 'sorts': [
                {'field': {'kind': 'builtin', 'name': 'title'}, 'direction': 'sideways'}]}],
        ]
        for bad in invalid_views:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.routes['update_database'](did, {'views': bad, 'expected_rev': base_rev}, self.editor)
        with self.db() as c:
            unchanged = c.execute('SELECT rev, views, default_view_id FROM workspace_databases WHERE id=%s', (did,)).fetchone()
            self.assertEqual((int(unchanged['rev']), len(unchanged['views']), unchanged['default_view_id']), (4, 2, 'cal'))
        # Saved OR filter_match is persisted and honored when querying by view_id.
        self.routes['update_database'](did, {
            'views': [{
                'id': 'orview', 'name': 'OR view', 'kind': 'table',
                'visible_properties': ['status'], 'widths': {},
                'filters': [
                    {'field': {'kind': 'builtin', 'name': 'title'}, 'op': 'equals', 'value': 'One'},
                    {'field': {'kind': 'builtin', 'name': 'title'}, 'op': 'equals', 'value': 'Two'},
                ],
                'filter_match': 'or', 'sorts': [], 'group_by': None, 'date_property_id': None,
            }],
            'default_view_id': 'orview', 'expected_rev': 4,
        }, self.editor)
        self.routes['create_row'](did, {'title': 'One', 'expected_db_rev': 5}, self.editor)
        self.routes['create_row'](did, {'title': 'Two', 'expected_db_rev': 5}, self.editor)
        self.routes['create_row'](did, {'title': 'Three', 'expected_db_rev': 5}, self.editor)
        or_match = self.routes['query_database'](did, {'view_id': 'orview'}, self.viewer)
        self.assertEqual(sorted(r['title'] for r in or_match['rows']), ['One', 'Two'])
        # Legacy default_view change mirrors default_view_id while views exist.
        mirrored = self.routes['update_database'](did, {'default_view': 'table', 'expected_rev': 5}, self.editor)
        self.assertEqual(mirrored['default_view'], 'table')
        self.assertEqual(mirrored['default_view_id'], 'orview')
        self.assertEqual(mirrored['default_view_kind'], 'table')
        # 20 views are allowed.
        twenty = [{'id': f'v{i}', 'name': f'V{i}', 'kind': 'table'} for i in range(20)]
        self.routes['update_database'](did, {'views': twenty, 'default_view_id': 'v0', 'expected_rev': 6}, self.editor)
        with self.db() as c:
            self.assertEqual(len(c.execute('SELECT views FROM workspace_databases WHERE id=%s', (did,)).fetchone()['views']), 20)

    def test_whole_database_query_pagination_group_and_snapshot(self):
        # 101 databases with deterministic ordering and continuation.
        db_ids = []
        target_did = str(uuid.uuid4())
        with self.db() as c:
            for i in range(101):
                did = target_did if i == 0 else str(uuid.uuid4())
                db_ids.append(did)
                name = f'DB {i:03d}'
                props = []
                if i == 0:
                    props = [
                        {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                            {'value': 'Todo', 'color': 'gray'}, {'value': 'Doing', 'color': 'blue'},
                            {'value': 'Done', 'color': 'green'}, {'value': 'Wild', 'color': 'yellow'},
                            {'value': 'Num', 'color': 'purple'}, {'value': 'Date', 'color': 'orange'}]},
                        {'id': 'num', 'name': 'Num', 'type': 'number'},
                        {'id': 'due', 'name': 'Due', 'type': 'date'},
                        {'id': 'flag', 'name': 'Flag', 'type': 'checkbox'},
                        {'id': 'tags', 'name': 'Tags', 'type': 'multi_select', 'options': [
                            {'value': 'A', 'color': 'blue'}, {'value': 'B', 'color': 'purple'}]},
                        {'id': 'text', 'name': 'Text', 'type': 'text'},
                    ]
                c.execute(
                    """INSERT INTO workspace_databases(id,workspace_id,name,properties,default_view,updated)
                       VALUES(%s,%s,%s,%s::jsonb,'table', clock_timestamp() - make_interval(secs=>%s))""",
                    (did, DEFAULT, name, json.dumps(props), i * 60),
                )
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   SELECT gen_random_uuid(),%s,%s,
                     CASE i
                       WHEN 1 THEN 'literal 100%% done'
                       WHEN 2 THEN 'literal a_b done'
                       WHEN 3 THEN 'literal back' || chr(92) || 'slash done'
                       WHEN 501 THEN 'needle 501'
                       ELSE 'Row ' || i
                     END,
                     CASE
                       WHEN i IN (1,2,3) THEN jsonb_build_object('status','Wild')
                       WHEN i IN (10,11,12) THEN jsonb_build_object('status','Num') ||
                         CASE WHEN i=10 THEN '{"num":10}'::jsonb
                              WHEN i=11 THEN '{"num":2}'::jsonb ELSE '{}'::jsonb END
                       WHEN i=20 THEN '{"status":"Date","due":"2024-02-29"}'::jsonb
                       WHEN i=21 THEN '{"status":"Date","due":"2024-03-01"}'::jsonb
                       WHEN i=22 THEN '{"status":"Date","due":"2024-02-30"}'::jsonb
                       WHEN i=23 THEN '{"status":"Date","due":"2026-01-01"}'::jsonb
                       WHEN i=24 THEN '{"status":"Date"}'::jsonb
                       ELSE jsonb_build_object('status','Todo')
                     END,
                     i-1
                   FROM generate_series(1,1001) i""",
                (target_did, DEFAULT),
            )
            c.execute("UPDATE workspace_databases SET content_rev=1001 WHERE id=%s", (target_did,))
        page1 = Response()
        first = self.routes['list_databases'](row=self.owner, response=page1, limit=100, offset=0)
        self.assertEqual(len(first), 100)
        self.assertEqual(page1.headers.get('x-databases-has-more'), 'true')
        self.assertEqual(page1.headers.get('x-databases-next-offset'), '100')
        self.assertEqual(first[0]['id'], target_did)
        self.assertEqual(first[0]['row_count'], 1001)
        page2 = Response()
        second = self.routes['list_databases'](row=self.owner, response=page2, limit=100, offset=100)
        self.assertEqual(len(second), 1)
        self.assertEqual(page2.headers.get('x-databases-has-more'), 'false')
        self.assertEqual(len({d['id'] for d in first + second}), 101)
        # Row 501 is found from a whole-DB query across all 1,001 rows.
        found = self.routes['query_database'](target_did, {'q': 'needle 501'}, self.viewer)
        self.assertEqual(found['matched_count'], 1)
        self.assertEqual(found['row_count'], 1001)
        self.assertEqual(found['rows'][0]['title'], 'needle 501')
        self.assertEqual(found['rows'][0]['position'], 500)
        page = self.routes['query_database'](target_did, {'page': 11, 'limit': 50}, self.viewer)
        self.assertEqual(page['rows'][0]['title'], 'needle 501')
        self.assertTrue(page['has_more'])
        self.assertEqual(page['rev'], 1)
        self.assertEqual(page['content_rev'], 1001)
        # Literal substring semantics for %, _, and backslash.
        self.assertEqual([r['title'] for r in self.routes['query_database'](target_did, {'q': '100%'}, self.viewer)['rows']],
                         ['literal 100% done'])
        self.assertEqual([r['title'] for r in self.routes['query_database'](target_did, {'q': 'a_b'}, self.viewer)['rows']],
                         ['literal a_b done'])
        self.assertEqual([r['title'] for r in self.routes['query_database'](target_did, {'q': '\\'}, self.viewer)['rows']],
                         ['literal back\\slash done'])
        # Numeric ordering: 2 before 10; explicit NULLS LAST for both directions.
        num_filter = [{'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'Num'}]
        asc = self.routes['query_database'](target_did, {
            'filters': num_filter,
            'sorts': [{'field': {'kind': 'property', 'id': 'num'}, 'direction': 'asc'}],
        }, self.viewer)
        self.assertEqual([r['title'] for r in asc['rows']], ['Row 11', 'Row 10', 'Row 12'])
        desc = self.routes['query_database'](target_did, {
            'filters': num_filter,
            'sorts': [{'field': {'kind': 'property', 'id': 'num'}, 'direction': 'desc'}],
        }, self.viewer)
        self.assertEqual([r['title'] for r in desc['rows']], ['Row 10', 'Row 11', 'Row 12'])
        # Typed AND/OR filters and operator validation.
        or_result = self.routes['query_database'](target_did, {
            'filters': {'match': 'or', 'clauses': [
                {'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'Num'},
                {'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'Date'},
            ]},
        }, self.viewer)
        self.assertEqual(or_result['matched_count'], 8)
        and_result = self.routes['query_database'](target_did, {
            'filters': [
                {'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'Num'},
                {'field': {'kind': 'property', 'id': 'num'}, 'op': 'gt', 'value': 2},
            ],
        }, self.viewer)
        self.assertEqual([r['title'] for r in and_result['rows']], ['Row 10'])
        for bad in (
            {'filters': [{'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'Num'}] * 13},
            {'filters': [{'field': {'kind': 'property', 'id': 'num'}, 'op': 'equals', 'value': True}]},
            {'filters': [{'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'Nope'}]},
            {'filters': [{'field': {'kind': 'property', 'id': 'missing'}, 'op': 'is_empty'}]},
            {'sorts': [{'field': {'kind': 'property', 'id': 'num'}, 'direction': 'asc'}] * 4},
            {'sorts': [{'field': {'kind': 'property', 'id': 'num'}, 'direction': 'up'}]},
            {'group_by': 'num'}, {'group_by': 'missing'},
            {'limit': 0}, {'limit': 501}, {'limit': True}, {'page': 0}, {'page': True},
            {'q': 'x' * 241}, {'views': []}, {'date_from': '2024-02-30', 'date_property_id': 'due'},
            {'date_from': '2024-03-01', 'date_to': '2024-02-29', 'date_property_id': 'due'},
            {'date_from': '2024-02-29'},
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.routes['query_database'](target_did, bad, self.viewer)
        # Calendar date range respects leap day and excludes malformed legacy dates.
        ranged = self.routes['query_database'](target_did, {
            'date_property_id': 'due', 'date_from': '2024-02-29', 'date_to': '2024-03-01',
        }, self.viewer)
        self.assertEqual([r['title'] for r in ranged['rows']], ['Row 20', 'Row 21'])
        self.assertEqual(ranged['matched_count'], 2)
        # Checkbox literal search matches PostgreSQL boolean JSON values.
        with self.db() as c:
            c.execute("UPDATE workspace_databases SET properties=properties || '[{\"id\":\"flag\",\"name\":\"Flag\",\"type\":\"checkbox\"}]'::jsonb WHERE id=%s", (target_did,))
            c.execute("UPDATE database_rows SET values=values || '{\"flag\":true}'::jsonb WHERE database_id=%s AND title='Row 20'", (target_did,))
        bool_hit = self.routes['query_database'](target_did, {'q': 'true'}, self.viewer)
        self.assertIn('Row 20', [r['title'] for r in bool_hit['rows']])
        undated = self.routes['query_database'](target_did, {
            'date_property_id': 'due', 'date_from': '2024-02-29', 'date_to': '2024-03-01',
            'filters': [{'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'Date'}],
        }, self.viewer)
        self.assertEqual(undated['matched_count'], 2)
        # undated_only applies separately from user's OR filter expression (and 12-clause limit).
        undated_or = self.routes['query_database'](target_did, {
            'date_property_id': 'due', 'undated_only': True,
            'filters': {
                'match': 'or',
                'clauses': [
                    {'field': {'kind': 'builtin', 'name': 'title'}, 'op': 'equals', 'value': 'Row 20'},
                    {'field': {'kind': 'builtin', 'name': 'title'}, 'op': 'equals', 'value': 'Row 24'},
                ],
            },
        }, self.viewer)
        self.assertEqual([r['title'] for r in undated_or['rows']], ['Row 24'])
        # Group totals and group_key paging.
        grouped = self.routes['query_database'](target_did, {'group_by': 'status', 'limit': 5}, self.viewer)
        self.assertEqual(grouped['group_totals'], [
            {'key': 'Date', 'count': 5}, {'key': 'Num', 'count': 3},
            {'key': 'Todo', 'count': 990}, {'key': 'Wild', 'count': 3},
        ])
        todo = self.routes['query_database'](target_did, {'group_by': 'status', 'group_key': 'Todo', 'limit': 5}, self.viewer)
        self.assertEqual(todo['matched_count'], 990)
        self.assertEqual(len(todo['rows']), 5)
        self.assertTrue(todo['has_more'])
        self.assertEqual(len(todo['group_totals']), 4)
        missing_group = self.routes['query_database'](target_did, {'group_by': 'status', 'group_key': 'Missing'}, self.viewer)
        self.assertEqual((missing_group['matched_count'], missing_group['rows']), (0, []))
        empty = self.routes['query_database'](target_did, {'q': 'no-such-value'}, self.viewer)
        self.assertEqual((empty['matched_count'], empty['rows'], empty['has_more'], empty['group_totals']), (0, [], False, []))
        # Saved view applies filters, sorts and group before pagination.
        self.routes['update_database'](target_did, {
            'views': [{
                'id': 'nums', 'name': 'Nums', 'kind': 'table',
                'visible_properties': ['status', 'num'], 'widths': {'num': 120},
                'filters': num_filter,
                'sorts': [{'field': {'kind': 'property', 'id': 'num'}, 'direction': 'asc'}],
                'group_by': 'status', 'date_property_id': None,
            }],
            'default_view_id': 'nums', 'expected_rev': 1,
        }, self.editor)
        by_view = self.routes['query_database'](target_did, {'view_id': 'nums', 'expected_rev': 2}, self.viewer)
        self.assertEqual([r['title'] for r in by_view['rows']], ['Row 11', 'Row 10', 'Row 12'])
        self.assertEqual(by_view['group_totals'], [{'key': 'Num', 'count': 3}])
        with self.assertRaises(ValueError):
            self.routes['query_database'](target_did, {'view_id': 'missing'}, self.viewer)
        # Snapshot invalidation after row insert/update and DB metadata change.
        meta = self.db_meta(target_did)
        self.assertEqual(int(meta['rev']), 2)
        self.assertEqual(int(meta['content_rev']), 1001)
        self.routes['create_row'](target_did, {'title': 'Extra', 'expected_db_rev': 2}, self.editor)
        with self.assertRaises(HTTPException) as stale_content:
            self.routes['query_database'](target_did, {'expected_content_rev': 1001}, self.viewer)
        self.assertEqual(stale_content.exception.status_code, 409)
        after_insert = self.routes['query_database'](target_did, {
            'expected_rev': 2, 'expected_content_rev': 1002,
        }, self.viewer)
        self.assertEqual(after_insert['row_count'], 1002)
        self.routes['update_database'](target_did, {'name': 'Renamed', 'expected_rev': 2}, self.editor)
        with self.assertRaises(HTTPException) as stale_rev:
            self.routes['query_database'](target_did, {'expected_rev': 2}, self.viewer)
        self.assertEqual(stale_rev.exception.status_code, 409)
        # Delete bumps content_rev as well.
        with self.db() as c:
            extra = c.execute("SELECT id, rev FROM database_rows WHERE database_id=%s AND title='Extra'", (target_did,)).fetchone()
        self.routes['delete_row'](target_did, str(extra['id']), {
            'expected_rev': int(extra['rev']), 'expected_db_rev': 3,
        }, self.editor)
        with self.db() as c:
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (target_did,)).fetchone()['content_rev']), 1003)
        with self.assertRaises(HTTPException) as stale_after_delete:
            self.routes['query_database'](target_did, {'expected_content_rev': 1002}, self.viewer)
        self.assertEqual(stale_after_delete.exception.status_code, 409)


class GlobalNotePropertiesTests(DatabaseSQLFixture):
    def test_migration_40_dedup_option_merge_and_backfill(self):
        nid = str(uuid.uuid4())
        with self.db() as c:
            c.execute('DROP TABLE IF EXISTS note_properties, workspace_property_definitions')
            c.execute('DROP INDEX IF EXISTS database_rows_db_note_uidx')
            c.execute('DELETE FROM schema_migrations WHERE version=40')
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body)
                   VALUES(%s,%s,'Legacy Linked Note','body')""",
                (nid, DEFAULT),
            )
            db1 = str(uuid.uuid4())
            db2 = str(uuid.uuid4())
            c.execute(
                """INSERT INTO workspace_databases(id,workspace_id,name,properties,created,updated)
                   VALUES(%s,%s,'DB1',%s::jsonb,'2025-01-01 00:00:00+00','2025-01-01 00:00:00+00')""",
                (db1, DEFAULT, json.dumps([
                    {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [{'value': 'Open', 'color': 'gray'}]},
                ])),
            )
            c.execute(
                """INSERT INTO workspace_databases(id,workspace_id,name,properties,created,updated)
                   VALUES(%s,%s,'DB2',%s::jsonb,'2025-01-02 00:00:00+00','2025-01-02 00:00:00+00')""",
                (db2, DEFAULT, json.dumps([
                    {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                        {'value': 'Open', 'color': 'gray'},
                        {'value': 'Closed', 'color': 'green'},
                    ]},
                ])),
            )
            # Insert duplicate (db1, nid) links and distinct properties across db1 and db2.
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position,created,updated)
                   VALUES(%s,%s,%s,%s,'First',%s::jsonb,0,'2025-01-01 00:00:00+00','2025-01-01 00:00:00+00')""",
                (str(uuid.uuid4()), db1, DEFAULT, nid, json.dumps({'status': 'Open', 'a': '1'})),
            )
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position,created,updated)
                   VALUES(%s,%s,%s,%s,'Duplicate',%s::jsonb,1,'2025-01-02 00:00:00+00','2025-01-02 00:00:00+00')""",
                (str(uuid.uuid4()), db1, DEFAULT, nid, json.dumps({'status': 'Closed'})),
            )
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position,created,updated)
                   VALUES(%s,%s,%s,%s,'Second DB',%s::jsonb,0,'2025-01-03 00:00:00+00','2025-01-03 00:00:00+00')""",
                (str(uuid.uuid4()), db2, DEFAULT, nid, json.dumps({'b': '2'})),
            )
        with self.db() as c:
            migrate(c)
            migrate(c)
            self.assertEqual(
                c.execute('SELECT count(*) AS n FROM database_rows WHERE database_id=%s AND note_id=%s', (db1, nid)).fetchone()['n'],
                1,
            )
            wpd = c.execute("SELECT options FROM workspace_property_definitions WHERE workspace_id=%s AND id='status'", (DEFAULT,)).fetchone()
            self.assertEqual({o['value'] for o in wpd['options']}, {'Open', 'Closed'})
            np_row = c.execute('SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()
            self.assertEqual(np_row['properties'], {'status': 'Closed', 'a': '1', 'b': '2'})
            self.assertEqual(int(np_row['rev']), 1)

    def test_attach_notes_dedup_acl_and_global_property_sync(self):
        n1 = self.make_note('Shared Doc', body='hello')
        restricted = self.make_note('Hidden Doc', restricted=True)
        deleted = self.make_note('Deleted Doc', deleted=True)
        foreign = self.make_note('Foreign Doc', workspace_id=self.foreign_wid)

        db1 = self.create_db('Tasks A', [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'Todo', 'color': 'gray'},
                {'value': 'Done', 'color': 'green'},
            ]},
            {'id': 'owner', 'name': 'Owner', 'type': 'text'},
        ])
        db2 = self.create_db('Roadmap B', [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'Todo', 'color': 'gray'},
                {'value': 'Done', 'color': 'green'},
                {'value': 'Shipped', 'color': 'purple'},
            ]},
        ])

        # ACL checks on attach-notes.
        db1_rev = int(self.db_meta(db1['id'])['rev'])
        for bad in (restricted, deleted, foreign):
            with self.subTest(bad=bad), self.assertRaises(HTTPException) as err:
                self.routes['attach_notes_to_database'](
                    db1['id'], {'note_ids': [bad], 'expected_db_rev': db1_rev}, self.editor)
            self.assertEqual(err.exception.status_code, 404)

        # Attach n1 to db1 and db2; re-attaching deduplicates idempotently.
        db1_rev = int(self.db_meta(db1['id'])['rev'])
        res1 = self.routes['attach_notes_to_database'](
            db1['id'], {'note_ids': [n1, n1], 'expected_db_rev': db1_rev}, self.editor)
        self.assertEqual(len(res1['attached']), 1)
        self.assertEqual(res1['already_attached'], [])
        res1_again = self.routes['attach_notes_to_database'](
            db1['id'], {'note_ids': [n1], 'expected_db_rev': db1_rev}, self.editor)
        self.assertEqual(res1_again['attached'], [])
        self.assertEqual(res1_again['already_attached'], [n1])

        db2_rev = int(self.db_meta(db2['id'])['rev'])
        res2 = self.routes['attach_notes_to_database'](
            db2['id'], {'note_ids': [n1], 'expected_db_rev': db2_rev}, self.editor)
        self.assertEqual(len(res2['attached']), 1)

        # Record notes.rev before editing global properties.
        with self.db() as c:
            note_rev_before = int(c.execute('SELECT rev FROM notes WHERE id=%s', (n1,)).fetchone()['rev'])

        # Workspace property catalog create/list/update.
        created_prop = self.routes['create_workspace_property'](
            {'id': 'team', 'name': 'Team', 'type': 'text'}, self.editor)
        self.assertEqual(created_prop['id'], 'team')
        updated_prop = self.routes['update_workspace_property']('team', {'name': 'Squad', 'expected_rev': 1}, self.editor)
        self.assertEqual(updated_prop['name'], 'Squad')
        catalog = self.routes['list_workspace_properties'](row=self.viewer)
        self.assertIn('team', {p['id'] for p in catalog})

        # Edit properties from the note page; check notes.rev is untouched and both DBs reflect changes.
        np_get = self.routes['get_note_properties'](n1, self.viewer)
        self.assertEqual(np_get['properties_rev'], 0)
        self.assertEqual({d['id'] for d in np_get['databases']}, {db1['id'], db2['id']})

        np_put = self.routes['update_note_properties'](
            n1, {'properties': {'status': 'Done', 'owner': 'Alice', 'team': 'Core'}, 'expected_rev': 0}, self.editor)
        self.assertEqual(np_put['properties_rev'], 1)
        self.assertEqual(np_put['properties'], {'status': 'Done', 'owner': 'Alice', 'team': 'Core'})

        # Stale expected_rev must 409.
        with self.assertRaises(HTTPException) as stale_np:
            self.routes['update_note_properties'](
                n1, {'properties': {'owner': 'Bob'}, 'expected_rev': 0}, self.editor)
        self.assertEqual(stale_np.exception.status_code, 409)

        with self.db() as c:
            note_rev_after = int(c.execute('SELECT rev FROM notes WHERE id=%s', (n1,)).fetchone()['rev'])
        self.assertEqual(note_rev_after, note_rev_before)

        q1 = self.routes['query_database'](db1['id'], {}, self.viewer)
        q2 = self.routes['query_database'](db2['id'], {}, self.viewer)
        self.assertEqual(q1['rows'][0]['values'], {'status': 'Done', 'owner': 'Alice'})
        self.assertEqual(q2['rows'][0]['values'], {'status': 'Done'})

        # Live title/icon sync from notes into DB query.
        with self.db() as c:
            c.execute("UPDATE notes SET title='Renamed Live', icon='spark' WHERE id=%s", (n1,))
        q1_renamed = self.routes['query_database'](db1['id'], {}, self.viewer)
        self.assertEqual((q1_renamed['rows'][0]['title'], q1_renamed['rows'][0]['icon']), ('Renamed Live', 'spark'))

        # Updating a collab-managed note title from DB row returns 409 collaboration_required.
        with self.db() as c:
            c.execute(
                """INSERT INTO collaboration_documents(note_id,workspace_id,epoch,seed_rev,checkpoint,
                   checkpoint_hash,materialized_rev) VALUES(%s,%s,gen_random_uuid(),1,'','fixture',1)""",
                (n1, DEFAULT),
            )
        db1_meta = self.db_meta(db1['id'])
        with self.assertRaises(HTTPException) as collab_err:
            self.routes['update_row'](
                db1['id'], res1['attached'][0]['id'],
                {'title': 'Blocked Rename', 'expected_rev': 1,
                 'expected_db_rev': int(db1_meta['rev']),
                 'expected_content_rev': int(db1_meta['content_rev']),
                 'expected_note_rev': 1}, self.editor)
        self.assertEqual((collab_err.exception.status_code, collab_err.exception.detail), (409, 'collaboration_required'))

        # Revoking access removes the linked note from row_count, matched_count, group_totals, and rows.
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (n1,))
        q1_hidden = self.routes['query_database'](db1['id'], {'group_by': 'status'}, self.viewer)
        self.assertEqual((q1_hidden['row_count'], q1_hidden['matched_count'], q1_hidden['rows']), (0, 0, []))
        self.assertEqual(q1_hidden['group_totals'], [])
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=false WHERE id=%s', (n1,))

        # Detaching row from db1 and deleting db2 preserve both the note and its global note_properties.
        db1_meta = self.db_meta(db1['id'])
        self.routes['delete_row'](
            db1['id'], res1['attached'][0]['id'],
            {'expected_rev': 1, 'expected_db_rev': int(db1_meta['rev'])}, self.editor)
        db2_meta = self.db_meta(db2['id'])
        self.routes['delete_database'](
            db2['id'], {'expected_rev': int(db2_meta['rev']), 'expected_content_rev': int(db2_meta['content_rev'])}, self.editor)
        with self.db() as c:
            still_note = c.execute('SELECT id, deleted FROM notes WHERE id=%s', (n1,)).fetchone()
            self.assertIsNotNone(still_note)
            self.assertFalse(still_note['deleted'])
            still_props = c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, n1)).fetchone()
            self.assertEqual(still_props['properties'], {'status': 'Done', 'owner': 'Alice', 'team': 'Core'})


    def _reset_migration_40(self, c):
        c.execute('DROP TABLE IF EXISTS note_properties, workspace_property_definitions')
        c.execute('DROP INDEX IF EXISTS database_rows_db_note_uidx')
        c.execute("DELETE FROM schema_migrations WHERE version=40")

    def test_migration_40_validation_failures_are_atomic(self):
        # Incompatible types across schemas.
        db1, db2 = str(uuid.uuid4()), str(uuid.uuid4())
        with self.db() as c:
            self._reset_migration_40(c)
            c.execute(
                """INSERT INTO workspace_databases(id,workspace_id,name,properties)
                   VALUES(%s,%s,'A',%s::jsonb),(%s,%s,'B',%s::jsonb)""",
                (db1, DEFAULT, json.dumps([{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [{'value': 'A', 'color': 'gray'}]}]),
                 db2, DEFAULT, json.dumps([{'id': 'status', 'name': 'Status', 'type': 'text'}])),
            )
        with self.assertRaises(Exception) as err:
            with self.db() as c:
                migrate(c)
        self.assertIn('incompatible_types=1', str(err.exception))
        with self.db() as c:
            self.assertIsNone(c.execute("SELECT 1 FROM schema_migrations WHERE version=40").fetchone())
            self.assertIsNone(c.execute("SELECT to_regclass('workspace_property_definitions') AS t").fetchone()['t'])

    def test_migration_40_option_overflow_malformed_and_invalid_parents(self):
        # Option union overflow fails without truncation.
        db1, db2 = str(uuid.uuid4()), str(uuid.uuid4())
        opts1 = [{'value': f'o{i}', 'color': 'gray'} for i in range(25)]
        opts2 = [{'value': f'p{i}', 'color': 'blue'} for i in range(20)]
        with self.db() as c:
            self._reset_migration_40(c)
            c.execute(
                """INSERT INTO workspace_databases(id,workspace_id,name,properties)
                   VALUES(%s,%s,'A',%s::jsonb),(%s,%s,'B',%s::jsonb)""",
                (db1, DEFAULT, json.dumps([{'id': 'status', 'name': 'Status', 'type': 'select', 'options': opts1}]),
                 db2, DEFAULT, json.dumps([{'id': 'status', 'name': 'Status', 'type': 'select', 'options': opts2}])),
            )
        with self.assertRaises(Exception) as err:
            with self.db() as c:
                migrate(c)
        self.assertIn('option_overflows=1', str(err.exception))
        # Malformed options fail cleanly.
        with self.db() as c:
            c.execute('DELETE FROM workspace_databases WHERE id IN (%s,%s)', (db1, db2))
            db3 = str(uuid.uuid4())
            c.execute(
                """INSERT INTO workspace_databases(id,workspace_id,name,properties)
                   VALUES(%s,%s,'Bad',%s::jsonb)""",
                (db3, DEFAULT, json.dumps([{'id': 's', 'name': 'S', 'type': 'select', 'options': 'bad'}])),
            )
        with self.assertRaises(Exception) as bad_err:
            with self.db() as c:
                migrate(c)
        self.assertIn('malformed_schemas=1', str(bad_err.exception))
        # Invalid parent workspaces are rejected with aggregate diagnostics.
        with self.db() as c:
            c.execute('DELETE FROM workspace_databases WHERE id=%s', (db3,))
            c.execute('ALTER TABLE database_rows DROP CONSTRAINT database_rows_note_workspace_fkey')
            foreign_note = str(uuid.uuid4())
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'Foreign note','body')""",
                (foreign_note, self.foreign_wid),
            )
            local_db = str(uuid.uuid4())
            c.execute("INSERT INTO workspace_databases(id,workspace_id,name) VALUES(%s,%s,'Local')", (local_db, DEFAULT))
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Bad link','{}'::jsonb,0)""",
                (str(uuid.uuid4()), local_db, DEFAULT, foreign_note),
            )
        with self.assertRaises(Exception) as parent_err:
            with self.db() as c:
                migrate(c)
        self.assertIn('invalid_note_parents=1', str(parent_err.exception))
        with self.db() as c:
            self.assertIsNone(c.execute("SELECT 1 FROM schema_migrations WHERE version=40").fetchone())

    def test_migration_40_retry_preserves_catalog_values_and_timestamps(self):
        nid = self.make_note('Retry note', body='body')
        did = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO workspace_databases(id,workspace_id,name,properties)
                   VALUES(%s,%s,'Retry DB',%s::jsonb)""",
                (did, DEFAULT, json.dumps([
                    {'id': 'status', 'name': 'DB Status', 'type': 'select', 'options': [
                        {'value': 'Open', 'color': 'gray'}, {'value': 'Closed', 'color': 'green'}]},
                ])),
            )
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position,created,updated)
                   VALUES(%s,%s,%s,%s,'Retry row',%s::jsonb,0,'2025-01-01','2025-01-01')""",
                (str(uuid.uuid4()), did, DEFAULT, nid, json.dumps({'status': 'Closed', 'a': '1'})),
            )
            # Simulate partial retry state with existing global values and a trashed linked note.
            c.execute("UPDATE notes SET deleted=true WHERE id=%s", (nid,))
            c.execute(
                """INSERT INTO workspace_property_definitions(workspace_id,id,name,type,options,rev,updated)
                   VALUES(%s,'status','Global Status','select',%s::jsonb,3,'2025-01-01')""",
                (DEFAULT, json.dumps([{'value': 'Global', 'color': 'red'}])),
            )
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev,updated)
                   VALUES(%s,%s,%s::jsonb,2,'2025-01-01')""",
                (DEFAULT, nid, json.dumps({'status': 'Kept', 'extra': 'global'})),
            )
            c.execute("DROP TABLE IF EXISTS workspace_property_migration_state")
            c.execute("DELETE FROM schema_migrations WHERE version=40")
        with self.db() as c:
            migrate(c)
            wpd = c.execute("SELECT name, options, rev, updated FROM workspace_property_definitions WHERE workspace_id=%s AND id='status'", (DEFAULT,)).fetchone()
            self.assertEqual(wpd['name'], 'Global Status')
            self.assertEqual(int(wpd['rev']), 3)
            self.assertEqual([o['value'] for o in wpd['options']], ['Global', 'Open', 'Closed'])
            np_row = c.execute('SELECT properties, rev, updated FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()
            self.assertEqual(np_row['properties'], {'status': 'Kept', 'extra': 'global', 'a': '1'})
            self.assertEqual(int(np_row['rev']), 2)
            wpd_updated = wpd['updated']
            np_updated = np_row['updated']
        with self.db() as c:
            migrate(c)
            wpd2 = c.execute("SELECT updated FROM workspace_property_definitions WHERE workspace_id=%s AND id='status'", (DEFAULT,)).fetchone()
            np2 = c.execute('SELECT updated FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()
            self.assertEqual(wpd2['updated'], wpd_updated)
            self.assertEqual(np2['updated'], np_updated)

    def test_catalog_conflicts_options_and_canonical_note_properties(self):
        db1 = self.create_db('Catalog A', [{'id': 'status', 'name': 'State', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]}])
        db2 = self.create_db('Catalog B', [{'id': 'status', 'name': 'Phase', 'type': 'select', 'options': [
            {'value': 'B', 'color': 'blue'}, {'value': 'C', 'color': 'green'}]}])
        self.assertEqual([o['value'] for o in db2['properties'][0]['options']], ['A', 'B', 'C'])
        page1 = self.get_page(db1['id'])
        self.assertEqual([o['value'] for o in page1['database']['properties'][0]['options']], ['A', 'B', 'C'])
        with self.assertRaises(HTTPException) as conflict:
            self.create_db('Bad type reuse', [{'id': 'status', 'name': 'Status', 'type': 'text'}])
        self.assertEqual((conflict.exception.status_code, conflict.exception.detail), (409, 'property_id_in_use'))
        forty = [{'value': f'x{i}', 'color': 'gray'} for i in range(40)]
        self.create_db('Forty', [{'id': 'many', 'name': 'Many', 'type': 'select', 'options': forty}])
        with self.assertRaises(HTTPException) as overflow:
            self.create_db('Overflow', [{'id': 'many', 'name': 'Many', 'type': 'select', 'options': [
                {'value': 'new-option', 'color': 'blue'}]}])
        self.assertEqual((overflow.exception.status_code, overflow.exception.detail), (409, 'option_limit_exceeded'))
        # Global catalog validation, versioning and destructive removal gates.
        with self.assertRaises(ValueError):
            self.routes['update_workspace_property']('Bad-ID', {'name': 'X'}, self.owner)
        color = self.routes['create_workspace_property']({'id': 'flag', 'name': 'Flag', 'type': 'checkbox'}, self.owner)
        self.assertEqual(color['rev'], 1)
        with self.assertRaises(ValueError):
            self.routes['update_workspace_property']('flag', {'options': [{'value': 'X', 'color': 'gray'}], 'expected_rev': 1}, self.owner)
        created = self.routes['create_workspace_property']({'id': 'state', 'name': 'State', 'type': 'select', 'options': [
            {'value': 'One', 'color': 'gray'}]}, self.editor)
        self.assertEqual(created['rev'], 1)
        updated = self.routes['update_workspace_property']('state', {
            'options': [{'value': 'One', 'color': 'gray'}, {'value': 'Two', 'color': 'blue'}],
            'expected_rev': 1}, self.editor)
        self.assertEqual(updated['rev'], 2)
        with self.assertRaises(HTTPException) as stale_prop:
            self.routes['update_workspace_property']('state', {
                'name': 'Stale', 'expected_rev': 1}, self.editor)
        self.assertEqual(stale_prop.exception.status_code, 409)
        # DB schema revisions refresh when a shared option is added.
        with self.db() as c:
            db1_rev_before = int(c.execute('SELECT rev FROM workspace_databases WHERE id=%s', (db1['id'],)).fetchone()['rev'])
        self.routes['update_workspace_property']('status', {
            'options': [{'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'},
                        {'value': 'C', 'color': 'green'}, {'value': 'D', 'color': 'orange'}],
            'expected_rev': 2}, self.editor)
        with self.db() as c:
            self.assertEqual(int(c.execute('SELECT rev FROM workspace_databases WHERE id=%s', (db1['id'],)).fetchone()['rev']), db1_rev_before + 1)
        with self.assertRaises(HTTPException) as editor_remove:
            self.routes['update_workspace_property']('status', {
                'options': [{'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'},
                            {'value': 'C', 'color': 'green'}], 'expected_rev': 3}, self.editor)
        self.assertEqual(editor_remove.exception.status_code, 403)
        removed = self.routes['update_workspace_property']('status', {
            'options': [{'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'},
                        {'value': 'C', 'color': 'green'}], 'expected_rev': 3}, self.owner)
        self.assertEqual(removed['rev'], 4)
        n1 = self.make_note('Note props', body='body')
        db1_rev = int(self.db_meta(db1['id'])['rev'])
        self.routes['attach_notes_to_database'](db1['id'], {'note_ids': [n1], 'expected_db_rev': db1_rev}, self.editor)
        with self.assertRaises(ValueError):
            self.routes['update_note_properties'](n1, {'properties': {'status': 'A'}}, self.editor)
        for bad in (None, True, -1, '0'):
            with self.assertRaises(ValueError):
                self.routes['update_note_properties'](n1, {'properties': {'status': 'A'}, 'expected_rev': bad}, self.editor)
        np_get = self.routes['get_note_properties'](n1, self.viewer)
        defs = {d['id']: d for d in np_get['definitions']}
        self.assertEqual([o['value'] for o in defs['status']['options']], ['A', 'B', 'C'])
        empty = self.routes['update_note_properties'](n1, {'properties': {'status': None}, 'expected_rev': 0}, self.editor)
        self.assertEqual((empty['properties_rev'], empty['changed']), (0, False))
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, n1)).fetchone())
        put1 = self.routes['update_note_properties'](n1, {'properties': {'status': 'C'}, 'expected_rev': 0}, self.editor)
        self.assertEqual((put1['properties_rev'], put1['changed']), (1, True))
        noop = self.routes['update_note_properties'](n1, {'properties': {'status': 'C'}, 'expected_rev': 1}, self.editor)
        self.assertEqual((noop['properties_rev'], noop['changed']), (1, False))
        with self.assertRaises(ValueError):
            self.routes['update_note_properties'](n1, {'properties': {'status': 'Unknown'}, 'expected_rev': 1}, self.editor)
        with self.assertRaises(HTTPException) as used_remove:
            self.routes['update_workspace_property']('status', {
                'options': [{'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}],
                'expected_rev': 4}, self.owner)
        self.assertEqual((used_remove.exception.status_code, used_remove.exception.detail), (409, 'option_remap_required'))
        # False (boolean) and 0 (number) are distinct JSON values.
        self.routes['create_workspace_property']({'id': 'count', 'name': 'Count', 'type': 'number'}, self.owner)
        n2 = self.make_note('Bool vs zero')
        with self.db() as c:
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                   VALUES(%s,%s,%s::jsonb,1)""",
                (DEFAULT, n2, json.dumps({'flag': 0, 'count': 0})),
            )
        changed = self.routes['update_note_properties'](n2, {'properties': {'flag': False}, 'expected_rev': 1}, self.editor)
        self.assertEqual((changed['properties_rev'], changed['changed']), (2, True))
        stored = self.routes['get_note_properties'](n2, self.viewer)['properties']
        self.assertIs(stored['flag'], False)
        self.assertEqual(stored['count'], 0)
        with self.db() as c:
            self.assertEqual(int(c.execute('SELECT rev FROM notes WHERE id=%s', (n2,)).fetchone()['rev']), 1)

    def test_schema_transition_linked_notes_authorization_removal_and_cap(self):
        props_a = [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'One', 'color': 'gray'}, {'value': 'Two', 'color': 'blue'}, {'value': 'Three', 'color': 'green'}]},
            {'id': 'tags', 'name': 'Tags', 'type': 'multi_select', 'options': [
                {'value': 'RAG', 'color': 'blue'}, {'value': 'Wiki', 'color': 'purple'}]},
            {'id': 'count', 'name': 'Count', 'type': 'number'},
        ]
        props_b = [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'One', 'color': 'gray'}, {'value': 'Two', 'color': 'blue'}]},
            {'id': 'count', 'name': 'Count', 'type': 'number'},
        ]
        db_a = self.create_db('Linked A', props_a)
        db_b = self.create_db('Linked B', props_b)
        n1 = self.make_note('Linked N1'); n2 = self.make_note('Linked N2', restricted=True); n3 = self.make_note('Linked N3')
        def seed(did, nid, pos):
            rid = str(uuid.uuid4())
            with self.db() as c:
                c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,'seed','{}'::jsonb,%s)""",
                    (rid, did, DEFAULT, nid, pos))
                c.execute(
                    """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                       VALUES(%s,%s,%s::jsonb,1)
                       ON CONFLICT (workspace_id,note_id) DO NOTHING""",
                    (DEFAULT, nid, json.dumps({'status': 'Two', 'tags': ['RAG'], 'count': 7})))
        seed(db_a['id'], n1, 0); seed(db_b['id'], n1, 0)
        seed(db_a['id'], n2, 1)
        seed(db_b['id'], n3, 1)
        # Hidden linked note blocks a DB-scoped remap from an editor without note write access.
        meta_a = self.db_meta(db_a['id'])
        remap_props = [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'One', 'color': 'gray'}, {'value': 'Done', 'color': 'green'}]},
            {'id': 'tags', 'name': 'Tags', 'type': 'multi_select', 'options': [
                {'value': 'Wiki', 'color': 'purple'}]},
            {'id': 'count', 'name': 'Count', 'type': 'number'},
        ]
        remaps = {'status': {'Two': 'Done', 'Three': None}, 'tags': {'RAG': 'Wiki'}}
        with self.assertRaises(HTTPException) as denied:
            self.routes['update_database'](db_a['id'], {
                'properties': remap_props, 'option_remaps': remaps,
                'expected_rev': int(meta_a['rev']),
                'expected_content_rev': int(meta_a['content_rev']),
            }, self.editor)
        self.assertEqual((denied.exception.status_code, denied.exception.detail), (409, 'option_remap_required'))
        with self.db() as c:
            self.assertEqual(c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, n1)).fetchone()['properties']['status'], 'Two')
            self.assertEqual(int(c.execute('SELECT rev FROM workspace_databases WHERE id=%s', (db_a['id'],)).fetchone()['rev']), int(meta_a['rev']))
        # Owner can remap authorized linked notes in collection A only; peer B content changes once.
        peer_before = self.db_meta(db_b['id'])
        updated = self.routes['update_database'](db_a['id'], {
            'properties': remap_props, 'option_remaps': remaps,
            'expected_rev': int(meta_a['rev']),
            'expected_content_rev': int(meta_a['content_rev']),
        }, self.owner)
        self.assertEqual((updated['rev'], updated['content_rev']), (int(meta_a['rev']) + 1, int(meta_a['content_rev']) + 1))
        with self.db() as c:
            np1 = c.execute('SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, n1)).fetchone()
            np2 = c.execute('SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, n2)).fetchone()
            np3 = c.execute('SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, n3)).fetchone()
            self.assertEqual((np1['properties']['status'], np1['properties']['tags'], np1['properties']['count']), ('Done', ['Wiki'], 7))
            self.assertEqual((np2['properties']['status'], np2['properties']['tags']), ('Done', ['Wiki']))
            self.assertEqual(int(np1['rev']), 2)
            self.assertEqual((np3['properties']['status'], np3['properties']['tags']), ('Two', ['RAG']))
            self.assertEqual(int(np3['rev']), 1)
            self.assertEqual(int(c.execute('SELECT rev FROM database_rows WHERE database_id=%s AND note_id=%s', (db_a['id'], n1)).fetchone()['rev']), 2)
            self.assertEqual(int(c.execute('SELECT rev FROM database_rows WHERE database_id=%s AND note_id=%s', (db_b['id'], n1)).fetchone()['rev']), 1)
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db_b['id'],)).fetchone()['content_rev']), int(peer_before['content_rev']) + 1)
        # Removing a column from A never deletes global properties/definitions; unlinked row keys are rewritten.
        with self.db() as c:
            c.execute("INSERT INTO workspace_databases(id,workspace_id,name) VALUES(%s,%s,'x') ON CONFLICT DO NOTHING", (db_a['id'], DEFAULT))
        unlinked = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Unlinked',%s::jsonb,50)""",
                (unlinked, db_a['id'], DEFAULT, json.dumps({'count': 3, 'status': 'One'})))
        meta_a = self.db_meta(db_a['id'])
        without_count = [p for p in remap_props if p['id'] != 'count']
        cleaned = self.routes['update_database'](db_a['id'], {
            'properties': without_count, 'expected_rev': int(meta_a['rev']),
            'expected_content_rev': int(meta_a['content_rev']),
        }, self.owner)
        self.assertEqual(cleaned['content_rev'], int(meta_a['content_rev']) + 1)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, n1)).fetchone()['properties']['count'], 7)
            self.assertIsNotNone(c.execute("SELECT 1 FROM workspace_property_definitions WHERE workspace_id=%s AND id='count'", (DEFAULT,)).fetchone())
            row = c.execute('SELECT values, rev FROM database_rows WHERE id=%s', (unlinked,)).fetchone()
            self.assertNotIn('count', row['values'])
            self.assertEqual(row['values']['status'], 'One')
            self.assertEqual(int(row['rev']), 2)
        # Combined 500 cap counts linked note_properties plus unlinked row rewrites.
        cap_props = [{'id': 's', 'name': 'S', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]}]
        cap = self.create_db('Cap linked', cap_props)
        cap_note = self.make_note('Cap linked note')
        with self.db() as c:
            c.execute("INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position) VALUES(%s,%s,%s,%s,'Cap','{}'::jsonb,0)",
                      (str(uuid.uuid4()), cap['id'], DEFAULT, cap_note))
            c.execute("INSERT INTO note_properties(workspace_id,note_id,properties,rev) VALUES(%s,%s,%s::jsonb,1)",
                      (DEFAULT, cap_note, json.dumps({'s': 'A'})))
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   SELECT gen_random_uuid(),%s,%s,'U' || i,'{"s":"A"}'::jsonb,i FROM generate_series(1,500) i""",
                (cap['id'], DEFAULT))
        cap_meta = self.db_meta(cap['id'])
        new_cap_props = [{'id': 's', 'name': 'S', 'type': 'select', 'options': [{'value': 'B', 'color': 'blue'}]}]
        with self.assertRaises(HTTPException) as cap_err:
            self.routes['update_database'](cap['id'], {
                'properties': new_cap_props, 'option_remaps': {'s': {'A': 'B'}},
                'expected_rev': int(cap_meta['rev']), 'expected_content_rev': int(cap_meta['content_rev']),
            }, self.owner)
        self.assertEqual(cap_err.exception.status_code, 409)
        with self.db() as c:
            self.assertEqual(c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, cap_note)).fetchone()['properties'], {'s': 'A'})
            self.assertEqual(c.execute("SELECT count(*) AS n FROM database_rows WHERE database_id=%s AND values->>'s'='A'", (cap['id'],)).fetchone()['n'], 500)
            self.assertEqual(int(c.execute('SELECT rev FROM workspace_databases WHERE id=%s', (cap['id'],)).fetchone()['rev']), int(cap_meta['rev']))
            c.execute("DELETE FROM database_rows WHERE database_id=%s AND note_id IS NULL AND values->>'s'='A' AND id=(SELECT id FROM database_rows WHERE database_id=%s AND note_id IS NULL ORDER BY id LIMIT 1)", (cap['id'], cap['id']))
        ok = self.routes['update_database'](cap['id'], {
            'properties': new_cap_props, 'option_remaps': {'s': {'A': 'B'}},
            'expected_rev': int(cap_meta['rev']), 'expected_content_rev': int(cap_meta['content_rev']),
        }, self.owner)
        self.assertEqual((ok['rev'], ok['content_rev']), (int(cap_meta['rev']) + 1, int(cap_meta['content_rev']) + 1))
        with self.db() as c:
            self.assertEqual(c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, cap_note)).fetchone()['properties'], {'s': 'B'})
            self.assertEqual(c.execute("SELECT count(*) AS n FROM database_rows WHERE database_id=%s AND note_id IS NULL AND values->>'s'='B'", (cap['id'],)).fetchone()['n'], 499)

    def test_visibility_moves_direct_share_denial_and_multi_select_empty_groups(self):
        db = self.create_db('Visibility', [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]}])
        did = db['id']
        hidden = self.make_note('Hidden row', restricted=True)
        live1 = self.make_note('Live one')
        live2 = self.make_note('Live two')
        with self.db() as c:
            rows = {}
            for name, nid, pos, status in (('hidden', hidden, 0, 'A'), ('live1', live1, 1, 'A'), ('live2', live2, 2, 'B'), ('unlinked', None, 3, 'B')):
                rid = str(uuid.uuid4())
                rows[name] = rid
                c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,%s,%s::jsonb,%s)""",
                    (rid, did, DEFAULT, nid, name.title(), json.dumps({} if nid else {'status': status}), pos))
                if nid:
                    c.execute(
                        """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                           VALUES(%s,%s,%s::jsonb,1) ON CONFLICT (workspace_id,note_id) DO NOTHING""",
                        (DEFAULT, nid, json.dumps({'status': status})))
        query = self.routes['query_database'](did, {'limit': 2}, self.editor)
        self.assertEqual(query['row_count'], 3)
        self.assertEqual([r['position'] for r in query['rows']], [0, 1])
        page2 = self.routes['query_database'](did, {'limit': 2, 'page': 2}, self.editor)
        self.assertEqual([r['position'] for r in page2['rows']], [2])
        self.assertNotIn(rows['hidden'], [r['id'] for r in query['rows'] + page2['rows']])
        self.assertEqual(query['rows'][0]['position'], 0)
        self.assertEqual(self.get_page(did, self.editor)['rows'][0]['position'], 0)
        grouped = self.routes['query_database'](did, {'group_by': 'status'}, self.editor)
        self.assertEqual(grouped['group_totals'], [{'key': 'A', 'count': 1}, {'key': 'B', 'count': 2}])
        self.assertEqual(self.routes['query_database'](did, {'q': 'Hidden'}, self.editor)['matched_count'], 0)
        # Hidden IDs are indistinguishable from missing IDs on mutations and move anchors.
        meta = self.db_meta(did)
        for call in (
            lambda: self.routes['update_row'](did, rows['hidden'], {'title': 'x', 'expected_rev': 1, 'expected_db_rev': int(meta['rev'])}, self.editor),
            lambda: self.routes['delete_row'](did, rows['hidden'], {'expected_rev': 1, 'expected_db_rev': int(meta['rev'])}, self.editor),
            lambda: self.routes['duplicate_row'](did, rows['hidden'], {'expected_rev': 1, 'expected_db_rev': int(meta['rev'])}, self.editor),
            lambda: self.routes['open_or_create_row_page'](did, rows['hidden'], {'expected_rev': 1, 'expected_db_rev': int(meta['rev'])}, self.editor),
        ):
            with self.assertRaises(HTTPException) as err:
                call()
            self.assertEqual(err.exception.status_code, 404)
        with self.assertRaises(HTTPException) as hidden_anchor:
            self.routes['update_row'](did, rows['live2'], {
                'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
                'expected_content_rev': int(meta['content_rev']), 'before_row_id': rows['hidden'],
            }, self.editor)
        self.assertEqual(hidden_anchor.exception.status_code, 404)
        with self.assertRaises(HTTPException) as missing_anchor:
            self.routes['update_row'](did, rows['live2'], {
                'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
                'expected_content_rev': int(meta['content_rev']), 'before_row_id': str(uuid.uuid4()),
            }, self.editor)
        self.assertEqual(missing_anchor.exception.status_code, 404)
        moved = self.routes['update_row'](did, rows['live2'], {
            'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
            'expected_content_rev': int(meta['content_rev']), 'before_row_id': rows['live1'],
        }, self.editor)
        self.assertEqual(moved['position'], 0)
        ordered = self.routes['query_database'](did, {}, self.editor)['rows']
        self.assertEqual([r['id'] for r in ordered], [rows['live2'], rows['live1'], rows['unlinked']])
        self.assertEqual([r['position'] for r in ordered], [0, 1, 2])
        with self.db() as c:
            self.assertEqual(int(c.execute('SELECT position FROM database_rows WHERE id=%s', (rows['hidden'],)).fetchone()['position']), 0)
        # Direct viewer share lets an editor read but NOT edit a restricted linked note.
        with self.db() as c:
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (hidden, self.editor_uid, OWNER))
        shared = self.routes['query_database'](did, {'limit': 5}, self.editor)
        self.assertEqual(shared['row_count'], 4)
        self.assertIn('Hidden row', [r['title'] for r in shared['rows']])
        meta = self.db_meta(did)
        for call in (
            lambda: self.routes['update_row'](did, rows['hidden'], {'values': {'status': 'A'}, 'expected_rev': 1, 'expected_db_rev': int(meta['rev'])}, self.editor),
            lambda: self.routes['update_row'](did, rows['hidden'], {'icon': 'star', 'expected_rev': 1, 'expected_db_rev': int(meta['rev'])}, self.editor),
            lambda: self.routes['update_note_properties'](hidden, {'properties': {'status': 'A'}, 'expected_rev': 0}, self.editor),
        ):
            with self.assertRaises(HTTPException) as denied:
                call()
            self.assertEqual(denied.exception.status_code, 404)
        with self.db() as c:
            self.assertEqual(int(c.execute('SELECT rev FROM notes WHERE id=%s', (hidden,)).fetchone()['rev']), 1)
            self.assertIsNone(c.execute('SELECT 1 FROM note_properties WHERE workspace_id=%s AND note_id=%s AND rev > 1', (DEFAULT, hidden)).fetchone())
        # Empty visible result returns an empty array for group_totals.
        hidden_only_db = self.create_db('Hidden only', [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': []}])
        hidden2 = self.make_note('Hidden only note', restricted=True)
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Hidden','{}'::jsonb,0)""",
                (str(uuid.uuid4()), hidden_only_db['id'], DEFAULT, hidden2))
        empty = self.routes['query_database'](hidden_only_db['id'], {'group_by': 'status'}, self.editor)
        self.assertEqual((empty['row_count'], empty['matched_count'], empty['group_totals'], empty['rows']), (0, 0, [], []))

    def test_canonical_rename_icon_cover_trigger_and_expected_revisions(self):
        db1 = self.create_db('Rename A', [{'id': 'status', 'name': 'Status', 'type': 'text'}])
        db2 = self.create_db('Rename B', [{'id': 'status', 'name': 'Status', 'type': 'text'}])
        status_prop = self.routes['create_workspace_property']({'id': 'extra', 'name': 'Extra', 'type': 'text'}, self.owner)
        nid = store.save('Old Name', '\ufeff# Caf\u00e9\r\nline\r\n', scope=self.scope)
        other = store.save('Other note', 'other body', scope=self.scope)
        with self.db() as c:
            c.execute("UPDATE organization_settings SET enabled=true WHERE id=1")
            rid = str(uuid.uuid4())
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Old Name','{}'::jsonb,0)""",
                (rid, db1['id'], DEFAULT, nid))
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Old Name','{}'::jsonb,0)""",
                (str(uuid.uuid4()), db2['id'], DEFAULT, nid))
        meta = self.db_meta(db1['id']); peer = self.db_meta(db2['id'])
        # Revision validations and canonical title checks happen before upload.
        with self.assertRaises(ValueError):
            self.routes['update_row'](db1['id'], rid, {
                'title': 'New Name', 'expected_rev': 1, 'expected_db_rev': int(meta['rev'])}, self.editor)
        for bad_title in ('', '   ', '.hidden', 'bad/title', 'x' * 181):
            with self.assertRaises(ValueError):
                self.routes['update_row'](db1['id'], rid, {
                    'title': bad_title, 'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
                    'expected_content_rev': int(meta['content_rev'])}, self.editor)
        with self.assertRaises(HTTPException) as stale_note:
            self.routes['update_row'](db1['id'], rid, {
                'title': 'New Name', 'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
                'expected_content_rev': int(meta['content_rev']), 'expected_note_rev': 9}, self.editor)
        self.assertEqual(stale_note.exception.status_code, 409)
        with self.assertRaises(HTTPException) as stale_props:
            self.routes['update_row'](db1['id'], rid, {
                'title': 'New Name', 'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
                'expected_content_rev': int(meta['content_rev']), 'expected_properties_rev': 9}, self.editor)
        self.assertEqual(stale_props.exception.status_code, 409)
        original_objects = set(self.objects)
        renamed = self.routes['update_row'](db1['id'], rid, {
            'title': 'New Name', 'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
            'expected_content_rev': int(meta['content_rev']),
            'expected_note_rev': 1, 'expected_properties_rev': 0}, self.editor)
        self.assertEqual((renamed['title'], renamed['note_rev']), ('New Name', 2))
        with self.db() as c:
            note = c.execute('SELECT title, body, rev, icon, cover, deleted FROM notes WHERE id=%s', (nid,)).fetchone()
            self.assertEqual(note['title'], 'New Name')
            self.assertEqual(note['body'], '\ufeff# Caf\u00e9\r\nline\r\n')
            self.assertEqual(int(note['rev']), 2)
            self.assertEqual(note['icon'], '')
            self.assertEqual(note['cover'], '')
            self.assertFalse(note['deleted'])
            versions = c.execute('SELECT rev, object_key FROM versions WHERE note_id=%s ORDER BY rev', (nid,)).fetchall()
            self.assertEqual([int(v['rev']) for v in versions], [1, 2])
            self.assertEqual(self.objects[versions[1]['object_key']], '\ufeff# Caf\u00e9\r\nline\r\n'.encode())
            meta_actor = c.execute('SELECT actor_id FROM version_metadata WHERE note_id=%s AND rev=2', (nid,)).fetchone()
            self.assertEqual(str(meta_actor['actor_id']), self.editor_uid)
            self.assertEqual(int(c.execute('SELECT wanted FROM jobs WHERE note_id=%s', (nid,)).fetchone()['wanted']), 2)
            self.assertEqual(int(c.execute('SELECT wanted FROM jobs WHERE note_id=%s', (other,)).fetchone()['wanted']), 1)
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db1['id'],)).fetchone()['content_rev']), int(meta['content_rev']) + 1)
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db2['id'],)).fetchone()['content_rev']), int(peer['content_rev']) + 1)
        # Collaboration-managed notes reject renames but allow icon/cover-only edits without rev change.
        collab = store.save('Collab Note', 'collab body', scope=self.scope)
        with self.db() as c:
            crid = str(uuid.uuid4())
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Collab Note','{}'::jsonb,1)""",
                (crid, db1['id'], DEFAULT, collab))
            c.execute(
                """INSERT INTO collaboration_documents(note_id,workspace_id,epoch,seed_rev,checkpoint,
                   checkpoint_hash,materialized_rev) VALUES(%s,%s,gen_random_uuid(),1,'','fixture',1)""",
                (collab, DEFAULT))
        cmeta = self.db_meta(db1['id'])
        with self.assertRaises(HTTPException) as collab_err:
            self.routes['update_row'](db1['id'], crid, {
                'title': 'Blocked', 'expected_rev': 1, 'expected_db_rev': int(cmeta['rev']),
                'expected_content_rev': int(cmeta['content_rev']),
                'expected_note_rev': 1}, self.editor)
        self.assertEqual((collab_err.exception.status_code, collab_err.exception.detail), (409, 'collaboration_required'))
        before_collab_objects = set(self.objects)
        c_meta = self.db_meta(db1['id'])
        c_updated = self.routes['update_row'](db1['id'], crid, {
            'icon': 'e:spark', 'cover': 'gradient-ocean',
            'expected_rev': 1, 'expected_db_rev': int(c_meta['rev']),
            'expected_note_rev': 1, 'expected_icon': '', 'expected_cover': ''}, self.editor)
        self.assertEqual((c_updated['icon'], c_updated['cover']), ('spark', 'gradient-ocean'))
        with self.db() as c:
            crow = c.execute('SELECT title, body, rev, icon, cover, deleted FROM notes WHERE id=%s', (collab,)).fetchone()
            self.assertEqual((crow['title'], crow['body'], int(crow['rev'])), ('Collab Note', 'collab body', 1))
            self.assertEqual((crow['icon'], crow['cover'], crow['deleted']), ('spark', 'gradient-ocean', False))
        self.assertEqual(set(self.objects), before_collab_objects)
        # Direct note updates invalidate linked DBs once; no-op updates do not bump.
        with self.db() as c:
            b1 = int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db1['id'],)).fetchone()['content_rev'])
            b2 = int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db2['id'],)).fetchone()['content_rev'])
            c.execute("UPDATE notes SET icon='manual' WHERE id=%s", (nid,))
        with self.db() as c:
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db1['id'],)).fetchone()['content_rev']), b1 + 1)
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db2['id'],)).fetchone()['content_rev']), b2 + 1)
            self.assertEqual(int(c.execute('SELECT rev FROM notes WHERE id=%s', (nid,)).fetchone()['rev']), 2)
            c.execute("UPDATE notes SET icon=icon WHERE id=%s", (nid,))
        with self.db() as c:
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db1['id'],)).fetchone()['content_rev']), b1 + 1)
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db2['id'],)).fetchone()['content_rev']), b2 + 1)

    def test_attach_candidates_paging_acl_and_attach_validation(self):
        db = self.create_db('Candidates', [{'id': 'p', 'name': 'P', 'type': 'text'}])
        did = db['id']
        ids = {}
        for title in ('Alpha', 'Beta', 'Gamma', 'Delta'):
            ids[title] = self.make_note(title)
        secret = self.make_note('Secret', restricted=True)
        gone = self.make_note('Gone', deleted=True)
        foreign = self.make_note('Foreign', workspace_id=self.foreign_wid)
        with self.db() as c:
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (foreign, self.editor_uid, OWNER))
        db_rev = int(self.db_meta(did)['rev'])
        attached = self.routes['attach_notes_to_database'](did, {'note_ids': [ids['Gamma'], ids['Beta'], ids['Gamma']], 'expected_db_rev': db_rev}, self.editor)
        self.assertEqual([row['id'] for row in attached['attached']], [self.row_id_for(did, ids['Gamma']), self.row_id_for(did, ids['Beta'])])
        first = self.routes['attach_candidates'](did, row=self.editor, q='a', cursor=None, limit=2)
        self.assertEqual([i['title'] for i in first['items']], ['Alpha', 'Beta'])
        self.assertTrue(first['items'][0]['already_linked'] is False)
        self.assertTrue(first['items'][1]['already_linked'] is True)
        self.assertEqual(set(first['items'][0]), {'id', 'title', 'icon', 'already_linked'})
        self.assertTrue(first['has_more'])
        second = self.routes['attach_candidates'](did, row=self.editor, q='a', cursor=first['next_cursor'], limit=2)
        self.assertEqual([i['title'] for i in second['items']], ['Delta', 'Gamma'])
        self.assertTrue(second['items'][1]['already_linked'])
        self.assertFalse(second['has_more'])
        self.assertIsNone(second['next_cursor'])
        self.assertEqual([i['title'] for i in self.routes['attach_candidates'](did, row=self.editor, q='Bet', cursor=None, limit=50)['items']], ['Beta'])
        self.assertEqual(self.routes['attach_candidates'](did, row=self.editor, q='Secret', cursor=None, limit=50)['items'], [])
        seen = [i['id'] for i in first['items'] + second['items']]
        self.assertNotIn(secret, seen); self.assertNotIn(gone, seen); self.assertNotIn(foreign, seen)
        with self.assertRaises(ValueError):
            self.routes['attach_candidates'](did, row=self.editor, q=None, cursor=None, limit=101)
        with self.assertRaises(ValueError):
            self.routes['attach_candidates'](did, row=self.editor, q=None, cursor='bad', limit=2)
        # attach-notes validates string IDs before UUID normalization and is atomic on hidden notes.
        with self.assertRaises(ValueError):
            self.routes['attach_notes_to_database'](did, {'note_ids': [123], 'expected_db_rev': db_rev}, self.editor)
        with self.assertRaises(HTTPException) as hidden_attach:
            self.routes['attach_notes_to_database'](did, {'note_ids': [ids['Alpha'], secret], 'expected_db_rev': db_rev}, self.editor)
        self.assertEqual(hidden_attach.exception.status_code, 404)
        self.assertIsNone(self.row_id_for(did, ids['Alpha'], missing_ok=True))
        again = self.routes['attach_notes_to_database'](did, {'note_ids': [ids['Delta'], ids['Beta']], 'expected_db_rev': db_rev}, self.editor)
        self.assertEqual([r['note_id'] for r in again['attached']], [ids['Delta']])
        self.assertEqual(again['already_attached'], [ids['Beta']])

    def test_round3_attach_candidates_ids_selection_acl_and_already_linked(self):
        db = self.create_db('Candidate IDs', [{'id': 'p', 'name': 'P', 'type': 'text'}])
        did = db['id']
        # More than 100 substring-collision titles would truncate the old q lookup.
        many_ids = [self.make_note(f'A{i} Budget') for i in range(1, 101)]
        exact = self.make_note('Budget')
        selected = self.routes['attach_candidates'](
            did, row=self.editor, ids=exact, cursor=None, limit=50)
        self.assertEqual([item['id'] for item in selected['items']], [exact])
        self.assertEqual(selected['next_cursor'], None)
        self.assertFalse(selected['has_more'])
        self.assertEqual(set(selected['items'][0]), {'id', 'title', 'icon', 'already_linked'})
        hundred = self.routes['attach_candidates'](
            did, row=self.editor, ids=','.join(many_ids), cursor=None, limit=50)
        self.assertEqual({item['id'] for item in hundred['items']}, set(many_ids))
        self.assertEqual(len(hundred['items']), 100)
        self.assertEqual((hundred['next_cursor'], hundred['has_more']), (None, False))
        with self.assertRaises(ValueError):
            self.routes['attach_candidates'](
                did, row=self.editor, ids=','.join(many_ids + [exact]), cursor=None, limit=50)
        # Renamed notes return their refreshed title and canonicalized duplicate IDs once.
        renamed = self.make_note('Candidate 001')
        with self.db() as c:
            c.execute("UPDATE notes SET title='Renamed', icon='spark' WHERE id=%s", (renamed,))
        raw_dup = f'{uuid.UUID(renamed).hex.upper()},{renamed.upper()}'
        refreshed = self.routes['attach_candidates'](
            did, row=self.editor, ids=raw_dup, cursor=None, limit=50)
        self.assertEqual(refreshed['items'], [{
            'id': renamed, 'title': 'Renamed', 'icon': 'spark', 'already_linked': False,
        }])
        # Attach status reflects membership in this database only.
        attached = self.make_note('Attached candidate')
        unlinked = self.make_note('Unlinked candidate')
        db_rev = int(self.db_meta(did)['rev'])
        self.routes['attach_notes_to_database'](
            did, {'note_ids': [attached], 'expected_db_rev': db_rev}, self.editor)
        statuses = self.routes['attach_candidates'](
            did, row=self.editor, ids=','.join([attached, unlinked]), cursor=None, limit=50)
        by_id = {item['id']: item for item in statuses['items']}
        self.assertTrue(by_id[attached]['already_linked'])
        self.assertFalse(by_id[unlinked]['already_linked'])
        # Revoked shares, deleted notes and foreign-workspace shares are omitted without leak.
        shared = self.make_note('Shared candidate', restricted=True)
        gone = self.make_note('Deleted candidate', deleted=True)
        foreign = self.make_note('Foreign candidate', workspace_id=self.foreign_wid)
        with self.db() as c:
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (shared, self.editor_uid, OWNER))
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (foreign, self.editor_uid, OWNER))
        before_revoke = self.routes['attach_candidates'](
            did, row=self.editor, ids=','.join([renamed, shared, gone, foreign]), cursor=None, limit=50)
        self.assertEqual({item['id'] for item in before_revoke['items']}, {renamed, shared})
        with self.db() as c:
            c.execute('DELETE FROM note_shares WHERE note_id=%s AND user_id=%s', (shared, self.editor_uid))
        after_revoke = self.routes['attach_candidates'](
            did, row=self.editor, ids=','.join([renamed, shared, gone, foreign]), cursor=None, limit=50)
        self.assertEqual([item['id'] for item in after_revoke['items']], [renamed])
        # Invalid ids, empty ids and ids combined with cursor are rejected.
        for bad in ('', 'not-a-uuid', ',', f'{renamed},not-a-uuid'):
            with self.subTest(bad_ids=bad):
                with self.assertRaises(ValueError):
                    self.routes['attach_candidates'](
                        did, row=self.editor, ids=bad, cursor=None, limit=50)
        with self.assertRaises(ValueError):
            self.routes['attach_candidates'](
                did, row=self.editor, ids=renamed, cursor='bad', limit=50)
        with self.assertRaises(ValueError):
            self.routes['attach_candidates'](
                did, row=self.editor, ids=renamed, cursor=None, limit=101)

    def row_id_for(self, did, nid, missing_ok=False):
        with self.db() as c:
            row = c.execute('SELECT id FROM database_rows WHERE database_id=%s AND note_id=%s', (did, nid)).fetchone()
        if row:
            return str(row['id'])
        if missing_ok:
            return None
        self.fail('row not found')

    def test_duplicate_modes_acl_visibility_stale_upload_and_open_page_promotion(self):
        db = self.create_db('Dup', [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'One', 'color': 'gray'}, {'value': 'Two', 'color': 'blue'}]},
            {'id': 'note', 'name': 'Note', 'type': 'text'},
        ])
        did = db['id']
        self.routes['create_workspace_property']({'id': 'extra', 'name': 'Extra', 'type': 'text'}, self.owner)
        src = self.make_note('Source Page', body='source body')
        with self.db() as c:
            c.execute("UPDATE notes SET icon='i:star', cover='gradient-ocean' WHERE id=%s", (src,))
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                   VALUES(%s,%s,%s::jsonb,3)""",
                (DEFAULT, src, json.dumps({'status': 'Two', 'note': 'copy', 'extra': 'global'})))
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'row legacy',%s::jsonb,0)""",
                (str(uuid.uuid4()), did, DEFAULT, src, json.dumps({'status': 'One', 'legacy': 'kept'})))
        unlinked_dup = self.routes['duplicate_row'](did, self.row_id_for(did, src), {
            'expected_rev': 1, 'expected_db_rev': int(self.db_meta(did)['rev']), 'create_page': False}, self.editor)
        self.assertIsNone(unlinked_dup['note_id'])
        self.assertEqual((unlinked_dup['title'], unlinked_dup['icon'], unlinked_dup['cover']), ('Source Page', 'i:star', 'gradient-ocean'))
        self.assertEqual(unlinked_dup['values'], {'status': 'Two', 'note': 'copy'})
        with self.db() as c:
            stored = c.execute('SELECT values FROM database_rows WHERE id=%s', (unlinked_dup['id'],)).fetchone()
            self.assertEqual(stored['values'], {'status': 'Two', 'note': 'copy'})
        page_dup = self.routes['duplicate_row'](did, self.row_id_for(did, src), {
            'expected_rev': 1, 'expected_db_rev': int(self.db_meta(did)['rev']), 'create_page': True}, self.editor)
        self.assertIsNotNone(page_dup['note_id'])
        self.assertEqual((page_dup['title'], page_dup['icon'], page_dup['cover'], page_dup['values']),
                         ('Source Page', 'i:star', 'gradient-ocean', {'status': 'Two', 'note': 'copy'}))
        page_row = next(r for r in self.get_page(did, self.editor)['rows'] if r['id'] == page_dup['id'])
        self.assertEqual((page_row['title'], page_row['icon'], page_row['cover'], page_row['values']),
                         (page_dup['title'], page_dup['icon'], page_dup['cover'], page_dup['values']))
        with self.db() as c:
            np_new = c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, page_dup['note_id'])).fetchone()
            self.assertEqual(np_new['properties'], {'status': 'Two', 'note': 'copy'})
            note_new = c.execute('SELECT title, icon, cover, body FROM notes WHERE id=%s', (page_dup['note_id'],)).fetchone()
            self.assertEqual((note_new['title'], note_new['icon'], note_new['cover']), ('Source Page', 'i:star', 'gradient-ocean'))
            self.assertIn('- **Status**: Two', note_new['body'])
        # Restricted sources cannot be copied even when directly readable; hidden sources are 404.
        with self.db() as c:
            c.execute("UPDATE notes SET restricted=true WHERE id=%s", (src,))
        with self.assertRaises(HTTPException) as restricted_err:
            self.routes['duplicate_row'](did, self.row_id_for(did, src), {
                'expected_rev': 1, 'expected_db_rev': int(self.db_meta(did)['rev']), 'create_page': True}, self.owner)
        self.assertEqual(restricted_err.exception.status_code, 409)
        with self.db() as c:
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (src, self.editor_uid, OWNER))
        with self.assertRaises(HTTPException) as shared_copy:
            self.routes['duplicate_row'](did, self.row_id_for(did, src), {
                'expected_rev': 1, 'expected_db_rev': int(self.db_meta(did)['rev']), 'create_page': False}, self.editor)
        self.assertEqual(shared_copy.exception.status_code, 409)
        with self.db() as c:
            c.execute("UPDATE notes SET restricted=false WHERE id=%s", (src,))
        # Stale source change during upload rolls back and cleans the uploaded object.
        in_upload = threading.Event()
        release = threading.Event()
        uploaded_keys = []
        deleted_keys = []
        objects = self.objects
        class MutatingS3:
            def put_object(inner, **kw):
                uploaded_keys.append(kw['Key'])
                objects[kw['Key']] = kw['Body']
                with self.db() as c2:
                    c2.execute("UPDATE notes SET title='Changed Source' WHERE id=%s", (src,))
                in_upload.set()
                release.set()
            def delete_object(inner, **kw):
                deleted_keys.append(kw['Key'])
                objects.pop(kw['Key'], None)
        with patch.object(store, 's3', return_value=MutatingS3()):
            with self.assertRaises(HTTPException) as stale_dup:
                self.routes['duplicate_row'](did, self.row_id_for(did, src), {
                    'expected_rev': 1, 'expected_db_rev': int(self.db_meta(did)['rev']), 'create_page': True}, self.editor)
        self.assertEqual(stale_dup.exception.status_code, 409)
        self.assertEqual(deleted_keys, uploaded_keys)
        self.assertNotIn(uploaded_keys[0], objects)
        # Open-page promotes only schema-visible values into note_properties and preserves undeclared legacy data.
        open_row = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Open Me',%s::jsonb,99)""",
                (open_row, did, DEFAULT, json.dumps({'status': 'One', 'legacy': 'keep'})))
            before_notes = c.execute('SELECT count(*) AS n FROM notes').fetchone()['n']
        opened = self.routes['open_or_create_row_page'](did, open_row, {
            'expected_rev': 1, 'expected_db_rev': int(self.db_meta(did)['rev'])}, self.editor)
        with self.db() as c:
            np_open = c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, opened['note_id'])).fetchone()
            self.assertEqual(np_open['properties'], {'status': 'One'})
            raw = c.execute('SELECT values, note_id FROM database_rows WHERE id=%s', (open_row,)).fetchone()
            self.assertEqual(raw['values'], {'status': 'One', 'legacy': 'keep'})
            self.assertEqual(str(raw['note_id']), opened['note_id'])
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes').fetchone()['n'], before_notes + 1)

    def test_soft_delete_restore_hard_purge_and_global_definition_retention(self):
        props = [{'id': 'solo', 'name': 'Solo', 'type': 'select', 'options': [{'value': 'A', 'color': 'gray'}]}]
        db = self.create_db('Soft delete', props)
        did = db['id']
        nid = self.make_note('Soft note')
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Soft note','{}'::jsonb,0)""",
                (str(uuid.uuid4()), did, DEFAULT, nid))
            c.execute("INSERT INTO note_properties(workspace_id,note_id,properties,rev) VALUES(%s,%s,%s::jsonb,1)",
                      (DEFAULT, nid, json.dumps({'solo': 'A'})))
            c.execute("UPDATE notes SET deleted=true WHERE id=%s", (nid,))
        hidden = self.routes['query_database'](did, {}, self.editor)
        self.assertEqual((hidden['row_count'], hidden['rows']), (0, []))
        with self.db() as c:
            self.assertIsNotNone(c.execute('SELECT 1 FROM database_rows WHERE database_id=%s AND note_id=%s', (did, nid)).fetchone())
            self.assertEqual(c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()['properties'], {'solo': 'A'})
            c.execute("UPDATE notes SET deleted=false WHERE id=%s", (nid,))
        restored = self.routes['query_database'](did, {}, self.editor)
        self.assertEqual(restored['rows'][0]['values'], {'solo': 'A'})
        # Hard purge deletes dependent links instead of exposing stale unlinked rows.
        with self.db() as c:
            c.execute('DELETE FROM notes WHERE id=%s', (nid,))
            self.assertIsNone(c.execute('SELECT 1 FROM database_rows WHERE database_id=%s AND note_id=%s', (did, nid)).fetchone())
            self.assertEqual(c.execute('SELECT count(*) AS n FROM database_rows WHERE database_id=%s', (did,)).fetchone()['n'], 0)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM note_properties WHERE note_id=%s', (nid,)).fetchone()['n'], 0)
        # Deleting the database keeps the global definition and note properties for another note.
        n2 = self.make_note('Other soft note')
        with self.db() as c:
            c.execute("INSERT INTO note_properties(workspace_id,note_id,properties,rev) VALUES(%s,%s,%s::jsonb,1)",
                      (DEFAULT, n2, json.dumps({'solo': 'A'})))
        meta = self.db_meta(did)
        self.routes['delete_database'](did, {'expected_rev': int(meta['rev']), 'expected_content_rev': int(meta['content_rev'])}, self.owner)
        with self.db() as c:
            self.assertIsNotNone(c.execute("SELECT 1 FROM workspace_property_definitions WHERE workspace_id=%s AND id='solo'", (DEFAULT,)).fetchone())
            self.assertEqual(c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, n2)).fetchone()['properties'], {'solo': 'A'})
            self.assertIsNotNone(c.execute('SELECT 1 FROM notes WHERE id=%s AND NOT deleted', (n2,)).fetchone())


if __name__ == '__main__':
    import unittest
    unittest.main()


class GlobalNotePropertiesRound2Tests(DatabaseSQLFixture):
    def _meta(self, did):
        return self.db_meta(did)

    def test_round2_schema_option_retention_and_no_hidden_oracle(self):
        props = [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]}]
        db = self.create_db('Retention', props)
        did = db['id']
        restricted = self.make_note('Restricted unrelated', restricted=True)
        with self.db() as c:
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                   VALUES(%s,%s,%s::jsonb,1)""",
                (DEFAULT, restricted, json.dumps({'status': 'B'})),
            )
        only_a = [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}]}]
        meta = self._meta(did)
        first = self.routes['update_database'](did, {
            'properties': only_a,
            'option_remaps': {'status': {'B': 'A'}},
            'expected_rev': int(meta['rev']),
        }, self.editor)
        self.assertEqual([o['value'] for o in first['properties'][0]['options']], ['A', 'B'])
        with self.db() as c:
            self.assertEqual(
                c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, restricted)).fetchone()['properties'],
                {'status': 'B'},
            )
            self.assertEqual(
                [o['value'] for o in c.execute(
                    "SELECT options FROM workspace_property_definitions WHERE workspace_id=%s AND id='status'", (DEFAULT,)
                ).fetchone()['options']],
                ['A', 'B'],
            )
        # Removing the hidden user produces the identical outcome (no hidden-use oracle).
        with self.db() as c:
            c.execute('DELETE FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, restricted))
        meta = self._meta(did)
        second = self.routes['update_database'](did, {
            'properties': only_a,
            'option_remaps': {'status': {'B': 'A'}},
            'expected_rev': int(meta['rev']),
        }, self.editor)
        self.assertEqual(second['properties'], first['properties'])
        # An unlinked row using B without any remap must be rejected, never silently left under A-only options.
        unlinked = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Unlinked legacy',%s::jsonb,10)""",
                (unlinked, did, DEFAULT, json.dumps({'status': 'B'})),
            )
        meta = self._meta(did)
        with self.assertRaises(HTTPException) as err:
            self.routes['update_database'](did, {
                'properties': only_a,
                'expected_rev': int(meta['rev']),
            }, self.editor)
        self.assertEqual((err.exception.status_code, err.exception.detail), (409, 'option_remap_required'))
        with self.db() as c:
            self.assertEqual(c.execute('SELECT values FROM database_rows WHERE id=%s', (unlinked,)).fetchone()['values'], {'status': 'B'})
        # A supplied remap rewrites the unlinked row while the catalog retains the global option.
        meta = self._meta(did)
        remapped = self.routes['update_database'](did, {
            'properties': only_a,
            'option_remaps': {'status': {'B': 'A'}},
            'expected_rev': int(meta['rev']),
            'expected_content_rev': int(meta['content_rev']),
        }, self.editor)
        self.assertEqual([o['value'] for o in remapped['properties'][0]['options']], ['A', 'B'])
        with self.db() as c:
            self.assertEqual(c.execute('SELECT values FROM database_rows WHERE id=%s', (unlinked,)).fetchone()['values'], {'status': 'A'})
        # An unlinked row using B in another database also cannot remove the global option.
        other = self.create_db('Other holder', props)
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Other unlinked',%s::jsonb,0)""",
                (str(uuid.uuid4()), other['id'], DEFAULT, json.dumps({'status': 'B'})),
            )
        meta = self._meta(did)
        current_catalog = self.routes['list_workspace_properties'](row=self.owner)
        res = self.routes['update_database'](did, {
            'properties': only_a,
            'expected_rev': int(meta['rev']),
        }, self.editor)
        self.assertEqual([o['value'] for o in res['properties'][0]['options']], ['A', 'B'])
        with self.db() as c:
            self.assertEqual(
                [o['value'] for o in c.execute(
                    "SELECT options FROM workspace_property_definitions WHERE workspace_id=%s AND id='status'", (DEFAULT,)
                ).fetchone()['options']],
                ['A', 'B'],
            )
        self.assertTrue(any(p['id'] == 'status' for p in current_catalog))

    def test_round2_viewer_preflight_and_immutable_catalog_types(self):
        props = [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]}]
        plain = self.create_db('Viewer plain', props)
        hidden_db = self.create_db('Viewer hidden', props)
        hidden = self.make_note('Viewer hidden note', restricted=True)
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Hidden','{}'::jsonb,0)""",
                (str(uuid.uuid4()), hidden_db['id'], DEFAULT, hidden),
            )
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                   VALUES(%s,%s,%s::jsonb,1)""",
                (DEFAULT, hidden, json.dumps({'status': 'B'})),
            )
        text_props = [{'id': 'status', 'name': 'Status', 'type': 'text'}]
        for db in (plain, hidden_db):
            with self.subTest(did=db['id']):
                meta = self._meta(db['id'])
                with self.assertRaises(HTTPException) as err:
                    self.routes['update_database'](db['id'], {
                        'properties': text_props, 'expected_rev': int(meta['rev']),
                    }, self.viewer)
                self.assertEqual((err.exception.status_code, err.exception.detail), (403, 'Workspace write access required'))
                with self.assertRaises(HTTPException) as opt_err:
                    self.routes['update_database'](db['id'], {
                        'properties': [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': []}],
                        'expected_rev': int(meta['rev']),
                    }, self.viewer)
                self.assertEqual(opt_err.exception.status_code, 403)
        # Immutable catalog type is enforced before any value-dependent probes.
        meta = self._meta(hidden_db['id'])
        with self.assertRaises(HTTPException) as type_err:
            self.routes['update_database'](hidden_db['id'], {
                'properties': text_props, 'expected_rev': int(meta['rev']),
                'expected_content_rev': int(meta['content_rev']),
            }, self.editor)
        self.assertEqual((type_err.exception.status_code, type_err.exception.detail), (409, 'property_id_in_use'))
        with self.db() as c:
            self.assertEqual(
                [o['value'] for o in c.execute(
                    "SELECT options FROM workspace_property_definitions WHERE workspace_id=%s AND id='status'", (DEFAULT,)
                ).fetchone()['options']],
                ['A', 'B'],
            )

    def test_round2_catalog_revision_expected_properties_canonical(self):
        db1 = self.create_db('Catalog rev A', [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}]}])
        db2 = self.create_db('Catalog rev B', [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'B', 'color': 'blue'}]}])
        catalog = {p['id']: p for p in self.routes['list_workspace_properties'](row=self.viewer)}
        self.assertEqual(catalog['status']['rev'], 2)
        self.assertEqual([o['value'] for o in catalog['status']['options']], ['A', 'B'])
        # Definition CAS is mandatory.
        for bad in ({}, {'expected_rev': True}, {'expected_rev': 0}, {'expected_rev': -1},
                    {'expected_rev': '1'}, {'expected_rev': None}):
            body = {'name': 'Status'}
            body.update(bad)
            with self.assertRaises(ValueError):
                self.routes['update_workspace_property']('status', body, self.editor)
        with self.assertRaises(HTTPException) as stale:
            self.routes['update_workspace_property']('status', {'name': 'Stale', 'expected_rev': 1}, self.editor)
        self.assertEqual(stale.exception.status_code, 409)
        updated = self.routes['update_workspace_property']('status', {
            'options': [{'value': 'B', 'color': 'blue'}, {'value': 'A', 'color': 'gray'}],
            'expected_rev': 2}, self.editor)
        self.assertEqual(updated['rev'], 3)
        noop = self.routes['update_workspace_property']('status', {
            'name': 'Status',
            'options': [{'value': 'B', 'color': 'blue'}, {'value': 'A', 'color': 'gray'}],
            'expected_rev': 3}, self.editor)
        self.assertEqual(noop['rev'], 3)
        # Sending back freshly returned canonical database.properties must not false-409.
        page = self.get_page(db1['id'])
        fresh_props = json.loads(json.dumps(page['database']['properties']))
        self.assertEqual([o['value'] for o in fresh_props[0]['options']], ['B', 'A'])
        meta = self._meta(db1['id'])
        with self.db() as c:
            self.assertEqual(int(c.execute('SELECT rev FROM workspace_databases WHERE id=%s', (db1['id'],)).fetchone()['rev']), int(meta['rev']))
        new_props = fresh_props + [{'id': 'notes', 'name': 'Notes', 'type': 'text'}]
        saved = self.routes['update_database'](db1['id'], {
            'properties': new_props,
            'expected_properties': fresh_props,
            'expected_rev': int(meta['rev']),
        }, self.editor)
        self.assertEqual([p['id'] for p in saved['properties']], ['status', 'notes'])
        self.assertEqual([o['value'] for o in saved['properties'][0]['options']], ['B', 'A'])
        meta2 = self._meta(db1['id'])
        with self.assertRaises(HTTPException) as stale_props:
            self.routes['update_database'](db1['id'], {
                'properties': new_props,
                'expected_properties': fresh_props,
                'expected_rev': int(meta2['rev']),
            }, self.editor)
        self.assertEqual((stale_props.exception.status_code, stale_props.exception.detail),
                         (409, 'Properties changed. Reload before editing.'))
        # Revision increments on every effective catalog change, including merges from a second DB.
        self.routes['update_workspace_property']('status', {
            'options': [{'value': 'B', 'color': 'blue'}, {'value': 'A', 'color': 'gray'},
                        {'value': 'C', 'color': 'green'}],
            'expected_rev': 3}, self.editor)
        catalog = {p['id']: p for p in self.routes['list_workspace_properties'](row=self.viewer)}
        self.assertEqual(catalog['status']['rev'], 4)
        self.create_db('Catalog rev C', [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'D', 'color': 'orange'}]}])
        catalog = {p['id']: p for p in self.routes['list_workspace_properties'](row=self.viewer)}
        self.assertEqual(catalog['status']['rev'], 5)
        self.assertEqual([o['value'] for o in catalog['status']['options']], ['B', 'A', 'C', 'D'])

    def test_round2_linked_row_cas_combined_rename_metadata(self):
        props = [{'id': 'note', 'name': 'Note', 'type': 'text'}]
        db1 = self.create_db('Linked CAS A', props)
        db2 = self.create_db('Linked CAS B', props)
        nid = store.save('Old linked', 'body text', scope=self.scope)
        rid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Old linked','{}'::jsonb,0)""",
                (rid, db1['id'], DEFAULT, nid),
            )
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Old linked','{}'::jsonb,0)""",
                (str(uuid.uuid4()), db2['id'], DEFAULT, nid),
            )
        def row_state():
            return next(r for r in self.get_page(db1['id'], self.editor)['rows'] if r['id'] == rid)
        r = row_state()
        meta = self._meta(db1['id'])
        # Linked values require expected_properties_rev.
        for bad in ({}, {'expected_properties_rev': True}, {'expected_properties_rev': -1},
                    {'expected_properties_rev': '0'}):
            body = {'values': {'note': 'Stale'}, 'expected_rev': 1, 'expected_db_rev': int(meta['rev'])}
            body.update(bad)
            with self.assertRaises(ValueError):
                self.routes['update_row'](db1['id'], rid, body, self.editor)
        with self.assertRaises(HTTPException) as stale_prop:
            self.routes['update_row'](db1['id'], rid, {
                'values': {'note': 'Stale'}, 'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
                'expected_properties_rev': 9}, self.editor)
        self.assertEqual(stale_prop.exception.status_code, 409)
        # Linked title rename requires expected_note_rev.
        for bad in ({}, {'expected_note_rev': True}, {'expected_note_rev': 0}, {'expected_note_rev': '1'}):
            body = {'title': 'New title', 'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
                    'expected_content_rev': int(meta['content_rev'])}
            body.update(bad)
            with self.assertRaises(ValueError):
                self.routes['update_row'](db1['id'], rid, body, self.editor)
        # Linked metadata requires expected_icon/cover or note+content revision preconditions.
        for bad in ({}, {'expected_note_rev': 1}):
            body = {'icon': 'spark', 'expected_rev': 1, 'expected_db_rev': int(meta['rev'])}
            body.update(bad)
            with self.assertRaises(ValueError):
                self.routes['update_row'](db1['id'], rid, body, self.editor)
        with self.assertRaises(HTTPException) as stale_icon:
            self.routes['update_row'](db1['id'], rid, {
                'icon': 'spark', 'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
                'expected_icon': 'stale', 'expected_cover': ''}, self.editor)
        self.assertEqual(stale_icon.exception.status_code, 409)
        # A direct note metadata change invalidates both metadata-precondition forms.
        with self.db() as c:
            c.execute("UPDATE notes SET icon='manual' WHERE id=%s", (nid,))
        meta = self._meta(db1['id'])
        with self.assertRaises(HTTPException) as stale_meta_values:
            self.routes['update_row'](db1['id'], rid, {
                'icon': 'spark', 'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
                'expected_icon': '', 'expected_cover': ''}, self.editor)
        self.assertEqual(stale_meta_values.exception.status_code, 409)
        with self.assertRaises(HTTPException) as stale_meta_revs:
            self.routes['update_row'](db1['id'], rid, {
                'icon': 'spark', 'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
                'expected_note_rev': 1, 'expected_content_rev': int(meta['content_rev']) - 1}, self.editor)
        self.assertEqual(stale_meta_revs.exception.status_code, 409)
        # Combined title rename + icon + cover applies all fields with one peer invalidation.
        peer_before = self._meta(db2['id'])
        meta = self._meta(db1['id'])
        updated = self.routes['update_row'](db1['id'], rid, {
            'title': 'Combined Rename', 'icon': 'e:spark', 'cover': 'gradient-ocean',
            'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
            'expected_content_rev': int(meta['content_rev']),
            'expected_note_rev': 1, 'expected_properties_rev': 0,
            'expected_icon': 'manual', 'expected_cover': ''}, self.editor)
        self.assertEqual((updated['title'], updated['icon'], updated['cover']), ('Combined Rename', 'spark', 'gradient-ocean'))
        with self.db() as c:
            note = c.execute('SELECT title, body, rev, icon, cover FROM notes WHERE id=%s', (nid,)).fetchone()
            self.assertEqual((note['title'], note['body'], int(note['rev']), note['icon'], note['cover']),
                             ('Combined Rename', 'body text', 2, 'spark', 'gradient-ocean'))
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db2['id'],)).fetchone()['content_rev']),
                             int(peer_before['content_rev']) + 1)
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (db1['id'],)).fetchone()['content_rev']),
                             int(meta['content_rev']) + 1)
        # Values update uses expected_properties_rev and advances the linked property revision.
        r = row_state()
        meta = self._meta(db1['id'])
        val_updated = self.routes['update_row'](db1['id'], rid, {
            'values': {'note': 'updated cell'},
            'expected_rev': r['rev'], 'expected_db_rev': int(meta['rev']),
            'expected_properties_rev': r['properties_rev']}, self.editor)
        self.assertEqual(val_updated['values'], {'note': 'updated cell'})
        self.assertEqual(val_updated['properties_rev'], r['properties_rev'] + 1)
        # Metadata using the revision precondition pair also works.
        r = row_state(); meta = self._meta(db1['id'])
        meta_updated = self.routes['update_row'](db1['id'], rid, {
            'icon': 'star',
            'expected_rev': r['rev'], 'expected_db_rev': int(meta['rev']),
            'expected_note_rev': r['note_rev'], 'expected_content_rev': int(meta['content_rev'])}, self.editor)
        self.assertEqual(meta_updated['icon'], 'star')

    def test_round2_unknown_orphans_not_registered_as_new_fields(self):
        db = self.create_db('Orphans', [])
        nid = self.make_note('Orphan linked note')
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Orphan row','{}'::jsonb,0)""",
                (str(uuid.uuid4()), db['id'], DEFAULT, nid),
            )
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                   VALUES(%s,%s,%s::jsonb,1)""",
                (DEFAULT, nid, json.dumps({'orphan': 'old'})),
            )
        meta = self._meta(db['id'])
        with self.assertRaises(HTTPException) as err:
            self.routes['update_database'](db['id'], {
                'properties': [{'id': 'orphan', 'name': 'Orphan', 'type': 'text'}],
                'expected_rev': int(meta['rev']),
            }, self.editor)
        self.assertEqual((err.exception.status_code, err.exception.detail), (409, 'property_id_in_use'))
        with self.db() as c:
            self.assertIsNone(c.execute(
                "SELECT 1 FROM workspace_property_definitions WHERE workspace_id=%s AND id='orphan'", (DEFAULT,)
            ).fetchone())
            self.assertEqual(c.execute('SELECT properties FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()['properties'], {'orphan': 'old'})
        with self.assertRaises(HTTPException) as create_err:
            self.routes['create_workspace_property']({'id': 'orphan', 'name': 'Orphan', 'type': 'text'}, self.owner)
        self.assertEqual((create_err.exception.status_code, create_err.exception.detail), (409, 'property_id_in_use'))
        # Unlinked orphan keys reject fresh registration too.
        unlinked_db = self.create_db('Orphan unlinked', [])
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Unlinked orphan',%s::jsonb,0)""",
                (str(uuid.uuid4()), unlinked_db['id'], DEFAULT, json.dumps({'orphan2': 'old'})),
            )
        meta2 = self._meta(unlinked_db['id'])
        with self.assertRaises(HTTPException) as err2:
            self.routes['update_database'](unlinked_db['id'], {
                'properties': [{'id': 'orphan2', 'name': 'Orphan2', 'type': 'text'}],
                'expected_rev': int(meta2['rev']),
            }, self.editor)
        self.assertEqual((err2.exception.status_code, err2.exception.detail), (409, 'property_id_in_use'))
        # Re-adding an existing global catalog definition to a DB remains allowed.
        known = self.routes['create_workspace_property']({'id': 'known', 'name': 'Known', 'type': 'text'}, self.owner)
        self.assertEqual(known['rev'], 1)
        meta = self._meta(db['id'])
        added = self.routes['update_database'](db['id'], {
            'properties': [{'id': 'known', 'name': 'Known', 'type': 'text'}],
            'expected_rev': int(meta['rev']),
        }, self.editor)
        self.assertIn('known', [p['id'] for p in added['properties']])
        meta2 = self._meta(unlinked_db['id'])
        added2 = self.routes['update_database'](unlinked_db['id'], {
            'properties': [{'id': 'known', 'name': 'Known', 'type': 'text'}],
            'expected_rev': int(meta2['rev']),
        }, self.editor)
        self.assertIn('known', [p['id'] for p in added2['properties']])

    def _reset_40(self, c):
        c.execute('DROP TABLE IF EXISTS note_properties, workspace_property_definitions')
        c.execute('DROP INDEX IF EXISTS database_rows_db_note_uidx')
        c.execute('DROP TABLE IF EXISTS workspace_property_migration_state')
        c.execute('DELETE FROM schema_migrations WHERE version=40')

    def test_round2_migration_40_partial_constraint_validation(self):
        cases = [
            ('note_single_column_set_null',
             'ALTER TABLE database_rows ADD CONSTRAINT database_rows_note_workspace_fkey '
             'FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE SET NULL'),
            ('note_not_valid',
             'ALTER TABLE database_rows ADD CONSTRAINT database_rows_note_workspace_fkey '
             'FOREIGN KEY(workspace_id, note_id) REFERENCES notes(workspace_id, id) ON DELETE CASCADE NOT VALID'),
            ('database_wrong_action',
             'ALTER TABLE database_rows ADD CONSTRAINT database_rows_database_workspace_fkey '
             'FOREIGN KEY(workspace_id, database_id) REFERENCES workspace_databases(workspace_id, id) ON DELETE SET NULL'),
        ]
        for label, ddl in cases:
            with self.subTest(case=label):
                with self.db() as c:
                    self._reset_40(c)
                    c.execute('ALTER TABLE database_rows DROP CONSTRAINT IF EXISTS database_rows_note_workspace_fkey')
                    c.execute('ALTER TABLE database_rows DROP CONSTRAINT IF EXISTS database_rows_database_workspace_fkey')
                    c.execute(ddl)
                with self.assertRaises(Exception) as err:
                    with self.db() as c:
                        migrate(c)
                self.assertIn('rejected invalid constraint', str(err.exception))
                with self.db() as c:
                    self.assertIsNone(c.execute('SELECT 1 FROM schema_migrations WHERE version=40').fetchone())

    def test_round2_migration_40_json_scalar_type_validation(self):
        for label, prop in (
            ('numeric_id', {'id': 1, 'name': 'X', 'type': 'text'}),
            ('numeric_type', {'id': 'x', 'name': 'X', 'type': 1}),
            ('numeric_option_color', {'id': 'x', 'name': 'X', 'type': 'select', 'options': [
                {'value': 'A', 'color': 1}]}),
            ('numeric_option_value', {'id': 'x', 'name': 'X', 'type': 'select', 'options': [
                {'value': 1, 'color': 'gray'}]}),
        ):
            with self.subTest(case=label):
                did = str(uuid.uuid4())
                with self.db() as c:
                    self._reset_40(c)
                    c.execute(
                        """INSERT INTO workspace_databases(id,workspace_id,name,properties)
                           VALUES(%s,%s,'Bad scalar',%s::jsonb)""",
                        (did, DEFAULT, json.dumps([prop])),
                    )
                with self.assertRaises(Exception) as err:
                    with self.db() as c:
                        migrate(c)
                self.assertIn('malformed_schemas=1', str(err.exception))
                with self.db() as c:
                    self.assertIsNone(c.execute('SELECT 1 FROM schema_migrations WHERE version=40').fetchone())
                    self.assertIsNone(c.execute("SELECT to_regclass('workspace_property_definitions') AS t").fetchone()['t'])
                    c.execute('DELETE FROM workspace_databases WHERE id=%s', (did,))

    def test_round2_forced_replay_does_not_resurrect_cleared_values(self):
        nid = self.make_note('Replay target')
        did = str(uuid.uuid4())
        with self.db() as c:
            self._reset_40(c)
            c.execute(
                """INSERT INTO workspace_databases(id,workspace_id,name,properties)
                   VALUES(%s,%s,'Replay DB',%s::jsonb)""",
                (did, DEFAULT, json.dumps([{'id': 'x', 'name': 'X', 'type': 'text'}])),
            )
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Replay row',%s::jsonb,0)""",
                (str(uuid.uuid4()), did, DEFAULT, nid, json.dumps({'x': 'old'})),
            )
        with self.db() as c:
            migrate(c)
            migrate(c)  # normal stamped second migrate stays clean
            np_row = c.execute('SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()
            self.assertEqual((np_row['properties'], int(np_row['rev'])), ({'x': 'old'}, 1))
        cleared = self.routes['update_note_properties'](nid, {'properties': {'x': None}, 'expected_rev': 1}, self.editor)
        self.assertEqual((cleared['properties'], cleared['properties_rev']), ({}, 2))
        with self.db() as c:
            c.execute('DELETE FROM schema_migrations WHERE version=40')
        with self.assertRaises(Exception) as err:
            with self.db() as c:
                migrate(c)
        self.assertIn('replay rejected', str(err.exception))
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM schema_migrations WHERE version=40').fetchone())
            np_row = c.execute('SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()
            self.assertEqual((np_row['properties'], int(np_row['rev'])), ({}, 2))

    def test_round2_option_order_color_contract(self):
        db = self.create_db('Order color', [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]}])
        did = db['id']
        meta_before = self._meta(did)
        reordered = self.routes['update_workspace_property']('status', {
            'options': [{'value': 'B', 'color': 'green'}, {'value': 'A', 'color': 'gray'}],
            'expected_rev': 1,
        }, self.editor)
        self.assertEqual(reordered['rev'], 2)
        self.assertEqual(reordered['options'], [
            {'value': 'B', 'color': 'green'}, {'value': 'A', 'color': 'gray'}])
        meta_after = self._meta(did)
        self.assertEqual(int(meta_after['rev']), int(meta_before['rev']) + 1)
        page = self.get_page(did)
        self.assertEqual(page['database']['properties'][0]['options'], [
            {'value': 'B', 'color': 'green'}, {'value': 'A', 'color': 'gray'}])
        # DB schema updates never silently reorder/recolor global options.
        meta = self._meta(did)
        with self.assertRaises(HTTPException) as color_err:
            self.routes['update_database'](did, {
                'properties': [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                    {'value': 'B', 'color': 'blue'}, {'value': 'A', 'color': 'gray'}]}],
                'expected_rev': int(meta['rev']),
            }, self.editor)
        self.assertEqual((color_err.exception.status_code, color_err.exception.detail), (409, 'option_catalog_mismatch'))
        with self.assertRaises(HTTPException) as order_err:
            self.routes['update_database'](did, {
                'properties': [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                    {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'green'}]}],
                'expected_rev': int(meta['rev']),
            }, self.editor)
        self.assertEqual((order_err.exception.status_code, order_err.exception.detail), (409, 'option_catalog_mismatch'))
        # Adding a new option through the DB schema is still supported and bumps catalog revision.
        fresh = self.get_page(did)['database']['properties']
        new_props = [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': fresh[0]['options'] + [
            {'value': 'C', 'color': 'orange'}]}]
        saved = self.routes['update_database'](did, {
            'properties': new_props,
            'expected_properties': fresh,
            'expected_rev': int(meta['rev']),
        }, self.editor)
        self.assertEqual([o['value'] for o in saved['properties'][0]['options']], ['B', 'A', 'C'])
        self.assertEqual([o['color'] for o in saved['properties'][0]['options']], ['green', 'gray', 'orange'])
        catalog = {p['id']: p for p in self.routes['list_workspace_properties'](row=self.viewer)}
        self.assertEqual(catalog['status']['rev'], 3)

    def test_round2_legacy_unfamiliar_values_preserved_or_removed(self):
        props = [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]},
            {'id': 'tags', 'name': 'Tags', 'type': 'multi_select', 'options': [
                {'value': 'Wiki', 'color': 'purple'}, {'value': 'RAG', 'color': 'blue'}]},
        ]
        db = self.create_db('Legacy values', props)
        did = db['id']
        n1 = self.make_note('Legacy linked 1')
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Legacy linked 1','{}'::jsonb,0)""",
                (str(uuid.uuid4()), did, DEFAULT, n1),
            )
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                   VALUES(%s,%s,%s::jsonb,1)""",
                (DEFAULT, n1, json.dumps({'status': 'Old', 'tags': ['OldTag', 'Wiki']})),
            )
        # Unchanged legacy values and explicit removals are allowed on note-property edits.
        same = self.routes['update_note_properties'](n1, {
            'properties': {'status': 'Old', 'tags': ['OldTag', 'Wiki']}, 'expected_rev': 1}, self.editor)
        self.assertEqual((same['changed'], same['properties']), (False, {'status': 'Old', 'tags': ['OldTag', 'Wiki']}))
        removed_tag = self.routes['update_note_properties'](n1, {
            'properties': {'tags': ['Wiki']}, 'expected_rev': 1}, self.editor)
        self.assertEqual((removed_tag['properties'], removed_tag['properties_rev']), ({'status': 'Old', 'tags': ['Wiki']}, 2))
        removed_value = self.routes['update_note_properties'](n1, {
            'properties': {'status': None}, 'expected_rev': 2}, self.editor)
        self.assertEqual((removed_value['properties'], removed_value['properties_rev']), ({'tags': ['Wiki']}, 3))
        # Newly introduced invalid options are still rejected.
        n2 = self.make_note('Legacy linked 2')
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Legacy linked 2','{}'::jsonb,1)""",
                (str(uuid.uuid4()), did, DEFAULT, n2),
            )
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                   VALUES(%s,%s,%s::jsonb,1)""",
                (DEFAULT, n2, json.dumps({'status': 'Old', 'tags': ['OldTag', 'Wiki']})),
            )
        for bad in ({'status': 'NewBad'}, {'tags': ['OldTag', 'NewBad']}, {'tags': ['NewBad']}):
            with self.assertRaises(ValueError):
                self.routes['update_note_properties'](n2, {'properties': bad, 'expected_rev': 1}, self.editor)
        # Legacy rows also allow unchanged legacy values and removals through row patches.
        unlinked = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Legacy unlinked',%s::jsonb,2)""",
                (unlinked, did, DEFAULT, json.dumps({'status': 'Old', 'tags': ['OldTag', 'Wiki'], 'legacy': 'keep'})),
            )
        meta = self._meta(did)
        updated = self.routes['update_row'](did, unlinked, {
            'values': {'status': 'Old', 'tags': ['Wiki']},
            'expected_rev': 1, 'expected_db_rev': int(meta['rev']),
        }, self.editor)
        self.assertEqual(updated['values'], {'status': 'Old', 'tags': ['Wiki']})
        with self.db() as c:
            stored = c.execute('SELECT values FROM database_rows WHERE id=%s', (unlinked,)).fetchone()['values']
            self.assertEqual(stored, {'status': 'Old', 'tags': ['Wiki'], 'legacy': 'keep'})
        meta = self._meta(did)
        with self.assertRaises(ValueError):
            self.routes['update_row'](did, unlinked, {
                'values': {'status': 'NewBad'}, 'expected_rev': 2, 'expected_db_rev': int(meta['rev']),
            }, self.editor)
        meta = self._meta(did)
        cleared = self.routes['update_row'](did, unlinked, {
            'values': {'status': None}, 'expected_rev': 2, 'expected_db_rev': int(meta['rev']),
        }, self.editor)
        self.assertEqual(cleared['values'], {'tags': ['Wiki']})
        with self.db() as c:
            stored = c.execute('SELECT values FROM database_rows WHERE id=%s', (unlinked,)).fetchone()['values']
            self.assertEqual(stored, {'tags': ['Wiki'], 'legacy': 'keep'})

    def test_round3_hidden_linked_option_remap_has_no_oracle(self):
        props = [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]}]
        only_a = [{'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}]}]
        outcomes = {}
        for hidden_value in ('A', 'B'):
            with self.subTest(hidden=hidden_value):
                db = self.create_db('Hidden remap ' + hidden_value, props)
                did = db['id']
                hidden = self.make_note('Restricted linked ' + hidden_value, restricted=True)
                with self.db() as c:
                    c.execute(
                        """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                           VALUES(%s,%s,%s,%s,'Hidden linked','{}'::jsonb,0)""",
                        (str(uuid.uuid4()), did, DEFAULT, hidden),
                    )
                    c.execute(
                        """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                           VALUES(%s,%s,%s::jsonb,1)""",
                        (DEFAULT, hidden, json.dumps({'status': hidden_value})),
                    )
                meta = self._meta(did)
                with self.assertRaises(HTTPException) as err:
                    self.routes['update_database'](did, {
                        'properties': only_a,
                        'option_remaps': {'status': {'B': 'A'}},
                        'expected_rev': int(meta['rev']),
                        'expected_content_rev': int(meta['content_rev']),
                    }, self.editor)
                self.assertEqual((err.exception.status_code, err.exception.detail),
                                 (409, 'option_remap_required'))
                outcomes[hidden_value] = (err.exception.status_code, err.exception.detail)
                with self.db() as c:
                    np_row = c.execute(
                        'SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s',
                        (DEFAULT, hidden),
                    ).fetchone()
                    self.assertEqual((np_row['properties'], int(np_row['rev'])), ({'status': hidden_value}, 1))
                    db_row = c.execute(
                        'SELECT rev, content_rev FROM workspace_databases WHERE id=%s', (did,)
                    ).fetchone()
                    self.assertEqual((int(db_row['rev']), int(db_row['content_rev'])),
                                     (int(meta['rev']), int(meta['content_rev'])))
                    options = c.execute(
                        "SELECT options FROM workspace_property_definitions WHERE workspace_id=%s AND id='status'",
                        (DEFAULT,),
                    ).fetchone()['options']
                    self.assertEqual([o['value'] for o in options], ['A', 'B'])
        self.assertEqual(outcomes['A'], outcomes['B'])

    def test_round3_unlinked_orphan_checked_across_workspace_on_first_registration(self):
        db1 = self.create_db('Orphan holder DB', [])
        db2 = self.create_db('Empty registrar DB', [])
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Unlinked orphan',%s::jsonb,0)""",
                (str(uuid.uuid4()), db1['id'], DEFAULT, json.dumps({'old': 'orphan'})),
            )
        meta2 = self._meta(db2['id'])
        with self.assertRaises(HTTPException) as first:
            self.routes['update_database'](db2['id'], {
                'properties': [{'id': 'old', 'name': 'Old', 'type': 'text'}],
                'expected_rev': int(meta2['rev']),
            }, self.editor)
        self.assertEqual((first.exception.status_code, first.exception.detail),
                         (409, 'property_id_in_use'))
        with self.db() as c:
            self.assertIsNone(c.execute(
                "SELECT 1 FROM workspace_property_definitions WHERE workspace_id=%s AND id='old'", (DEFAULT,)
            ).fetchone())
            self.assertEqual(
                int(c.execute('SELECT rev FROM workspace_databases WHERE id=%s', (db2['id'],)).fetchone()['rev']),
                int(meta2['rev']),
            )
        meta1 = self._meta(db1['id'])
        with self.assertRaises(HTTPException) as second:
            self.routes['update_database'](db1['id'], {
                'properties': [{'id': 'old', 'name': 'Old', 'type': 'text'}],
                'expected_rev': int(meta1['rev']),
            }, self.editor)
        self.assertEqual((second.exception.status_code, second.exception.detail),
                         (409, 'property_id_in_use'))
        # A known global definition may still be re-added to any database.
        self.routes['create_workspace_property']({'id': 'known', 'name': 'Known', 'type': 'text'}, self.owner)
        meta2 = self._meta(db2['id'])
        added = self.routes['update_database'](db2['id'], {
            'properties': [{'id': 'known', 'name': 'Known', 'type': 'text'}],
            'expected_rev': int(meta2['rev']),
        }, self.editor)
        self.assertEqual([p['id'] for p in added['properties']], ['known'])

    def test_round3_linked_presence_preconditions_and_no_revision_churn(self):
        props = [{'id': 'note', 'name': 'Note', 'type': 'text'}]
        db = self.create_db('No revision churn', props)
        did = db['id']
        nid = store.save('Old linked', 'body text', scope=self.scope)
        rid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,'Old linked','{}'::jsonb,0)""",
                (rid, did, DEFAULT, nid),
            )
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                   VALUES(%s,%s,%s::jsonb,1)""",
                (DEFAULT, nid, json.dumps({'note': 'alpha'})),
            )
        def row_state():
            return next(r for r in self.get_page(did, self.editor)['rows'] if r['id'] == rid)
        r = row_state()
        self.assertEqual((r['rev'], r['note_rev'], r['properties_rev']), (1, 1, 1))
        meta = self._meta(did)
        base = {'expected_rev': r['rev'], 'expected_db_rev': int(meta['rev'])}
        # Mandatory preconditions are gated on field presence, even for unchanged values.
        with self.assertRaises(ValueError):
            self.routes['update_row'](did, rid, {'title': 'Old linked', **base}, self.editor)
        with self.assertRaises(ValueError):
            self.routes['update_row'](did, rid, {'icon': '', **base}, self.editor)
        with self.assertRaises(ValueError):
            self.routes['update_row'](did, rid, {'cover': '', **base}, self.editor)
        with self.assertRaises(ValueError):
            self.routes['update_row'](did, rid, {'values': {'note': 'alpha'}, **base}, self.editor)
        # Stale tokens are still rejected for unchanged fields.
        with self.assertRaises(HTTPException) as stale_title:
            self.routes['update_row'](did, rid, {
                'title': 'Old linked', **base,
                'expected_content_rev': int(meta['content_rev']), 'expected_note_rev': 9,
            }, self.editor)
        self.assertEqual(stale_title.exception.status_code, 409)
        with self.assertRaises(HTTPException) as stale_icon:
            self.routes['update_row'](did, rid, {
                'icon': '', **base, 'expected_icon': 'stale',
            }, self.editor)
        self.assertEqual(stale_icon.exception.status_code, 409)
        with self.assertRaises(HTTPException) as stale_values:
            self.routes['update_row'](did, rid, {
                'values': {'note': 'alpha'}, **base, 'expected_properties_rev': 9,
            }, self.editor)
        self.assertEqual(stale_values.exception.status_code, 409)
        content_before = int(meta['content_rev'])
        def assert_unchanged():
            with self.db() as c:
                stored = c.execute(
                    'SELECT title, icon, cover, rev FROM database_rows WHERE id=%s', (rid,)
                ).fetchone()
                self.assertEqual((stored['title'], stored['icon'], stored['cover'], int(stored['rev'])),
                                 ('Old linked', '', '', 1))
                note = c.execute(
                    'SELECT title, icon, cover, rev FROM notes WHERE id=%s', (nid,)
                ).fetchone()
                self.assertEqual((note['title'], note['icon'], note['cover'], int(note['rev'])),
                                 ('Old linked', '', '', 1))
                np_row = c.execute(
                    'SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s',
                    (DEFAULT, nid),
                ).fetchone()
                self.assertEqual((np_row['properties'], int(np_row['rev'])), ({'note': 'alpha'}, 1))
                db_row = c.execute(
                    'SELECT content_rev FROM workspace_databases WHERE id=%s', (did,)
                ).fetchone()
                self.assertEqual(int(db_row['content_rev']), content_before)
        unchanged_title = self.routes['update_row'](did, rid, {
            'title': 'Old linked', **base,
            'expected_content_rev': content_before, 'expected_note_rev': 1,
        }, self.editor)
        self.assertEqual((unchanged_title['title'], unchanged_title['rev'], unchanged_title['note_rev']),
                         ('Old linked', 1, 1))
        assert_unchanged()
        unchanged_icon = self.routes['update_row'](did, rid, {
            'icon': '', **base, 'expected_icon': '', 'expected_cover': '',
        }, self.editor)
        self.assertEqual((unchanged_icon['icon'], unchanged_icon['rev']), ('', 1))
        assert_unchanged()
        unchanged_cover = self.routes['update_row'](did, rid, {
            'cover': '', **base, 'expected_cover': '',
        }, self.editor)
        self.assertEqual((unchanged_cover['cover'], unchanged_cover['rev']), ('', 1))
        assert_unchanged()
        unchanged_meta = self.routes['update_row'](did, rid, {
            'icon': '', 'cover': '', **base,
            'expected_note_rev': 1, 'expected_content_rev': content_before,
        }, self.editor)
        self.assertEqual(unchanged_meta['rev'], 1)
        assert_unchanged()
        unchanged_values = self.routes['update_row'](did, rid, {
            'values': {'note': 'alpha'}, **base, 'expected_properties_rev': 1,
        }, self.editor)
        self.assertEqual((unchanged_values['rev'], unchanged_values['properties_rev']), (1, 1))
        assert_unchanged()
        # Effectful changes still require preconditions and advance revisions once.
        changed = self.routes['update_row'](did, rid, {
            'title': 'New linked', **base,
            'expected_content_rev': content_before, 'expected_note_rev': 1,
        }, self.editor)
        self.assertEqual((changed['title'], changed['rev'], changed['note_rev']), ('New linked', 2, 2))
        with self.db() as c:
            db_row = c.execute(
                'SELECT content_rev FROM workspace_databases WHERE id=%s', (did,)
            ).fetchone()
            self.assertEqual(int(db_row['content_rev']), content_before + 1)

    def test_round3_migration_40_validates_note_properties_fk(self):
        base_ddl = """CREATE TABLE note_properties(
          workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
          note_id uuid NOT NULL,
          properties jsonb NOT NULL DEFAULT '{}'::jsonb,
          rev bigint NOT NULL DEFAULT 1,
          updated timestamptz NOT NULL DEFAULT now(),
          PRIMARY KEY(workspace_id, note_id),
          __FK__
        )"""
        cases = [
            ('note_single_column_fk',
             'CONSTRAINT note_properties_note_id_fkey FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE RESTRICT',
             None),
            ('note_composite_restrict',
             'CONSTRAINT note_properties_workspace_id_note_id_fkey '
             'FOREIGN KEY(workspace_id, note_id) REFERENCES notes(workspace_id, id) ON DELETE RESTRICT',
             None),
            ('note_composite_not_valid',
             'CONSTRAINT note_properties_workspace_id_note_id_fkey '
             'FOREIGN KEY(workspace_id, note_id) REFERENCES notes(workspace_id, id) ON DELETE CASCADE',
             'ALTER TABLE note_properties DROP CONSTRAINT note_properties_workspace_id_note_id_fkey; '
             'ALTER TABLE note_properties ADD CONSTRAINT note_properties_workspace_id_note_id_fkey '
             'FOREIGN KEY(workspace_id, note_id) REFERENCES notes(workspace_id, id) '
             'ON DELETE CASCADE NOT VALID'),
            ('managed_name_on_workspace_id',
             'CONSTRAINT note_properties_workspace_id_note_id_fkey '
             'FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE',
             None),
            ('missing_composite_fk',
             'CHECK(rev > 0)',
             None),
        ]
        for label, fk, extra in cases:
            with self.subTest(case=label):
                with self.db() as c:
                    self._reset_40(c)
                    c.execute(base_ddl.replace('__FK__', fk))
                    if extra:
                        c.execute(extra)
                with self.assertRaises(Exception) as err:
                    with self.db() as c:
                        migrate(c)
                self.assertIn('rejected invalid constraint', str(err.exception))
                with self.db() as c:
                    self.assertIsNone(c.execute(
                        'SELECT 1 FROM schema_migrations WHERE version=40'
                    ).fetchone())
                    self.assertIsNone(c.execute(
                        "SELECT to_regclass('workspace_property_definitions') AS t"
                    ).fetchone()['t'])
