"""Disposable PostgreSQL coverage for collection storage migration 42 and historical v16/v33/v41."""
import ast
import json
import os
from pathlib import Path
import unittest
import uuid
from unittest.mock import patch

import psycopg
from psycopg.rows import dict_row

from app import store
from app.collection_migrations import migrate_v16
from app.migrations import migrate
from app.workspace_migration import DEFAULT
from test_knowledge_sql import _KnowledgeDatabaseFixture, SQLFixture


_OLD_FUNCTION = r"""
CREATE FUNCTION invalidate_linked_database_views() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
  IF COALESCE(current_setting('graphstead.skip_note_db_bump', true), '') IN ('on','true','1') THEN
    RETURN NULL;
  END IF;
  IF EXISTS (
    SELECT 1
    FROM new_notes n JOIN old_notes o ON o.id=n.id
    WHERE (n.title IS DISTINCT FROM o.title OR n.icon IS DISTINCT FROM o.icon
           OR n.cover IS DISTINCT FROM o.cover OR n.deleted IS DISTINCT FROM o.deleted
           OR n.updated IS DISTINCT FROM o.updated)
      AND EXISTS (SELECT 1 FROM database_rows r WHERE r.note_id=n.id AND r.workspace_id=n.workspace_id)
  ) THEN
    UPDATE workspace_databases d
    SET content_rev=d.content_rev+1, updated=now()
    WHERE EXISTS (
      SELECT 1
      FROM new_notes n JOIN old_notes o ON o.id=n.id
      JOIN database_rows r ON r.note_id=n.id AND r.workspace_id=n.workspace_id
      WHERE r.database_id=d.id AND r.workspace_id=d.workspace_id
        AND (n.title IS DISTINCT FROM o.title OR n.icon IS DISTINCT FROM o.icon
             OR n.cover IS DISTINCT FROM o.cover OR n.deleted IS DISTINCT FROM o.deleted
             OR n.updated IS DISTINCT FROM o.updated)
    );
  END IF;
  RETURN NULL;
END $fn$;
CREATE TRIGGER linked_database_invalidation AFTER UPDATE ON notes
  REFERENCING OLD TABLE AS old_notes NEW TABLE AS new_notes
  FOR EACH STATEMENT EXECUTE FUNCTION invalidate_linked_database_views();
"""


