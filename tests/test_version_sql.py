"""Disposable PostgreSQL history tests. Immutable storage is an in-memory byte map."""
import asyncio
import io
import os
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import psycopg
from fastapi import HTTPException, UploadFile
from fastapi.testclient import TestClient

from app import access, collaboration_store, store, version_api, workspace_api, trash_api
from app.access import AccessScope
from app.domain.access import Principal
from app.migrations import migrate
from app.workspace_migration import DEFAULT, OWNER
from test_knowledge_sql import _KnowledgeDatabaseFixture


def ack(rev):
    return {'expected_rev': rev, 'confirm_current_access': True}


class VersionSQL(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        with patch.dict(os.environ, ORIGIN='https://example.invalid'):
            from app import main
        self.main = main
        for mod in (main, workspace_api, trash_api, version_api):
            self.patches.enter_context(patch.object(mod, 'db', self.db))
        self.routes = {r.name: r.endpoint for r in main.app.routes if hasattr(r, 'endpoint')}
        self.owner = {'scope': self.scope}
        self.storage = self.patches.enter_context(patch.object(version_api, 's3')).return_value
        self.storage.get_object.side_effect = self.read
        self.uid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO app_users(id,username) VALUES(%s,'sample')", (self.uid,))

    def read(self, Bucket, Key):
        self.assertEqual(Bucket, 'wiki')
        data = self.objects[Key]
        return {'ContentLength': len(data), 'Body': io.BytesIO(data)}

    def restore(self, source=1, expected=2):
        return self.routes['restore_version'](self.nid, source, ack(expected), self.owner)

    def conflict(self, code, *args):
        with self.assertRaises(HTTPException) as error:
            self.restore(*args)
        self.assertEqual((error.exception.status_code, error.exception.detail), (409, code))

    def test_upgrade_legacy_and_cursor(self):
        with self.db() as c:
            c.execute('DROP TABLE version_metadata')
            c.execute('DELETE FROM schema_migrations WHERE version=23')
            c.execute('INSERT INTO versions VALUES(%s,2,%s,%s,false)', (self.nid, 'Old', next(iter(self.objects))))
            c.execute('UPDATE notes SET rev=2 WHERE id=%s', (self.nid,))
            migrate(c)
            migrate(c)
            self.assertEqual(c.execute('SELECT count(*) AS v FROM schema_migrations WHERE version=23').fetchone()['v'], 1)
        page = self.routes['list_versions'](self.nid, 1, None, self.owner)
        self.assertEqual(page['next_before_rev'], 2)
        store.save('New', 'text', self.nid, 2, scope=self.scope)
        last = self.routes['list_versions'](self.nid, 1, 2, self.owner)
        self.assertIsNone(last['next_before_rev'])
        self.assertEqual(last['items'], [dict(rev=1, title='Synthetic', deleted=False,
                                             created_at=None, actor_name=None)])
        self.storage.get_object.assert_not_called()

    def test_metadata_and_trash(self):
        internal = store.save('Internal', 'body')
        copy = self.main.duplicate_note(self.nid, {}, self.owner)['id']
        file = UploadFile(filename='Imported.md', file=io.BytesIO(b'body'))
        imported = asyncio.run(self.main.import_notes(file, self.owner))['created'][0]
        self.main.delete(self.nid, {'rev': 1}, self.owner)
        self.assert_denied(self.owner, 404)
        self.routes['restore'](self.nid, {'expected_rev': 2}, self.owner)
        self.conflict('version_tombstone', 2, 3)
        with self.assertRaises(HTTPException) as err:
            self.routes['get_version'](self.nid, 2, self.owner)
        self.assertEqual(err.exception.detail, 'version_tombstone')
        detail = self.routes['get_version'](self.nid, 3, self.owner)
        self.assertEqual(detail['body'].encode(), next(iter(self.objects.values())))
        self.assertNotIn('object_key', detail)
        with self.db() as c:
            rows = c.execute('SELECT * FROM version_metadata').fetchall()
            self.assertEqual(len(rows), 6)
            self.assertEqual({str(r['note_id']) for r in rows}, {self.nid, copy, internal, imported})
            for row in rows:
                self.assertIsNotNone(row['created_at'])
                self.assertEqual(str(row['actor_id']), 'None' if str(row['note_id']) == internal else OWNER)

    def assert_denied(self, row, status):
        for name, args in [('list_versions', (50, None)), ('get_version', (1,)),
                           ('restore_version', (1, ack(2)))]:
            with self.assertRaises(HTTPException) as error:
                self.routes[name](self.nid, *args, row)
            self.assertEqual(error.exception.status_code, status)
        self.storage.get_object.assert_not_called()

    def test_roles(self):
        wid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces VALUES(%s,'Other')", (wid,))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner'),(%s,%s,'viewer')",
                      (wid, self.uid, DEFAULT, self.uid))
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (self.nid, self.uid, OWNER))
        other = {'scope': AccessScope(Principal(self.uid, DEFAULT))}
        self.assert_denied(other, 403)
        with self.db() as c:
            c.execute("UPDATE workspace_members SET role='editor' WHERE workspace_id=%s AND user_id=%s",
                      (DEFAULT, self.uid))
            c.execute("UPDATE note_shares SET role='editor' WHERE user_id=%s", (self.uid,))
        self.assert_denied(other, 403)
        self.assert_denied({'scope': AccessScope(Principal(self.uid, wid))}, 404)
        self.assert_denied({'scope': AccessScope(Principal(OWNER, DEFAULT, str(uuid.uuid4())))}, 403)

    def test_conflicts_and_restore(self):
        original = next(iter(self.objects.values()))
        store.save('Renamed', 'new', self.nid, 1, scope=self.scope)
        self.conflict('version_current', 2)
        self.conflict('version_stale', 1, 1)
        twin = store.save('Synthetic', 'duplicate', scope=self.scope)
        self.conflict('version_title_conflict')
        store.save('Other', 'duplicate', twin, 1, scope=self.scope)
        with self.db() as c:
            c.execute("UPDATE notes SET restricted=true,icon='i:note',parent_id=%s WHERE id=%s", (twin, self.nid))
            c.execute("INSERT INTO note_grants VALUES(%s,'user',%s)", (self.nid, OWNER))
            c.execute("INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                      (self.nid, self.uid, OWNER))
            c.execute("""INSERT INTO share_links(id,token,scope_type,workspace_id,note_id,access_mode,role,created_by)
                         VALUES(gen_random_uuid(),%s,'note',%s,%s,'public_read','viewer',%s)""",
                      (uuid.uuid4().hex, DEFAULT, self.nid, OWNER))
        self.assertEqual(self.restore(), {'id': self.nid, 'rev': 3, 'restored_from': 1})
        self.conflict('version_stale')
        with self.db() as c:
            note = c.execute('SELECT * FROM notes WHERE id=%s', (self.nid,)).fetchone()
            self.assertEqual((note['body'].encode(), note['title'], str(note['parent_id']), note['icon'],
                              note['restricted']), (original, 'Synthetic', twin, 'i:note', True))
            for table in ('note_grants', 'note_shares', 'share_links'):
                self.assertTrue(c.execute('SELECT 1 FROM '+table+' WHERE note_id=%s', (self.nid,)).fetchone())
            self.assertFalse(c.execute('SELECT revoked FROM share_links').fetchone()['revoked'])
            versions = c.execute('SELECT * FROM versions JOIN version_metadata USING(note_id,rev) '
                                 'WHERE note_id=%s ORDER BY rev', (self.nid,)).fetchall()
            self.assertEqual(len({r['object_key'] for r in versions}), 3)
            self.assertEqual(self.objects[versions[-1]['object_key']], original)
            self.assertEqual(str(versions[-1]['actor_id']), OWNER)
            self.assertEqual(c.execute('SELECT wanted,attempts FROM jobs WHERE note_id=%s',
                                       (self.nid,)).fetchone(), {'wanted': 3, 'attempts': 0})

    def test_two_restores(self):
        store.save('Changed', 'new', self.nid, 1, scope=self.scope)
        barrier = threading.Barrier(2, timeout=5)

        def read(**kwargs):
            barrier.wait()
            return self.read(**kwargs)

        def attempt():
            try:
                return self.restore()['rev']
            except HTTPException as exc:
                return exc.detail

        self.storage.get_object.side_effect = read
        with ThreadPoolExecutor(2) as pool:
            results = [pool.submit(attempt) for _ in range(2)]
            self.assertCountEqual([future.result(timeout=10) for future in results], [3, 'version_stale'])
        self.assertEqual(len(self.objects), 3)

    def test_source_changed_during_get(self):
        store.save('Changed', 'new', self.nid, 1, scope=self.scope)

        def read(**kwargs):
            with self.db() as c:
                c.execute("UPDATE versions SET title='Different' WHERE rev=1")
            return self.read(**kwargs)

        self.storage.get_object.side_effect = read
        self.conflict('version_source_changed')
        self.assertEqual(len(self.objects), 2)

    def test_write_failure_and_metadata_rollback(self):
        store.save('Changed', 'new', self.nid, 1, scope=self.scope)
        with patch.object(store.s3.return_value, 'put_object', side_effect=OSError('private')):
            with self.assertRaises(HTTPException) as err:
                self.restore()
            self.assertEqual(err.exception.detail, 'version_storage_unavailable')
        with self.db() as c:
            c.execute('ALTER TABLE version_metadata ADD CHECK(rev < 3)')
        with self.assertRaises(psycopg.errors.CheckViolation):
            self.restore()
        with self.db() as c:
            self.assertEqual(c.execute('SELECT rev FROM notes').fetchone()['rev'], 2)
            self.assertEqual(c.execute('SELECT max(rev) AS r FROM versions').fetchone()['r'], 2)
            self.assertEqual(c.execute('SELECT wanted FROM jobs').fetchone()['wanted'], 2)

    def test_collaboration_materialization(self):
        epoch = str(uuid.uuid4())
        with self.db() as c:
            c.execute("""INSERT INTO collaboration_documents(note_id,workspace_id,epoch,seed_rev,checkpoint,
                         checkpoint_hash,materialized_rev) VALUES(%s,%s,%s,1,'','fixture',1)""",
                      (self.nid, DEFAULT, epoch))
        with patch.object(collaboration_store, 'transaction', side_effect=lambda *args: self.db()), \
                patch.object(collaboration_store, 'admission'), patch.object(collaboration_store, 'authorize'), \
                patch.object(collaboration_store, 'materialize', return_value={'body': 'edited', 'title': 'Live'}):
            collaboration_store.append(self.scope, self.nid, epoch, None, str(uuid.uuid4()), b'fixture')
        self.conflict('version_collaboration')
        self.assertTrue(self.routes['list_versions'](self.nid, row=self.owner)['collaborative'])
        self.assertEqual(self.routes['get_version'](self.nid, 2, self.owner)['body'], 'edited')
        with self.db() as c:
            self.assertEqual(str(c.execute('SELECT actor_id FROM version_metadata WHERE rev=2').fetchone()['actor_id']), OWNER)

    def test_http_guards_and_boundary(self):
        base = f'/api/notes/{self.nid}/versions'
        store.save('New', 'new', self.nid, 1, scope=self.scope)
        with self.db() as c:
            c.execute("INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,'csrf',now()+interval '1 hour',%s)",
                      (self.main.digest('fixture'), OWNER))
        with patch.object(access, 'db', lambda: self.db().connection):
            client = TestClient(self.main.app, base_url=self.main.ORIGIN)
            self.addCleanup(client.close)
            self.assertEqual(client.get(base).status_code, 401)
            client.cookies.set('__Host-wiki', 'fixture')
            for headers in ({}, {'Origin': self.main.ORIGIN}, {'Origin': 'https://other.invalid', 'X-CSRF': 'csrf'}):
                self.assertEqual(client.post(base+'/1/restore', headers=headers, json=ack(2)).status_code, 403)
            self.assertIn('no-store', client.get(base).headers['cache-control'])
            response = client.post(base+'/1/restore', headers={'Origin': self.main.ORIGIN, 'X-CSRF': 'csrf'}, json=ack(2))
            self.assertEqual(response.status_code, 200)

            def invalidate(**kwargs):
                with self.db() as c:
                    c.execute("UPDATE notes SET title='Policy change' WHERE id=%s", (self.nid,))
                return self.read(**kwargs)

            self.storage.get_object.side_effect = invalidate
            rejected = client.get(base+'/1')
            self.assertEqual(rejected.status_code, 409)
            self.assertNotIn('First', rejected.text)

    def test_owner_removed_between_preflight_and_write(self):
        store.save('Changed', 'new', self.nid, 1, scope=self.scope)
        with self.db() as c:
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'owner')", (DEFAULT, self.uid))

        def leave(**kwargs):
            with self.db() as c:
                c.execute('DELETE FROM workspace_members WHERE user_id=%s', (self.uid,))
            return self.read(**kwargs)

        self.storage.get_object.side_effect = leave
        with self.assertRaises(HTTPException) as error:
            self.routes['restore_version'](self.nid, 1, ack(2), {'scope': AccessScope(Principal(self.uid, DEFAULT))})
        self.assertEqual(error.exception.status_code, 403)
        self.assertEqual(len(self.objects), 2)

    def test_history_for_accepted_uuid_spellings(self):
        # The update route accepts equivalent UUID path spellings. Each written
        # key must remain readable via the canonical UUID returned to clients.
        for rev, spelling in enumerate((self.nid.upper(), self.nid.replace('-', '')), 2):
            with self.subTest(rev=rev):
                self.main.update(spelling, {'rev': rev-1, 'body': 'edited', 'title': 'Page'}, self.owner)
                detail = self.routes['get_version'](self.nid, rev, self.owner)
                self.assertEqual(detail['body'], 'edited')
