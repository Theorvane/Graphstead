"""Disposable PostgreSQL coverage for Database Migration 33 Phase 1."""
import json
import os
import threading
import uuid
from unittest.mock import patch

import psycopg
from fastapi import HTTPException, Response

from app import databases_api, store, workspace_api
from app.access import AccessScope
from app.domain.access import Principal
from app.migrations import migrate
from app.workspace_migration import DEFAULT, OWNER, POLICY_LOCK
from test_knowledge_sql import _KnowledgeDatabaseFixture


class DatabaseSQLFixture(_KnowledgeDatabaseFixture):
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
        return self.routes['create_row'](did, body or {'title': 'Row', 'expected_db_rev': 1}, who or self.owner)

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
            c.execute('DELETE FROM schema_migrations WHERE version=33')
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
            {'name': 'Unlinked tasks', 'template': 'tasks'}, self.editor)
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
        legacy = self.add_row(did, {'title': 'x' * 190, 'expected_db_rev': 1})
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
            did, {'title': 'Duplicate source', 'expected_db_rev': 1, 'values': {'note': 'copy'}})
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
            did, source['id'], {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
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
        row = self.add_row(did, {'title': 'Page row', 'expected_db_rev': 1, 'values': {'status': 'ready'}})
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
        row2 = self.add_row(did, {'title': 'Row two', 'expected_db_rev': 1})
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
        r1 = self.routes['create_row'](did2, {'title': 'R1', 'expected_db_rev': 2,
            'values': {'status': 'Two', 'tags': ['RAG', 'Wiki'], 'count': 1, 'due': '2024-02-29'}}, self.editor)
        r2 = self.routes['create_row'](did2, {'title': 'R2', 'expected_db_rev': 2,
            'values': {'status': 'One', 'tags': ['RAG'], 'count': 2}}, self.editor)
        r3 = self.routes['create_row'](did2, {'title': 'R3', 'expected_db_rev': 2,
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
            for idx, nid in enumerate((live, restricted, deleted, foreign_note)):
                rid = str(uuid.uuid4())
                row_ids.append(rid)
                c.execute(
                    """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position)
                       VALUES(%s,%s,%s,%s,%s,'{}'::jsonb,%s)""",
                    (rid, did, DEFAULT, nid, f'Link {idx}', idx),
                )
            # Corrupt cross-workspace row attached to the same parent ID must not count or appear.
            foreign_row = str(uuid.uuid4())
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Foreign row','{}'::jsonb,999)""",
                (foreign_row, did, self.foreign_wid),
            )
        listed = self.routes['list_databases'](row=self.editor)
        entry = next(d for d in listed if d['id'] == did)
        self.assertEqual(entry['row_count'], 4)
        page = self.get_page(did, self.editor)
        self.assertEqual(page['database']['row_count'], 4)
        self.assertEqual([r['id'] for r in page['rows']], row_ids)
        self.assertEqual([r['note_id'] for r in page['rows']], [live, None, None, None])
        query = self.routes['query_database'](did, {}, self.editor)
        self.assertEqual(query['row_count'], 4)
        self.assertEqual([r['note_id'] for r in query['rows']], [live, None, None, None])
        # Cross-workspace mutation is invisible.
        with self.assertRaises(HTTPException) as foreign_update:
            self.routes['update_row'](did, foreign_row, {
                'title': 'nope', 'expected_rev': 1, 'expected_db_rev': 1,
            }, self.editor)
        self.assertEqual(foreign_update.exception.status_code, 404)
        with self.assertRaises(HTTPException) as foreign_page:
            self.routes['open_or_create_row_page'](did, row_ids[1], {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
        self.assertEqual(foreign_page.exception.status_code, 409)
        with self.db() as c:
            self.assertEqual(str(c.execute('SELECT note_id FROM database_rows WHERE id=%s', (row_ids[1],)).fetchone()['note_id']), restricted)
            self.assertEqual(str(c.execute('SELECT note_id FROM database_rows WHERE id=%s', (row_ids[3],)).fetchone()['note_id']), foreign_note)
        # New row position ignores foreign-workspace rows.
        created = self.add_row(did, {'title': 'New', 'expected_db_rev': 1}, self.editor)
        self.assertEqual(created['position'], 4)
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
        # Viewer can read rows but cannot create.
        viewer_page = self.get_page(did, self.viewer)
        self.assertEqual(viewer_page['database']['row_count'], 5)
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
            self.assertEqual(err.exception.status_code, 409)
            self.assertEqual(err.exception.detail, 'linked_page_unavailable')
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
        a = self.routes['create_row'](did, {'title': 'A', 'expected_db_rev': 1, 'values': {'note': 'alpha'}}, self.editor)
        b = self.routes['create_row'](did, {'title': 'B', 'expected_db_rev': 1}, self.editor)
        c = self.routes['create_row'](did, {'title': 'C', 'expected_db_rev': 1}, self.editor)
        self.assertEqual([a['position'], b['position'], c['position']], [0, 1, 2])
        linked = self.make_note('Duplicate source page')
        with self.db() as c:
            c.execute('UPDATE database_rows SET note_id=%s WHERE id=%s', (linked, a['id']))
        dup = self.routes['duplicate_row'](did, a['id'], {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
        self.assertNotEqual(dup['id'], a['id'])
        self.assertIsNone(dup['note_id'])
        self.assertEqual((dup['title'], dup['values'], dup['position'], dup['rev']), ('A', {'note': 'alpha'}, 3, 1))
        with self.db() as c:
            self.assertEqual(c.execute('SELECT count(*) AS n FROM notes WHERE title=%s', ('Duplicate source page',)).fetchone()['n'], 1)
            self.assertEqual(int(c.execute('SELECT content_rev FROM workspace_databases WHERE id=%s', (did,)).fetchone()['content_rev']), 5)
        # Source update invalidates a stale duplicate.
        self.routes['update_row'](did, a['id'], {'title': 'A2', 'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
        with self.assertRaises(HTTPException) as stale:
            self.routes['duplicate_row'](did, a['id'], {'expected_rev': 1, 'expected_db_rev': 1}, self.editor)
        self.assertEqual(stale.exception.status_code, 409)
        valid_dup = self.routes['duplicate_row'](did, a['id'], {'expected_rev': 2, 'expected_db_rev': 1}, self.editor)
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


if __name__ == '__main__':
    import unittest
    unittest.main()