class CollectionMigrationSQL(_KnowledgeDatabaseFixture):
    def db(self):
        return SQLFixture(psycopg.connect(
            host=str(self.socket), port=15439, dbname='postgres',
            options=f'-c search_path={self.schema},public -c lock_timeout=5000 -c statement_timeout=60000',
            row_factory=dict_row,
        ))

    def make_note(self, title, *, workspace_id=DEFAULT, restricted=False, deleted=False, body='note body'):
        nid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body,restricted,deleted)
                   VALUES(%s,%s,%s,%s,%s,%s)""",
                (nid, workspace_id, title, body, restricted, deleted),
            )
        return nid

    def _to_v41(self, c):
        # Drop v44 dependents before removing collections' composite key so the
        # simulated v41 downgrade and v44 replay stay consistent.
        c.execute('DROP TABLE IF EXISTS note_template_requests')
        c.execute('DROP TABLE IF EXISTS note_template_collections')
        c.execute('DROP TABLE IF EXISTS note_templates')
        c.execute('DELETE FROM schema_migrations WHERE version=44')
        c.execute("DROP TRIGGER linked_collection_invalidation ON notes")
        c.execute("DROP FUNCTION invalidate_linked_collection_views()")
        c.execute("""
          ALTER TABLE collection_items
            DROP CONSTRAINT collection_items_values_check,
            DROP CONSTRAINT collection_items_rev_check,
            DROP CONSTRAINT collection_items_pkey,
            DROP CONSTRAINT collection_items_collection_workspace_fkey,
            DROP CONSTRAINT collection_items_note_workspace_fkey;
          ALTER TABLE collections
            DROP CONSTRAINT collections_properties_check,
            DROP CONSTRAINT collections_views_check,
            DROP CONSTRAINT collections_rev_check,
            DROP CONSTRAINT collections_content_rev_check,
            DROP CONSTRAINT collections_pkey,
            DROP CONSTRAINT collections_workspace_id_id_key,
            DROP CONSTRAINT collections_workspace_id_fkey,
            DROP CONSTRAINT collections_created_by_fkey,
            DROP CONSTRAINT collections_fallback_view_kind_check;
          ALTER TABLE property_definitions
            DROP CONSTRAINT property_definitions_pkey,
            DROP CONSTRAINT property_definitions_workspace_id_fkey,
            DROP CONSTRAINT property_definitions_id_check,
            DROP CONSTRAINT property_definitions_type_check,
            DROP CONSTRAINT property_definitions_options_check,
            DROP CONSTRAINT property_definitions_rev_check;
          ALTER TABLE collection_items RENAME COLUMN collection_id TO database_id;
          ALTER TABLE collections RENAME COLUMN fallback_view_kind TO default_view;
          ALTER TABLE collections RENAME TO workspace_databases;
          ALTER TABLE collection_items RENAME TO database_rows;
          ALTER TABLE property_definitions RENAME TO workspace_property_definitions;
          ALTER INDEX collections_ws_idx RENAME TO workspace_databases_ws_idx;
          ALTER INDEX collection_items_order_idx RENAME TO database_rows_db_idx;
          ALTER INDEX collection_items_collection_note_uidx RENAME TO database_rows_db_note_uidx;
          ALTER INDEX collection_items_note_collection_idx RENAME TO database_rows_note_db_idx;
          ALTER TABLE workspace_databases ADD CONSTRAINT workspace_databases_pkey PRIMARY KEY(id);
          ALTER TABLE workspace_databases ADD CONSTRAINT workspace_databases_workspace_id_id_key UNIQUE(workspace_id,id);
          ALTER TABLE workspace_databases ADD CONSTRAINT workspace_databases_workspace_id_fkey
            FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;
          ALTER TABLE workspace_databases ADD CONSTRAINT workspace_databases_created_by_fkey
            FOREIGN KEY(created_by) REFERENCES app_users(id);
          ALTER TABLE workspace_databases ADD CONSTRAINT workspace_databases_default_view_check
            CHECK(default_view IN ('table','board','gallery','list'));
          ALTER TABLE database_rows ADD CONSTRAINT database_rows_pkey PRIMARY KEY(id);
          ALTER TABLE database_rows ADD CONSTRAINT database_rows_database_workspace_fkey
            FOREIGN KEY(workspace_id,database_id) REFERENCES workspace_databases(workspace_id,id) ON DELETE CASCADE;
          ALTER TABLE database_rows ADD CONSTRAINT database_rows_note_workspace_fkey
            FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE;
          ALTER TABLE workspace_property_definitions ADD CONSTRAINT workspace_property_definitions_pkey
            PRIMARY KEY(workspace_id,id);
          ALTER TABLE workspace_property_definitions ADD CONSTRAINT workspace_property_definitions_workspace_id_fkey
            FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE;
          ALTER TABLE workspace_property_definitions ADD CONSTRAINT workspace_property_definitions_id_check
            CHECK(id ~ '^[a-z0-9][a-z0-9_-]{0,47}$');
          ALTER TABLE workspace_property_definitions ADD CONSTRAINT workspace_property_definitions_type_check
            CHECK(type IN ('text','select','multi_select','number','date','checkbox','url'));
          ALTER TABLE workspace_property_definitions ADD CONSTRAINT workspace_property_definitions_options_check
            CHECK(jsonb_typeof(options) = 'array');
          ALTER TABLE workspace_property_definitions ADD CONSTRAINT workspace_property_definitions_rev_check
            CHECK(rev > 0);
          ALTER TABLE workspace_navigation
            ALTER COLUMN section_order SET DEFAULT ARRAY['favorites','recent','shared','databases','pages'];
          UPDATE workspace_navigation nav
             SET section_order = array_replace(nav.section_order,'collections','databases'),
                 section_collapsed = array_replace(nav.section_collapsed,'collections','databases'),
                 section_hidden = array_replace(nav.section_hidden,'collections','databases');
        """)
        c.execute(_OLD_FUNCTION)
        c.execute("DELETE FROM schema_migrations WHERE version=42")

    def _seed_v41(self, c):
        self._to_v41(c)
        wide = str(uuid.uuid4())
        narrow = str(uuid.uuid4())
        empty = str(uuid.uuid4())
        now = '2025-01-02 03:04:05+00'
        c.execute(
            """INSERT INTO workspace_databases(id,workspace_id,name,icon,description,properties,default_view,rev,content_rev,views,default_view_id,created,updated)
               VALUES(%s,%s,'Roadmap','i:table','desc',%s::jsonb,'board',4,7,%s::jsonb,'v1',%s,%s)""",
            (wide, DEFAULT, json.dumps([{'id': 'status', 'name': 'State', 'type': 'select', 'options': [{'value': 'A', 'color': 'gray'}]}]),
             json.dumps([{'id': 'v1', 'name': 'Board', 'kind': 'board', 'visible_properties': ['status']}]),
             now, now),
        )
        c.execute(
            """INSERT INTO workspace_databases(id,workspace_id,name,default_view,rev,content_rev)
               VALUES(%s,%s,'Release','table',2,2),(%s,%s,'Empty','list',1,1)""",
            (narrow, DEFAULT, empty, DEFAULT),
        )
        n_linked = str(uuid.uuid4())
        n_deleted = str(uuid.uuid4())
        c.execute(
            """INSERT INTO notes(id,workspace_id,title,body,icon,cover)
               VALUES(%s,%s,'Linked doc','body','i:spark','gradient-ocean'),
                     (%s,%s,'Deleted doc','gone','','')""",
            (n_linked, DEFAULT, n_deleted, DEFAULT),
        )
        c.execute("UPDATE notes SET deleted=true WHERE id=%s", (n_deleted,))
        # Exact 4 linked + 4 standalone fixture.
        items = [
            (str(uuid.uuid4()), wide, DEFAULT, None, 'Standalone 0', json.dumps({'status': 'Stale', 'legacy': 0}), now, now),
            (str(uuid.uuid4()), wide, DEFAULT, None, 'Standalone 1', json.dumps({'status': 'Stale', 'legacy': 1}), now, now),
            (str(uuid.uuid4()), wide, DEFAULT, n_linked, 'Shadow title', json.dumps({'status': 'StaleShadow'}), now, now),
            (str(uuid.uuid4()), wide, DEFAULT, n_deleted, 'Deleted link', json.dumps({}), now, now),
            (str(uuid.uuid4()), narrow, DEFAULT, None, 'Narrow standalone', json.dumps({'narrow': True}), now, now),
            (str(uuid.uuid4()), narrow, DEFAULT, n_linked, 'Narrow link', json.dumps({}), now, now),
            (str(uuid.uuid4()), narrow, DEFAULT, n_deleted, 'Narrow deleted link', json.dumps({}), now, now),
            (str(uuid.uuid4()), empty, DEFAULT, None, 'Lonely standalone', json.dumps({'x': 1}), now, now),
        ]
        for idx, row in enumerate(items):
            c.execute(
                """INSERT INTO database_rows(id,database_id,workspace_id,note_id,title,values,position,created,updated)
                   VALUES(%s,%s,%s,%s,%s,%s::jsonb,%s,%s,%s)""",
                (row[0], row[1], row[2], row[3], row[4], row[5], idx, row[6], row[7]),
            )
        # Cleared note_properties row must retain rev > 0 and never resurrect from stale physical cells.
        c.execute(
            """INSERT INTO note_properties(workspace_id,note_id,properties,rev,updated)
               VALUES(%s,%s,'{}'::jsonb,5,%s)""",
            (DEFAULT, n_linked, now),
        )
        # Navigation rows: changed and unchanged users.
        owner = str(uuid.uuid4())
        other = str(uuid.uuid4())
        c.execute("INSERT INTO app_users(id,username) VALUES(%s,'nav-owner'),(%s,'nav-other')", (owner, other))
        c.execute(
            "INSERT INTO workspace_members VALUES(%s,%s,'owner'),(%s,%s,'viewer')",
            (DEFAULT, owner, DEFAULT, other),
        )
        c.execute(
            """INSERT INTO workspace_navigation(user_id,workspace_id,section_order,section_collapsed,section_hidden,rev,updated_at)
               VALUES(%s,%s,ARRAY['favorites','recent','shared','databases','pages'],
                      ARRAY['databases'],ARRAY['shared','databases'],3,%s::timestamptz)""",
            (owner, DEFAULT, now),
        )
        c.execute(
            """INSERT INTO workspace_navigation(user_id,workspace_id,section_order,rev,updated_at)
               VALUES(%s,%s,ARRAY['favorites','recent','shared','databases','pages'],8,%s::timestamptz)""",
            (other, DEFAULT, now),
        )
        return {'wide': wide, 'narrow': narrow, 'empty': empty, 'linked': n_linked,
                'deleted': n_deleted, 'owner': owner, 'other': other, 'now': now}

    def test_latest_schema_shape_and_replay(self):
        with self.db() as c:
            versions = [r['version'] for r in c.execute('SELECT version FROM schema_migrations ORDER BY version')]
            self.assertEqual(versions.count(45), 1)
            self.assertEqual(versions.count(44), 1)
            self.assertEqual(versions.count(43), 1)
            self.assertEqual(versions.count(42), 1)
            self.assertEqual(versions.count(41), 1)
            self.assertEqual(versions.count(40), 1)
            self.assertEqual(versions.count(33), 1)
            self.assertEqual(versions[-7:], [40, 41, 42, 43, 44, 45, 46])
            self.assertEqual(
                {r['relname'] for r in c.execute(
                    "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace "
                    "WHERE n.nspname=current_schema() AND c.relkind='r' "
                    "AND c.relname IN ('collections','collection_items','property_definitions','note_properties')")},
                {'collections', 'collection_items', 'property_definitions', 'note_properties'})
            self.assertEqual(
                [r['relname'] for r in c.execute(
                    "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace "
                    "WHERE n.nspname=current_schema() AND c.relkind='r' "
                    "AND c.relname IN ('workspace_databases','database_rows','workspace_property_definitions')")],
                [])
            # Exact target constraint and index names.
            for conname in (
                'collections_workspace_id_id_key', 'collection_items_collection_workspace_fkey',
                'collection_items_note_workspace_fkey', 'note_properties_workspace_id_note_id_fkey',
                'collections_pkey', 'collection_items_pkey', 'property_definitions_pkey',
            ):
                self.assertIsNotNone(c.execute(
                    'SELECT 1 FROM pg_constraint WHERE conrelid IN (%s::regclass,%s::regclass,%s::regclass,%s::regclass) AND conname=%s',
                    ('collections', 'collection_items', 'property_definitions', 'note_properties', conname),
                ).fetchone(), conname)
            for idx in (
                'collections_ws_idx', 'collection_items_order_idx',
                'collection_items_collection_note_uidx', 'collection_items_note_collection_idx',
            ):
                row = c.execute(
                    """SELECT i.indisvalid, i.indisready FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
                       JOIN pg_namespace n ON n.oid=c.relnamespace
                       WHERE n.nspname=current_schema() AND c.relname=%s""",
                    (idx,),
                ).fetchone()
                self.assertIsNotNone(row, idx)
                self.assertTrue(row['indisvalid'] and row['indisready'])
            self.assertIsNone(c.execute(
                "SELECT 1 FROM pg_trigger WHERE tgrelid='notes'::regclass AND tgname='linked_database_invalidation'"
            ).fetchone())
            self.assertIsNotNone(c.execute(
                "SELECT 1 FROM pg_trigger WHERE tgrelid='notes'::regclass AND tgname='linked_collection_invalidation'"
            ).fetchone())
            self.assertIsNotNone(c.execute(
                "SELECT 1 FROM pg_trigger WHERE tgrelid='notes'::regclass AND tgname='collaboration_write_fence'"
            ).fetchone())
            self.assertIsNone(c.execute(
                "SELECT 1 FROM pg_proc WHERE proname='invalidate_linked_database_views'"
            ).fetchone())
            fn = c.execute("SELECT prosrc FROM pg_proc WHERE proname='invalidate_linked_collection_views'").fetchone()
            self.assertIn('collection_items', fn['prosrc'])
            self.assertIn('skip_note_db_bump', fn['prosrc'])
            self.assertNotIn('workspace_databases', fn['prosrc'])
            nav_default = c.execute(
                """SELECT pg_get_expr(d.adbin,d.adrelid) AS expr FROM pg_attrdef d
                   JOIN pg_attribute a ON a.attrelid=d.adrelid AND a.attnum=d.adnum
                   WHERE d.adrelid='workspace_navigation'::regclass AND a.attname='section_order'"""
            ).fetchone()['expr']
            self.assertIn('collections', nav_default)
            self.assertNotIn('databases', nav_default)
        with self.db() as c:
            migrate(c)
            migrate(c)
            versions = {r['version'] for r in c.execute('SELECT version FROM schema_migrations')}
            self.assertTrue({40, 41, 42, 43, 44, 45, 46} <= versions, versions)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=42').fetchone()['n'], 1)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=44').fetchone()['n'], 1)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=45').fetchone()['n'], 1)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=46').fetchone()['n'], 1)

    def test_v16_extraction_in_isolated_schema(self):
        schema = 'v16_' + uuid.uuid4().hex[:8]
        tree = ast.parse(Path(store.__file__).read_text())
        with self.db() as c:
            c.execute('CREATE SCHEMA ' + schema)
            c.execute('SET search_path TO ' + schema + ', public')
            c.execute('CREATE TABLE app_users(id uuid PRIMARY KEY)')
            c.execute('CREATE TABLE workspaces(id uuid PRIMARY KEY)')
            c.execute('CREATE TABLE notes(id uuid PRIMARY KEY)')
            migrate_v16(c)
            migrate_v16(c)
            tables = {r['relname'] for r in c.execute(
                "SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=%s AND relkind='r'",
                (schema,),
            )}
            self.assertTrue({'workspace_databases', 'database_rows'} <= tables)
            idx = {r['relname'] for r in c.execute(
                "SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=%s AND relkind='i'",
                (schema,),
            )}
            self.assertTrue({'workspace_databases_ws_idx', 'database_rows_db_idx'} <= idx)
            self.assertNotIn('collections', tables)
        with self.db() as c:
            c.execute('SET search_path TO public')
            c.execute('DROP SCHEMA ' + schema + ' CASCADE')

    def test_v41_to_v42_preserves_data_navigation_and_triggers(self):
        with self.db() as c:
            seeded = self._seed_v41(c)
        with self.db() as c:
            c.execute("""
              CREATE TEMP TABLE v41_collections_snapshot AS
              SELECT id, workspace_id, name, icon, description, properties,
                     default_view AS fallback_view_kind, created_by, created, updated,
                     rev, content_rev, views, default_view_id
                FROM workspace_databases;
              CREATE TEMP TABLE v41_items_snapshot AS
              SELECT id, database_id AS collection_id, workspace_id, note_id, title, icon,
                     cover, values, position, created, updated, rev
                FROM database_rows;
            """)
            migrate(c)
            migrate(c)
            for table in ('collections', 'collection_items', 'property_definitions'):
                self.assertIsNotNone(c.execute("SELECT to_regclass(%s) AS t", (table,)).fetchone()['t'])
            wide = c.execute('SELECT * FROM collections WHERE id=%s', (seeded['wide'],)).fetchone()
            self.assertEqual((wide['name'], wide['fallback_view_kind'], int(wide['rev']), int(wide['content_rev'])),
                             ('Roadmap', 'board', 4, 7))
            self.assertEqual(wide['views'][0]['id'], 'v1')
            self.assertEqual(wide['default_view_id'], 'v1')
            self.assertEqual(c.execute('SELECT count(*) AS n FROM collection_items').fetchone()['n'], 8)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM collection_items WHERE note_id IS NOT NULL').fetchone()['n'], 4)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM collection_items WHERE note_id IS NULL').fetchone()['n'], 4)
            self.assertEqual(c.execute(
                "SELECT count(*) AS n FROM collection_items WHERE collection_id=%s AND note_id IS NOT NULL",
                (seeded['wide'],)).fetchone()['n'], 2)
            diff_c = c.execute("""
              SELECT count(*) AS n FROM (
                (SELECT id, workspace_id, name, icon, description, properties, fallback_view_kind,
                        created_by, created, updated, rev, content_rev, views, default_view_id
                   FROM collections
                 EXCEPT ALL
                 SELECT id, workspace_id, name, icon, description, properties, fallback_view_kind,
                        created_by, created, updated, rev, content_rev, views, default_view_id
                   FROM v41_collections_snapshot)
                UNION ALL
                (SELECT id, workspace_id, name, icon, description, properties, fallback_view_kind,
                        created_by, created, updated, rev, content_rev, views, default_view_id
                   FROM v41_collections_snapshot
                 EXCEPT ALL
                 SELECT id, workspace_id, name, icon, description, properties, fallback_view_kind,
                        created_by, created, updated, rev, content_rev, views, default_view_id
                   FROM collections)
              ) d
            """).fetchone()['n']
            self.assertEqual(diff_c, 0)
            diff_i = c.execute("""
              SELECT count(*) AS n FROM (
                (SELECT id, collection_id, workspace_id, note_id, title, icon, cover, values,
                        position, created, updated, rev
                   FROM collection_items
                 EXCEPT ALL
                 SELECT id, collection_id, workspace_id, note_id, title, icon, cover, values,
                        position, created, updated, rev
                   FROM v41_items_snapshot)
                UNION ALL
                (SELECT id, collection_id, workspace_id, note_id, title, icon, cover, values,
                        position, created, updated, rev
                   FROM v41_items_snapshot
                 EXCEPT ALL
                 SELECT id, collection_id, workspace_id, note_id, title, icon, cover, values,
                        position, created, updated, rev
                   FROM collection_items)
              ) d
            """).fetchone()['n']
            self.assertEqual(diff_i, 0)
            # Physical stale shadows and cleared note properties are retained.
            standalone = c.execute(
                "SELECT values FROM collection_items WHERE collection_id=%s AND note_id IS NULL ORDER BY position LIMIT 1",
                (seeded['wide'],)).fetchone()
            self.assertEqual(standalone['values']['legacy'], 0)
            np_row = c.execute(
                'SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s',
                (DEFAULT, seeded['linked']),
            ).fetchone()
            self.assertEqual((np_row['properties'], int(np_row['rev'])), ({}, 5))
            # Navigation mapping advances rev/updated once per changed row only.
            owner_nav = c.execute(
                'SELECT * FROM workspace_navigation WHERE user_id=%s', (seeded['owner'],)
            ).fetchone()
            self.assertEqual(owner_nav['section_order'], ['favorites', 'recent', 'shared', 'collections', 'pages'])
            self.assertEqual(owner_nav['section_collapsed'], ['collections'])
            self.assertEqual(owner_nav['section_hidden'], ['shared', 'collections'])
            self.assertEqual(int(owner_nav['rev']), 4)
            other_nav = c.execute(
                'SELECT * FROM workspace_navigation WHERE user_id=%s', (seeded['other'],)
            ).fetchone()
            self.assertEqual(other_nav['section_order'], ['favorites', 'recent', 'shared', 'collections', 'pages'])
            self.assertEqual(int(other_nav['rev']), 9)
            self.assertGreater(other_nav['updated_at'].isoformat(), '2025-01-02T03:04:05')
            # Replay is a validating no-op and does not advance navigation again.
            migrate(c)
            self.assertEqual(int(c.execute(
                'SELECT rev FROM workspace_navigation WHERE user_id=%s', (seeded['owner'],)).fetchone()['rev']), 4)
            # Trigger bumps each linked collection once for multi-note updates and respects skip key.
            before_wide = int(c.execute('SELECT content_rev FROM collections WHERE id=%s', (seeded['wide'],)).fetchone()['content_rev'])
            before_narrow = int(c.execute('SELECT content_rev FROM collections WHERE id=%s', (seeded['narrow'],)).fetchone()['content_rev'])
            c.execute("UPDATE notes SET title='Renamed' WHERE id=%s", (seeded['linked'],))
            self.assertEqual(int(c.execute('SELECT content_rev FROM collections WHERE id=%s', (seeded['wide'],)).fetchone()['content_rev']), before_wide + 1)
            self.assertEqual(int(c.execute('SELECT content_rev FROM collections WHERE id=%s', (seeded['narrow'],)).fetchone()['content_rev']), before_narrow + 1)
            c.execute("SELECT set_config('graphstead.skip_note_db_bump','on',true)")
            c.execute("UPDATE notes SET icon='i:lock' WHERE id=%s", (seeded['linked'],))
            self.assertEqual(int(c.execute('SELECT content_rev FROM collections WHERE id=%s', (seeded['wide'],)).fetchone()['content_rev']), before_wide + 1)
            c.execute("SELECT set_config('graphstead.skip_note_db_bump','off',true)")
            c.execute("UPDATE notes SET cover='gradient-lavender' WHERE id=%s", (seeded['linked'],))
            self.assertEqual(int(c.execute('SELECT content_rev FROM collections WHERE id=%s', (seeded['wide'],)).fetchone()['content_rev']), before_wide + 2)
            # Collaboration fence remains untouched and still blocks direct title writes.
            with self.assertRaises(Exception):
                c.execute(
                    """INSERT INTO collaboration_documents(note_id,workspace_id,epoch,seed_rev,checkpoint,
                       checkpoint_hash,materialized_rev) VALUES(%s,%s,gen_random_uuid(),1,'','x',1)""",
                    (seeded['linked'], DEFAULT),
                )
                c.execute("UPDATE notes SET title='Blocked' WHERE id=%s", (seeded['linked'],))

    def test_partial_v33_and_41_to_42_through_runner(self):
        with self.db() as c:
            self._to_v41(c)
            c.execute('ALTER TABLE workspace_databases DROP COLUMN rev, DROP COLUMN content_rev, DROP COLUMN views, DROP COLUMN default_view_id')
            c.execute('ALTER TABLE database_rows DROP COLUMN rev')
            c.execute('DELETE FROM schema_migrations WHERE version=33')
            did = str(uuid.uuid4())
            c.execute("INSERT INTO workspace_databases(id,workspace_id,name,default_view) VALUES(%s,%s,'Partial','board')", (did, DEFAULT))
        with self.db() as c:
            migrate(c)
            migrate(c)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=33').fetchone()['n'], 1)
            self.assertEqual(c.execute('SELECT count(*) AS n FROM schema_migrations WHERE version=42').fetchone()['n'], 1)
            row = c.execute('SELECT fallback_view_kind, rev, content_rev, views, default_view_id FROM collections WHERE id=%s', (did,)).fetchone()
            self.assertEqual((row['fallback_view_kind'], int(row['rev']), int(row['content_rev']), row['views'], row['default_view_id']),
                             ('board', 1, 1, [], None))

    def test_atomic_failure_matrix_aborts_without_partial_changes(self):
        with self.db() as c:
            seeded = self._seed_v41(c)
        failures = []

        def attempt(label, mutate, restore=None):
            with self.db() as c:
                mutate(c)
            try:
                with self.assertRaises(Exception) as err:
                    with self.db() as c:
                        migrate(c)
                failures.append((label, str(err.exception)))
            finally:
                if restore is not None:
                    with self.db() as c:
                        restore(c)
                with self.db() as c:
                    self.assertIsNone(c.execute("SELECT 1 FROM schema_migrations WHERE version=42").fetchone())
                    self.assertIsNotNone(c.execute("SELECT to_regclass('workspace_databases') AS t").fetchone()['t'])
                    self.assertIsNone(c.execute("SELECT to_regclass('collections') AS t").fetchone()['t'])
                    self.assertIsNotNone(c.execute("SELECT to_regclass('database_rows') AS t").fetchone()['t'])
                    self.assertIsNone(c.execute("SELECT to_regclass('collection_items') AS t").fetchone()['t'])
                    fn = c.execute("SELECT proname FROM pg_proc WHERE proname IN ('invalidate_linked_database_views','invalidate_linked_collection_views')").fetchall()
                    self.assertEqual([r['proname'] for r in fn], ['invalidate_linked_database_views'])

        attempt('missing activation',
                lambda c: c.execute('DELETE FROM workspace_property_migration_state'),
                lambda c: c.execute('INSERT INTO workspace_property_migration_state(id) VALUES(1)'))
        attempt('mixed target',
                lambda c: c.execute('CREATE TABLE collections(id int)'),
                lambda c: c.execute('DROP TABLE collections'))
        attempt('wrong fk action',
                lambda c: c.execute("""ALTER TABLE database_rows DROP CONSTRAINT database_rows_note_workspace_fkey;
                    ALTER TABLE database_rows ADD CONSTRAINT database_rows_note_workspace_fkey
                      FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE SET NULL"""),
                lambda c: c.execute("""ALTER TABLE database_rows DROP CONSTRAINT database_rows_note_workspace_fkey;
                    ALTER TABLE database_rows ADD CONSTRAINT database_rows_note_workspace_fkey
                      FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE"""))
        attempt('note_properties fk action',
                lambda c: c.execute("""ALTER TABLE note_properties DROP CONSTRAINT note_properties_workspace_id_note_id_fkey;
                    ALTER TABLE note_properties ADD CONSTRAINT note_properties_workspace_id_note_id_fkey
                      FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE SET NULL"""),
                lambda c: c.execute("""ALTER TABLE note_properties DROP CONSTRAINT note_properties_workspace_id_note_id_fkey;
                    ALTER TABLE note_properties ADD CONSTRAINT note_properties_workspace_id_note_id_fkey
                      FOREIGN KEY(workspace_id,note_id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE"""))
        attempt('wrong index predicate',
                lambda c: c.execute("""DROP INDEX database_rows_db_note_uidx;
                    CREATE UNIQUE INDEX database_rows_db_note_uidx ON database_rows(database_id,note_id)"""),
                lambda c: c.execute("""DROP INDEX database_rows_db_note_uidx;
                    CREATE UNIQUE INDEX database_rows_db_note_uidx ON database_rows(database_id,note_id) WHERE note_id IS NOT NULL"""))
        attempt('wrong index table',
                lambda c: c.execute("""DROP INDEX database_rows_note_db_idx;
                    CREATE INDEX database_rows_note_db_idx ON database_rows(workspace_id,note_id) WHERE note_id IS NOT NULL"""),
                lambda c: c.execute("""DROP INDEX database_rows_note_db_idx;
                    CREATE INDEX database_rows_note_db_idx ON database_rows(workspace_id,note_id,database_id) WHERE note_id IS NOT NULL"""))
        attempt('invalid navigation subset',
                lambda c: c.execute("""INSERT INTO workspace_navigation(user_id,workspace_id,section_order,rev)
                    VALUES(%s,%s,ARRAY['favorites','recent','shared','databases','weird'],0)""",
                    (seeded['owner'], DEFAULT)) if False else c.execute(
                    "UPDATE workspace_navigation SET section_order=ARRAY['favorites','recent','shared','databases','weird'] WHERE user_id=%s",
                    (seeded['owner'],)),
                lambda c: c.execute(
                    "UPDATE workspace_navigation SET section_order=ARRAY['favorites','recent','shared','databases','pages'] WHERE user_id=%s",
                    (seeded['owner'],)))
        attempt('invalid data shape',
                lambda c: c.execute("UPDATE workspace_databases SET rev=0 WHERE id=%s", (seeded['wide'],)),
                lambda c: c.execute("UPDATE workspace_databases SET rev=4 WHERE id=%s", (seeded['wide'],)))
        def bad_np(c):
            c.execute("ALTER TABLE note_properties DROP CONSTRAINT note_properties_properties_check")
            c.execute("UPDATE note_properties SET properties='[]'::jsonb WHERE note_id=%s", (seeded['linked'],))

        def fix_np(c):
            c.execute("UPDATE note_properties SET properties='{}'::jsonb WHERE note_id=%s", (seeded['linked'],))
            c.execute("ALTER TABLE note_properties ADD CONSTRAINT note_properties_properties_check "
                      "CHECK(jsonb_typeof(properties) = 'object')")

        attempt('malformed note_properties', bad_np, fix_np)
        self.assertGreaterEqual(len(failures), 8)
        for label, message in failures:
            self.assertTrue(message.startswith('Migration 42 rejected'), (label, message))
            self.assertNotIn(seeded['wide'], message)
            self.assertNotIn('Roadmap', message)

    def test_marker_removal_fails_closed(self):
        with self.db() as c:
            c.execute('DELETE FROM schema_migrations WHERE version=42')
        with self.assertRaises(Exception) as err:
            with self.db() as c:
                migrate(c)
        self.assertIn('mixed source/target', str(err.exception))
        with self.db() as c:
            self.assertIsNone(c.execute("SELECT 1 FROM schema_migrations WHERE version=42").fetchone())
            self.assertIsNotNone(c.execute("SELECT to_regclass('collections') AS t").fetchone()['t'])
            c.execute('INSERT INTO schema_migrations(version) VALUES(42)')
            c.execute('DELETE FROM schema_migrations WHERE version=41')
        with self.assertRaises(Exception) as err2:
            with self.db() as c:
                migrate(c)
        self.assertIn('Migration 41 replay rejected', str(err2.exception))
        with self.db() as c:
            self.assertIsNotNone(c.execute("SELECT to_regclass('collections') AS t").fetchone()['t'])
            self.assertIsNone(c.execute("SELECT to_regclass('workspace_databases') AS t").fetchone()['t'])


    def _reset_for_41(self, c):
        old = c.execute("SELECT to_regclass('workspace_databases') AS t").fetchone()['t']
        new = c.execute("SELECT to_regclass('collections') AS t").fetchone()['t']
        if not (old is not None and new is None):
            self._to_v41(c)
        c.execute('DROP TABLE IF EXISTS note_properties, workspace_property_definitions')
        c.execute('DROP INDEX IF EXISTS database_rows_db_note_uidx')
        c.execute('DELETE FROM schema_migrations WHERE version=41')

    def test_migration_41_dedup_option_merge_and_backfill(self):
        nid = str(uuid.uuid4())
        with self.db() as c:
            self._reset_for_41(c)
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
                c.execute('SELECT count(*) AS n FROM collection_items WHERE collection_id=%s AND note_id=%s', (db1, nid)).fetchone()['n'],
                1,
            )
            wpd = c.execute("SELECT options FROM property_definitions WHERE workspace_id=%s AND id='status'", (DEFAULT,)).fetchone()
            self.assertEqual({o['value'] for o in wpd['options']}, {'Open', 'Closed'})
            np_row = c.execute('SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()
            self.assertEqual(np_row['properties'], {'status': 'Closed', 'a': '1', 'b': '2'})
            self.assertEqual(int(np_row['rev']), 1)

    def test_migration_41_validation_failures_are_atomic(self):
        db1, db2 = str(uuid.uuid4()), str(uuid.uuid4())
        with self.db() as c:
            self._reset_for_41(c)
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
            self.assertIsNone(c.execute("SELECT 1 FROM schema_migrations WHERE version=41").fetchone())
            self.assertIsNone(c.execute("SELECT to_regclass('property_definitions') AS t").fetchone()['t'])

    def test_migration_41_option_overflow_malformed_and_invalid_parents(self):
        db1, db2 = str(uuid.uuid4()), str(uuid.uuid4())
        opts1 = [{'value': f'o{i}', 'color': 'gray'} for i in range(25)]
        opts2 = [{'value': f'p{i}', 'color': 'blue'} for i in range(20)]
        with self.db() as c:
            self._reset_for_41(c)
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
        with self.db() as c:
            c.execute('DELETE FROM workspace_databases WHERE id=%s', (db3,))
            c.execute('ALTER TABLE database_rows DROP CONSTRAINT database_rows_note_workspace_fkey')
            foreign_wid = str(uuid.uuid4())
            c.execute("INSERT INTO workspaces VALUES(%s,'Foreign')", (foreign_wid,))
            foreign_note = str(uuid.uuid4())
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body) VALUES(%s,%s,'Foreign note','body')""",
                (foreign_note, foreign_wid),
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
            self.assertIsNone(c.execute("SELECT 1 FROM schema_migrations WHERE version=41").fetchone())

    def test_migration_41_retry_preserves_catalog_values_and_timestamps(self):
        nid = self.make_note('Retry note', body='body')
        did = str(uuid.uuid4())
        with self.db() as c:
            self._to_v41(c)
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
            c.execute("DELETE FROM schema_migrations WHERE version=41")
        with self.db() as c:
            migrate(c)
            wpd = c.execute("SELECT name, options, rev, updated FROM property_definitions WHERE workspace_id=%s AND id='status'", (DEFAULT,)).fetchone()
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
            wpd2 = c.execute("SELECT updated FROM property_definitions WHERE workspace_id=%s AND id='status'", (DEFAULT,)).fetchone()
            np2 = c.execute('SELECT updated FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()
            self.assertEqual(wpd2['updated'], wpd_updated)
            self.assertEqual(np2['updated'], np_updated)

    def test_round2_migration_41_partial_constraint_validation(self):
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
                    self._reset_for_41(c)
                    c.execute('ALTER TABLE database_rows DROP CONSTRAINT IF EXISTS database_rows_note_workspace_fkey')
                    c.execute('ALTER TABLE database_rows DROP CONSTRAINT IF EXISTS database_rows_database_workspace_fkey')
                    c.execute(ddl)
                with self.assertRaises(Exception) as err:
                    with self.db() as c:
                        migrate(c)
                self.assertIn('rejected invalid constraint', str(err.exception))
                with self.db() as c:
                    self.assertIsNone(c.execute('SELECT 1 FROM schema_migrations WHERE version=41').fetchone())

    def test_round2_migration_41_json_scalar_type_validation(self):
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
                    self._reset_for_41(c)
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
                    self.assertIsNone(c.execute('SELECT 1 FROM schema_migrations WHERE version=41').fetchone())
                    self.assertIsNone(c.execute("SELECT to_regclass('property_definitions') AS t").fetchone()['t'])
                    c.execute('DELETE FROM workspace_databases WHERE id=%s', (did,))

    def test_round2_forced_replay_does_not_resurrect_cleared_values(self):
        from app import property_store
        nid = self.make_note('Replay target')
        did = str(uuid.uuid4())
        with self.db() as c:
            self._reset_for_41(c)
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
            migrate(c)
            np_row = c.execute('SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()
            self.assertEqual((np_row['properties'], int(np_row['rev'])), ({'x': 'old'}, 1))
            property_store.upsert_note_properties(c, DEFAULT, nid, {'x': None})
            np_row = c.execute('SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()
            self.assertEqual((np_row['properties'], int(np_row['rev'])), ({}, 2))
            c.execute('DELETE FROM schema_migrations WHERE version=41')
        with self.assertRaises(Exception) as err:
            with self.db() as c:
                migrate(c)
        self.assertIn('replay rejected', str(err.exception))
        with self.db() as c:
            self.assertIsNone(c.execute('SELECT 1 FROM schema_migrations WHERE version=41').fetchone())
            np_row = c.execute('SELECT properties, rev FROM note_properties WHERE workspace_id=%s AND note_id=%s', (DEFAULT, nid)).fetchone()
            self.assertEqual((np_row['properties'], int(np_row['rev'])), ({}, 2))

    def test_round3_migration_41_validates_note_properties_fk(self):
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
                    self._reset_for_41(c)
                    c.execute(base_ddl.replace('__FK__', fk))
                    if extra:
                        c.execute(extra)
                with self.assertRaises(Exception) as err:
                    with self.db() as c:
                        migrate(c)
                self.assertIn('rejected invalid constraint', str(err.exception))
                with self.db() as c:
                    self.assertIsNone(c.execute('SELECT 1 FROM schema_migrations WHERE version=41').fetchone())
                    self.assertIsNone(c.execute("SELECT to_regclass('property_definitions') AS t").fetchone()['t'])


    def _expect_migration_rejected(self, fragment):
        with self.assertRaises(Exception) as err:
            with self.db() as c:
                migrate(c)
        message = str(err.exception)
        self.assertTrue(message.startswith('Migration 42 rejected'), message)
        self.assertIn(fragment, message)
        return message

    def test_round4_v41_rejects_valid_wrong_column_composite_item_fk(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('DELETE FROM database_rows')
            c.execute('ALTER TABLE database_rows DROP CONSTRAINT database_rows_note_workspace_fkey')
            c.execute("""ALTER TABLE database_rows ADD CONSTRAINT database_rows_note_workspace_fkey
                FOREIGN KEY(workspace_id,id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE""")
            row = c.execute(
                """SELECT convalidated FROM pg_constraint
                   WHERE conrelid='database_rows'::regclass
                     AND conname='database_rows_note_workspace_fkey'"""
            ).fetchone()
            self.assertTrue(row['convalidated'])
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round4_v41_rejects_valid_single_column_item_fk(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('ALTER TABLE database_rows DROP CONSTRAINT database_rows_note_workspace_fkey')
            c.execute("""ALTER TABLE database_rows ADD CONSTRAINT database_rows_note_workspace_fkey
                FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE""")
            row = c.execute(
                """SELECT convalidated FROM pg_constraint
                   WHERE conrelid='database_rows'::regclass
                     AND conname='database_rows_note_workspace_fkey'"""
            ).fetchone()
            self.assertTrue(row['convalidated'])
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round4_v41_rejects_valid_single_column_note_properties_fk(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('ALTER TABLE note_properties DROP CONSTRAINT note_properties_workspace_id_note_id_fkey')
            c.execute("""ALTER TABLE note_properties ADD CONSTRAINT note_properties_workspace_id_note_id_fkey
                FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE""")
            row = c.execute(
                """SELECT convalidated FROM pg_constraint
                   WHERE conrelid='note_properties'::regclass
                     AND conname='note_properties_workspace_id_note_id_fkey'"""
            ).fetchone()
            self.assertTrue(row['convalidated'])
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round4_v41_rejects_missing_note_properties_fk(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('ALTER TABLE note_properties DROP CONSTRAINT note_properties_workspace_id_note_id_fkey')
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round4_v41_rejects_missing_item_note_fk(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('ALTER TABLE database_rows DROP CONSTRAINT database_rows_note_workspace_fkey')
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round4_v41_rejects_unexpected_extra_note_fk(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute("""ALTER TABLE database_rows ADD CONSTRAINT database_rows_note_extra_fkey
                FOREIGN KEY(note_id) REFERENCES notes(id)""")
        message = self._expect_migration_rejected('rejected source catalog shape')
        self.assertIn('fk=0, extra_fk=', message)
        self.assertNotIn('fk=0, extra_fk=0', message)

    def test_round4_v41_rejects_rev_default_zero(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('ALTER TABLE database_rows ALTER COLUMN rev SET DEFAULT 0')
        self._expect_migration_rejected('rejected source column shape')

    def test_round4_v41_rejects_true_note_properties_check(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('ALTER TABLE note_properties DROP CONSTRAINT note_properties_rev_check')
            c.execute("ALTER TABLE note_properties ADD CONSTRAINT note_properties_rev_check CHECK(true)")
        message = self._expect_migration_rejected('rejected source catalog shape')
        self.assertIn('check=1', message)

    def test_round4_v42_rejects_valid_wrong_column_composite_item_fk(self):
        with self.db() as c:
            c.execute('ALTER TABLE collection_items DROP CONSTRAINT collection_items_note_workspace_fkey')
            c.execute("""ALTER TABLE collection_items ADD CONSTRAINT collection_items_note_workspace_fkey
                FOREIGN KEY(workspace_id,id) REFERENCES notes(workspace_id,id) ON DELETE CASCADE""")
            row = c.execute(
                """SELECT convalidated FROM pg_constraint
                   WHERE conrelid='collection_items'::regclass
                     AND conname='collection_items_note_workspace_fkey'"""
            ).fetchone()
            self.assertTrue(row['convalidated'])
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round4_v42_rejects_valid_single_column_item_fk(self):
        with self.db() as c:
            c.execute('ALTER TABLE collection_items DROP CONSTRAINT collection_items_note_workspace_fkey')
            c.execute("""ALTER TABLE collection_items ADD CONSTRAINT collection_items_note_workspace_fkey
                FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE""")
            row = c.execute(
                """SELECT convalidated FROM pg_constraint
                   WHERE conrelid='collection_items'::regclass
                     AND conname='collection_items_note_workspace_fkey'"""
            ).fetchone()
            self.assertTrue(row['convalidated'])
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round4_v42_rejects_valid_single_column_note_properties_fk(self):
        with self.db() as c:
            c.execute('ALTER TABLE note_properties DROP CONSTRAINT note_properties_workspace_id_note_id_fkey')
            c.execute("""ALTER TABLE note_properties ADD CONSTRAINT note_properties_workspace_id_note_id_fkey
                FOREIGN KEY(note_id) REFERENCES notes(id) ON DELETE CASCADE""")
            row = c.execute(
                """SELECT convalidated FROM pg_constraint
                   WHERE conrelid='note_properties'::regclass
                     AND conname='note_properties_workspace_id_note_id_fkey'"""
            ).fetchone()
            self.assertTrue(row['convalidated'])
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round4_v42_rejects_missing_note_properties_fk(self):
        with self.db() as c:
            c.execute('ALTER TABLE note_properties DROP CONSTRAINT note_properties_workspace_id_note_id_fkey')
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round4_v42_rejects_missing_item_note_fk(self):
        with self.db() as c:
            c.execute('ALTER TABLE collection_items DROP CONSTRAINT collection_items_note_workspace_fkey')
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round4_v42_rejects_unexpected_extra_note_fk(self):
        with self.db() as c:
            c.execute("""ALTER TABLE collection_items ADD CONSTRAINT collection_items_note_extra_fkey
                FOREIGN KEY(note_id) REFERENCES notes(id)""")
        message = self._expect_migration_rejected('rejected target catalog shape')
        self.assertIn('fk=0, extra_fk=', message)
        self.assertNotIn('fk=0, extra_fk=0', message)

    def test_round4_v42_rejects_rev_default_zero(self):
        for table in ('collection_items', 'note_properties'):
            with self.subTest(table=table):
                with self.db() as c:
                    c.execute(f'ALTER TABLE {table} ALTER COLUMN rev SET DEFAULT 0')
                self._expect_migration_rejected('rejected target column shape')
                with self.db() as c:
                    c.execute(f'ALTER TABLE {table} ALTER COLUMN rev SET DEFAULT 1')

    def test_round4_v42_rejects_true_checks(self):
        for table, cname in (
            ('note_properties', 'note_properties_rev_check'),
            ('collection_items', 'collection_items_rev_check'),
        ):
            with self.subTest(table=table):
                with self.db() as c:
                    c.execute(f'ALTER TABLE {table} DROP CONSTRAINT {cname}')
                    c.execute(f'ALTER TABLE {table} ADD CONSTRAINT {cname} CHECK(true)')
                message = self._expect_migration_rejected('rejected target catalog shape')
                self.assertIn('check=1', message)
                with self.db() as c:
                    c.execute(f'ALTER TABLE {table} DROP CONSTRAINT {cname}')
                    c.execute(f'ALTER TABLE {table} ADD CONSTRAINT {cname} CHECK(rev > 0)')

    def test_round4_v42_rejects_broken_triggers(self):
        with self.subTest(case='wrong_transition_aliases'):
            with self.db() as c:
                c.execute('DROP TRIGGER linked_collection_invalidation ON notes')
                c.execute("""CREATE TRIGGER linked_collection_invalidation AFTER UPDATE ON notes
                    REFERENCING OLD TABLE AS previous_rows NEW TABLE AS next_rows
                    FOR EACH STATEMENT EXECUTE FUNCTION invalidate_linked_collection_views()""")
            message = self._expect_migration_rejected('rejected target catalog shape')
            self.assertIn('trigger=0, function=1', message)
            with self.db() as c:
                c.execute('DROP TRIGGER linked_collection_invalidation ON notes')
                c.execute("""CREATE TRIGGER linked_collection_invalidation AFTER UPDATE ON notes
                    REFERENCING OLD TABLE AS old_notes NEW TABLE AS new_notes
                    FOR EACH STATEMENT EXECUTE FUNCTION invalidate_linked_collection_views()""")
            with self.db() as c:
                migrate(c)
        with self.subTest(case='replica_only_invalidation'):
            with self.db() as c:
                c.execute('ALTER TABLE notes ENABLE REPLICA TRIGGER linked_collection_invalidation')
            message = self._expect_migration_rejected('rejected target catalog shape')
            self.assertIn('trigger=0, function=1', message)
            with self.db() as c:
                c.execute('ALTER TABLE notes ENABLE TRIGGER linked_collection_invalidation')
            with self.db() as c:
                migrate(c)
        with self.subTest(case='disabled_fence'):
            with self.db() as c:
                c.execute('ALTER TABLE notes DISABLE TRIGGER collaboration_write_fence')
            message = self._expect_migration_rejected('rejected target catalog shape')
            self.assertIn('fence_trigger=0', message)
            with self.db() as c:
                c.execute('ALTER TABLE notes ENABLE TRIGGER collaboration_write_fence')
            with self.db() as c:
                migrate(c)
        with self.subTest(case='wrong_invalidation_function_oid'):
            with self.db() as c:
                c.execute('DROP TRIGGER linked_collection_invalidation ON notes')
                c.execute("""CREATE TRIGGER linked_collection_invalidation AFTER UPDATE ON notes
                    REFERENCING OLD TABLE AS old_notes NEW TABLE AS new_notes
                    FOR EACH STATEMENT EXECUTE FUNCTION collaboration_write_fence()""")
            message = self._expect_migration_rejected('rejected target catalog shape')
            self.assertIn('trigger=0, function=1', message)
            with self.db() as c:
                c.execute('DROP TRIGGER linked_collection_invalidation ON notes')
                c.execute("""CREATE TRIGGER linked_collection_invalidation AFTER UPDATE ON notes
                    REFERENCING OLD TABLE AS old_notes NEW TABLE AS new_notes
                    FOR EACH STATEMENT EXECUTE FUNCTION invalidate_linked_collection_views()""")
            with self.db() as c:
                migrate(c)

    def _replace_fence(self, c, columns='title,body,rev,deleted', when=None):
        c.execute('DROP TRIGGER collaboration_write_fence ON notes')
        clause = f' WHEN ({when})' if when is not None else ''
        c.execute(f"""CREATE TRIGGER collaboration_write_fence BEFORE UPDATE OF {columns} ON notes
            FOR EACH ROW{clause} EXECUTE FUNCTION collaboration_write_fence()""")

    def _restore_fence(self, c):
        self._replace_fence(c)

    def _restore_old_invalidation(self, c):
        c.execute('DROP TRIGGER IF EXISTS linked_database_invalidation ON notes')
        c.execute("""CREATE TRIGGER linked_database_invalidation AFTER UPDATE ON notes
            REFERENCING OLD TABLE AS old_notes NEW TABLE AS new_notes
            FOR EACH STATEMENT EXECUTE FUNCTION invalidate_linked_database_views()""")

    def _restore_collection_invalidation(self, c):
        c.execute('DROP TRIGGER IF EXISTS linked_collection_invalidation ON notes')
        c.execute("""CREATE TRIGGER linked_collection_invalidation AFTER UPDATE ON notes
            REFERENCING OLD TABLE AS old_notes NEW TABLE AS new_notes
            FOR EACH STATEMENT EXECUTE FUNCTION invalidate_linked_collection_views()""")

    def _assert_fence_blocks_title(self, note_id):
        with self.assertRaises(Exception) as err:
            with self.db() as c:
                c.execute(
                    """INSERT INTO collaboration_documents(note_id,workspace_id,epoch,seed_rev,checkpoint,
                       checkpoint_hash,materialized_rev) VALUES(%s,%s,gen_random_uuid(),1,'','x',1)""",
                    (note_id, DEFAULT),
                )
                c.execute("UPDATE notes SET title='Blocked' WHERE id=%s", (note_id,))
        self.assertIn('collaboration_required', str(err.exception))

    def _make_linked_collection(self, note_id):
        cid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO collections(id,workspace_id,name) VALUES(%s,%s,'Control')", (cid, DEFAULT))
            c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title)
                   VALUES(%s,%s,%s,%s,'Item')""",
                (str(uuid.uuid4()), cid, DEFAULT, note_id),
            )
        return cid

    def _assert_icon_bumps_collection(self, note_id, collection_id, icon):
        with self.db() as c:
            before = int(c.execute('SELECT content_rev FROM collections WHERE id=%s', (collection_id,)).fetchone()['content_rev'])
        with self.db() as c:
            c.execute("UPDATE notes SET icon=%s WHERE id=%s", (icon, note_id))
        with self.db() as c:
            after = int(c.execute('SELECT content_rev FROM collections WHERE id=%s', (collection_id,)).fetchone()['content_rev'])
        self.assertEqual(after, before + 1)

    def test_round5_v41_rejects_creator_cascade_with_nonempty_creator_and_control(self):
        creator = str(uuid.uuid4())
        with self.db() as c:
            seeded = self._seed_v41(c)
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'collection-creator')", (creator,))
            c.execute("UPDATE workspace_databases SET created_by=%s WHERE id=%s", (creator, seeded['wide']))
            c.execute('ALTER TABLE workspace_databases DROP CONSTRAINT workspace_databases_created_by_fkey')
            c.execute("""ALTER TABLE workspace_databases ADD CONSTRAINT workspace_databases_created_by_fkey
                FOREIGN KEY(created_by) REFERENCES app_users(id) ON DELETE CASCADE""")
            self.assertTrue(c.execute(
                """SELECT convalidated FROM pg_constraint
                   WHERE conrelid='workspace_databases'::regclass
                     AND conname='workspace_databases_created_by_fkey'"""
            ).fetchone()['convalidated'])
        self._expect_migration_rejected('fk=1, extra_fk=0')
        with self.db() as c:
            c.execute('ALTER TABLE workspace_databases DROP CONSTRAINT workspace_databases_created_by_fkey')
            c.execute("""ALTER TABLE workspace_databases ADD CONSTRAINT workspace_databases_created_by_fkey
                FOREIGN KEY(created_by) REFERENCES app_users(id)""")
        with self.db() as c:
            migrate(c)
        with self.assertRaises(psycopg.errors.ForeignKeyViolation) as err:
            with self.db() as c:
                c.execute('DELETE FROM app_users WHERE id=%s', (creator,))
        self.assertIn('collections_created_by_fkey', str(err.exception))

    def test_round5_v42_rejects_creator_cascade_with_nonempty_creator_and_control(self):
        creator = str(uuid.uuid4())
        with self.db() as c:
            seeded = self._seed_v41(c)
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'collection-creator')", (creator,))
            c.execute("UPDATE workspace_databases SET created_by=%s WHERE id=%s", (creator, seeded['wide']))
        with self.db() as c:
            migrate(c)
        with self.db() as c:
            c.execute('ALTER TABLE collections DROP CONSTRAINT collections_created_by_fkey')
            c.execute("""ALTER TABLE collections ADD CONSTRAINT collections_created_by_fkey
                FOREIGN KEY(created_by) REFERENCES app_users(id) ON DELETE CASCADE""")
            self.assertTrue(c.execute(
                """SELECT convalidated FROM pg_constraint
                   WHERE conrelid='collections'::regclass AND conname='collections_created_by_fkey'"""
            ).fetchone()['convalidated'])
        self._expect_migration_rejected('fk=1, extra_fk=0')
        with self.db() as c:
            c.execute('ALTER TABLE collections DROP CONSTRAINT collections_created_by_fkey')
            c.execute("""ALTER TABLE collections ADD CONSTRAINT collections_created_by_fkey
                FOREIGN KEY(created_by) REFERENCES app_users(id)""")
        with self.assertRaises(psycopg.errors.ForeignKeyViolation) as err:
            with self.db() as c:
                c.execute('DELETE FROM app_users WHERE id=%s', (creator,))
        self.assertIn('collections_created_by_fkey', str(err.exception))

    def test_round5_v41_rejects_wrong_column_workspace_fk(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('ALTER TABLE workspace_databases DROP CONSTRAINT workspace_databases_workspace_id_fkey')
            c.execute("""ALTER TABLE workspace_databases ADD CONSTRAINT workspace_databases_workspace_id_fkey
                FOREIGN KEY(created_by) REFERENCES workspaces(id) ON DELETE CASCADE""")
            self.assertTrue(c.execute(
                """SELECT convalidated FROM pg_constraint
                   WHERE conrelid='workspace_databases'::regclass
                     AND conname='workspace_databases_workspace_id_fkey'"""
            ).fetchone()['convalidated'])
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round5_v42_rejects_wrong_column_workspace_fk(self):
        with self.db() as c:
            c.execute('ALTER TABLE collections DROP CONSTRAINT collections_workspace_id_fkey')
            c.execute("""ALTER TABLE collections ADD CONSTRAINT collections_workspace_id_fkey
                FOREIGN KEY(created_by) REFERENCES workspaces(id) ON DELETE CASCADE""")
            self.assertTrue(c.execute(
                """SELECT convalidated FROM pg_constraint
                   WHERE conrelid='collections'::regclass AND conname='collections_workspace_id_fkey'"""
            ).fetchone()['convalidated'])
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round5_v41_rejects_deferrable_definition_workspace_fk(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('ALTER TABLE workspace_property_definitions DROP CONSTRAINT workspace_property_definitions_workspace_id_fkey')
            c.execute("""ALTER TABLE workspace_property_definitions
                ADD CONSTRAINT workspace_property_definitions_workspace_id_fkey
                FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED""")
            row = c.execute(
                """SELECT convalidated, condeferrable FROM pg_constraint
                   WHERE conrelid='workspace_property_definitions'::regclass
                     AND conname='workspace_property_definitions_workspace_id_fkey'"""
            ).fetchone()
            self.assertTrue(row['convalidated'])
            self.assertTrue(row['condeferrable'])
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round5_v42_rejects_deferrable_definition_workspace_fk(self):
        with self.db() as c:
            c.execute('ALTER TABLE property_definitions DROP CONSTRAINT property_definitions_workspace_id_fkey')
            c.execute("""ALTER TABLE property_definitions
                ADD CONSTRAINT property_definitions_workspace_id_fkey
                FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED""")
            row = c.execute(
                """SELECT convalidated, condeferrable FROM pg_constraint
                   WHERE conrelid='property_definitions'::regclass
                     AND conname='property_definitions_workspace_id_fkey'"""
            ).fetchone()
            self.assertTrue(row['convalidated'])
            self.assertTrue(row['condeferrable'])
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round5_v41_and_v42_reject_missing_note_properties_workspace_fk(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('ALTER TABLE note_properties DROP CONSTRAINT note_properties_workspace_id_fkey')
        self._expect_migration_rejected('fk=1, extra_fk=0')
        with self.db() as c:
            c.execute("""ALTER TABLE note_properties ADD CONSTRAINT note_properties_workspace_id_fkey
                FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE""")
        with self.db() as c:
            migrate(c)
        with self.db() as c:
            c.execute('ALTER TABLE note_properties DROP CONSTRAINT note_properties_workspace_id_fkey')
        self._expect_migration_rejected('fk=1, extra_fk=0')

    def test_round5_v41_rejects_missing_workspace_creator_definition_fks(self):
        with self.db() as c:
            self._seed_v41(c)
        cases = [
            ('workspace_databases_workspace_id_fkey',
             """ALTER TABLE workspace_databases ADD CONSTRAINT workspace_databases_workspace_id_fkey
                FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE"""),
            ('workspace_databases_created_by_fkey',
             """ALTER TABLE workspace_databases ADD CONSTRAINT workspace_databases_created_by_fkey
                FOREIGN KEY(created_by) REFERENCES app_users(id)"""),
            ('workspace_property_definitions_workspace_id_fkey',
             """ALTER TABLE workspace_property_definitions
                ADD CONSTRAINT workspace_property_definitions_workspace_id_fkey
                FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE"""),
        ]
        for cname, restore_ddl in cases:
            with self.subTest(case=cname):
                table = ('workspace_property_definitions' if cname.startswith('workspace_property_definitions')
                         else 'workspace_databases')
                with self.db() as c:
                    c.execute(f"ALTER TABLE {table} DROP CONSTRAINT {cname}")
                self._expect_migration_rejected('fk=1, extra_fk=0')
                with self.db() as c:
                    c.execute(restore_ddl)

    def test_round5_v42_rejects_missing_workspace_creator_definition_fks(self):
        cases = [
            ('collections_workspace_id_fkey',
             """ALTER TABLE collections ADD CONSTRAINT collections_workspace_id_fkey
                FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE"""),
            ('collections_created_by_fkey',
             """ALTER TABLE collections ADD CONSTRAINT collections_created_by_fkey
                FOREIGN KEY(created_by) REFERENCES app_users(id)"""),
            ('property_definitions_workspace_id_fkey',
             """ALTER TABLE property_definitions ADD CONSTRAINT property_definitions_workspace_id_fkey
                FOREIGN KEY(workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE"""),
        ]
        for cname, restore_ddl in cases:
            with self.subTest(case=cname):
                table = ('property_definitions' if cname.startswith('property_definitions')
                         else 'collections')
                with self.db() as c:
                    c.execute(f'ALTER TABLE {table} DROP CONSTRAINT {cname}')
                self._expect_migration_rejected('fk=1, extra_fk=0')
                with self.db() as c:
                    c.execute(restore_ddl)

    def test_round5_v41_rejects_malformed_fence_and_blocks_title(self):
        with self.db() as c:
            seeded = self._seed_v41(c)
        for columns, when in (('body', None), ('title,body,rev,deleted', 'false')):
            with self.subTest(columns=columns, when=when):
                with self.db() as c:
                    self._replace_fence(c, columns, when)
                message = self._expect_migration_rejected('rejected trigger shape')
                self.assertIn('fence_trigger=0, fence_function=1', message)
                with self.db() as c:
                    self._restore_fence(c)
        with self.db() as c:
            migrate(c)
        self._assert_fence_blocks_title(seeded['linked'])

    def test_round5_v41_rejects_old_invalidation_when_clause(self):
        with self.db() as c:
            self._seed_v41(c)
            c.execute('DROP TRIGGER linked_database_invalidation ON notes')
            c.execute("""CREATE TRIGGER linked_database_invalidation AFTER UPDATE ON notes
                REFERENCING OLD TABLE AS old_notes NEW TABLE AS new_notes
                FOR EACH STATEMENT WHEN (false) EXECUTE FUNCTION invalidate_linked_database_views()""")
        message = self._expect_migration_rejected('rejected trigger shape')
        self.assertIn('old_trigger=0, old_function=1', message)
        with self.db() as c:
            self._restore_old_invalidation(c)
        with self.db() as c:
            migrate(c)

    def test_round5_v42_rejects_malformed_fence_and_blocks_title(self):
        note = self.make_note('Fence control')
        for columns, when in (('body', None), ('title,body,rev,deleted', 'false')):
            with self.subTest(columns=columns, when=when):
                with self.db() as c:
                    self._replace_fence(c, columns, when)
                message = self._expect_migration_rejected('rejected target catalog shape')
                self.assertIn('fence_trigger=0, fence_function=1', message)
                with self.db() as c:
                    self._restore_fence(c)
        self._assert_fence_blocks_title(note)

    def test_round5_v42_rejects_invalidation_when_clause_and_control(self):
        note = self.make_note('Invalidation control')
        collection_id = self._make_linked_collection(note)
        self._assert_icon_bumps_collection(note, collection_id, 'i:lock')
        with self.db() as c:
            c.execute('DROP TRIGGER linked_collection_invalidation ON notes')
            c.execute("""CREATE TRIGGER linked_collection_invalidation AFTER UPDATE ON notes
                REFERENCING OLD TABLE AS old_notes NEW TABLE AS new_notes
                FOR EACH STATEMENT WHEN (false) EXECUTE FUNCTION invalidate_linked_collection_views()""")
        message = self._expect_migration_rejected('rejected target catalog shape')
        self.assertIn('trigger=0, function=1', message)
        with self.db() as c:
            self._restore_collection_invalidation(c)
        self._assert_icon_bumps_collection(note, collection_id, 'i:spark')


if __name__ == '__main__':
    unittest.main()
