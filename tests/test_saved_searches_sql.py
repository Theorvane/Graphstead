"""Disposable PostgreSQL coverage for private saved searches (migration 45)."""
import asyncio
import hashlib
import json
import os
import unittest
import uuid
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import access, read_service, saved_searches_api, workspace_api
from app.infra import embedding_provider as provider
from app.workspace_migration import DEFAULT, OWNER
try:
    from test_knowledge_sql import _KnowledgeDatabaseFixture
except ModuleNotFoundError:
    from tests.test_knowledge_sql import _KnowledgeDatabaseFixture


def _load_main():
    with patch.dict(os.environ, {'ORIGIN': 'https://example.invalid'}):
        from app import main as main_mod
    return main_mod


class SavedSearchSQL(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        self.main = _load_main()
        self.origin = self.main.ORIGIN
        self.patches.enter_context(patch.object(access, 'db', lambda: self.db().connection))
        for module in (self.main, saved_searches_api, workspace_api):
            self.patches.enter_context(patch.object(module, 'db', self.db))
        self.member_id = str(uuid.uuid4())
        self.other_member_id = str(uuid.uuid4())
        self.foreign_uid = str(uuid.uuid4())
        self.outsider_id = str(uuid.uuid4())
        self.foreign_wid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                'INSERT INTO app_users(id,username) VALUES(%s,%s),(%s,%s),(%s,%s),(%s,%s)',
                (self.member_id, 'saved-member', self.other_member_id, 'saved-other',
                 self.foreign_uid, 'saved-foreign', self.outsider_id, 'saved-outsider'),
            )
            c.execute("INSERT INTO workspaces(id,name) VALUES(%s,'Other saved workspace')", (self.foreign_wid,))
            c.execute(
                'INSERT INTO workspace_members VALUES'
                '(%s,%s,%s),(%s,%s,%s),(%s,%s,%s)',
                (DEFAULT, self.member_id, 'editor',
                 DEFAULT, self.other_member_id, 'viewer',
                 self.foreign_wid, self.foreign_uid, 'owner'),
            )
        self.sessions = {}
        for uid in (OWNER, self.member_id, self.other_member_id, self.foreign_uid, self.outsider_id):
            token = f'tok-{uuid.uuid4().hex}'
            csrf = f'csrf-{uuid.uuid4().hex}'
            with self.db() as c:
                c.execute(
                    'INSERT INTO sessions(token,csrf,expires,user_id) '
                    "VALUES(%s,%s,now()+interval '1 day',%s)",
                    (hashlib.sha256(token.encode()).hexdigest(), csrf, uid),
                )
            self.sessions[uid] = (token, csrf)

    def client(self, uid=OWNER, workspace=DEFAULT, csrf=True):
        token, csrf_token = self.sessions[uid]
        headers = {'X-Workspace-Id': workspace}
        if csrf:
            headers.update({'Origin': self.origin, 'X-CSRF': csrf_token})
        client = TestClient(self.main.app, base_url=self.origin)
        self.addCleanup(client.close)
        client.cookies.set('__Host-wiki', token)
        client.headers.update(headers)
        return client

    def create_search(self, client, *, name='Saved Korean query', query_text='토끼',
                      mode='keyword', filters=None, **extra):
        body = {'name': name, 'query_text': query_text, 'mode': mode}
        if filters is not None:
            body['filters'] = filters
        body.update(extra)
        return client.post('/api/saved-searches', json=body)

    def make_note(self, title, body='토끼 synthetic body', *, workspace_id=DEFAULT,
                  parent_id=None, source='local-wiki', updated='2026-12-20T00:00:00Z',
                  restricted=False, deleted=False):
        nid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                'INSERT INTO notes(id,workspace_id,title,body,parent_id,source_id,'
                'updated,restricted,deleted) VALUES(%s,%s,%s,%s,%s,%s,%s::timestamptz,%s,%s)',
                (nid, workspace_id, title, body, parent_id, source, updated,
                 restricted, deleted),
            )
        return nid

    def make_collection(self, name='Saved Collection', workspace_id=DEFAULT):
        cid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                'INSERT INTO collections(id,workspace_id,name) VALUES(%s,%s,%s)',
                (cid, workspace_id, name),
            )
        return cid

    def add_collection_item(self, collection_id, note_id, workspace_id=DEFAULT):
        with self.db() as c:
            c.execute(
                'INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title) '
                'VALUES(%s,%s,%s,%s,%s)',
                (str(uuid.uuid4()), collection_id, workspace_id, note_id, 'item'),
            )

    # ---- migration ----------------------------------------------------
    def test_migration_45_fresh_upgrade_replay_and_failure_rollback(self):
        with self.db() as c:
            versions = [r['version'] for r in c.execute(
                'SELECT version FROM schema_migrations ORDER BY version'
            )]
            self.assertEqual(versions.count(45), 1)
            self.assertEqual(versions.count(44), 1)
            cols = {r['attname'] for r in c.execute(
                "SELECT attname FROM pg_attribute WHERE attrelid='saved_searches'::regclass "
                'AND attnum>0'
            )}
            self.assertEqual(cols, {
                'workspace_id', 'id', 'owner_user_id', 'name', 'query_text', 'mode',
                'filters', 'version', 'created_at', 'updated_at',
            })
            idx = {r['relname'] for r in c.execute(
                'SELECT relname FROM pg_class WHERE relnamespace=current_schema()::regnamespace '
                "AND relkind='i'"
            )}
            self.assertIn('saved_searches_owner_order', idx)
            indexdef = c.execute(
                "SELECT pg_get_indexdef('saved_searches_owner_order'::regclass) AS d"
            ).fetchone()['d']
            self.assertIn('(workspace_id, owner_user_id, updated_at DESC)', indexdef)
            constraints = {
                r['conname']: r['contype'] for r in c.execute(
                    "SELECT conname, contype FROM pg_constraint "
                    "WHERE conrelid='saved_searches'::regclass"
                )
            }
            self.assertEqual(constraints.get('saved_searches_pkey'), 'p')
            self.assertEqual(constraints.get('saved_searches_workspace_id_fkey'), 'f')
            self.assertEqual(constraints.get('saved_searches_owner_user_id_fkey'), 'f')
            self.assertNotIn('hits', cols)
            self.assertNotIn('title', cols)
            self.assertNotIn('count', cols)
            with self.assertRaises(Exception):
                c.execute(
                    'INSERT INTO saved_searches(workspace_id,id,owner_user_id,name,query_text,'
                    'mode,filters) VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb)',
                    (DEFAULT, str(uuid.uuid4()), OWNER, 'Invalid keys', '토', 'keyword',
                     json.dumps({'database_id': str(uuid.uuid4())})),
                )
            c.connection.rollback()
            notes_before = c.execute('SELECT id,title,body,rev FROM notes ORDER BY id').fetchall()
            members_before = c.execute(
                'SELECT workspace_id,user_id,role FROM workspace_members ORDER BY user_id'
            ).fetchall()
        # Real 44 -> 45 upgrade: remove only migration 45 state and replay idempotently.
        with self.db() as c:
            c.execute('DROP TABLE saved_searches')
            c.execute('DELETE FROM schema_migrations WHERE version=45')
        with self.db() as c:
            from app.migrations import migrate
            migrate(c)
            migrate(c)
            self.assertEqual(c.execute(
                'SELECT count(*) AS n FROM schema_migrations WHERE version=45'
            ).fetchone()['n'], 1)
            self.assertEqual(c.execute('SELECT id,title,body,rev FROM notes ORDER BY id').fetchall(),
                             notes_before)
            self.assertEqual(c.execute(
                'SELECT workspace_id,user_id,role FROM workspace_members ORDER BY user_id'
            ).fetchall(), members_before)
            self.assertIsNotNone(c.execute(
                "SELECT to_regclass('saved_searches') AS t"
            ).fetchone()['t'])
        # Failure rolls back DDL and marker in the same migration transaction.
        with self.db() as c:
            c.execute('DROP TABLE saved_searches')
            c.execute('DELETE FROM schema_migrations WHERE version=45')
            c.execute('CREATE TABLE saved_searches(id int)')
        with self.assertRaises(Exception):
            with self.db() as c:
                from app.migrations import migrate
                migrate(c)
        with self.db() as c:
            self.assertIsNone(c.execute(
                'SELECT 1 FROM schema_migrations WHERE version=45'
            ).fetchone())
            c.execute('DROP TABLE saved_searches')
        with self.db() as c:
            from app.migrations import migrate
            migrate(c)
            self.assertIsNotNone(c.execute(
                'SELECT 1 FROM schema_migrations WHERE version=45'
            ).fetchone())

    # ---- private CRUD, isolation, version, cap, CSRF, no-store -------
    def test_private_crud_isolation_version_cap_csrf_and_no_store(self):
        owner = self.client(OWNER)
        created = self.create_search(owner, filters={'source': 'local-wiki'})
        self.assertEqual(created.status_code, 201, created.text)
        self.assertEqual(created.headers.get('cache-control'), 'no-store')
        saved = created.json()
        self.assertEqual(set(saved), {
            'id', 'name', 'query_text', 'mode', 'filters', 'version',
            'created_at', 'updated_at',
        })
        self.assertEqual(saved['name'], 'Saved Korean query')
        self.assertEqual(saved['query_text'], '토끼')
        self.assertEqual(saved['mode'], 'keyword')
        self.assertEqual(saved['filters'], {'source': 'local-wiki'})
        self.assertEqual(saved['version'], 1)
        sid = saved['id']
        with self.db() as c:
            row = c.execute('SELECT * FROM saved_searches WHERE id=%s', (sid,)).fetchone()
            self.assertEqual(str(row['workspace_id']), DEFAULT)
            self.assertEqual(str(row['owner_user_id']), OWNER)
            self.assertEqual(int(row['version']), 1)
            self.assertEqual(row['filters'], {'source': 'local-wiki'})
            # Criteria-only schema: no cached title/hits/count columns.
            self.assertNotIn('hits', row)
            self.assertNotIn('title', row)

        listed = owner.get('/api/saved-searches')
        self.assertEqual(listed.status_code, 200, listed.text)
        self.assertEqual(listed.headers.get('cache-control'), 'no-store')
        self.assertEqual([item['id'] for item in listed.json()], [sid])

        # Same-workspace member sees only their own list and uniform 404s.
        other = self.client(self.member_id)
        self.assertEqual(other.get('/api/saved-searches').status_code, 200)
        self.assertEqual(other.get('/api/saved-searches').json(), [])
        missing = other.patch(f'/api/saved-searches/{sid}',
                              json={'name': 'Hijack', 'expected_version': 1})
        self.assertEqual(missing.status_code, 404)
        self.assertEqual(missing.json(), {'detail': 'Saved search not found'})
        self.assertEqual(missing.headers.get('cache-control'), 'no-store')
        deleted_missing = other.delete(f'/api/saved-searches/{sid}')
        self.assertEqual(deleted_missing.status_code, 404)
        self.assertEqual(deleted_missing.json(), {'detail': 'Saved search not found'})
        unknown = other.delete(f'/api/saved-searches/{uuid.uuid4()}')
        self.assertEqual(unknown.status_code, 404)
        self.assertEqual(unknown.json(), deleted_missing.json())
        malformed = other.delete('/api/saved-searches/not-a-uuid')
        self.assertEqual(malformed.status_code, 404)
        self.assertEqual(malformed.json(), deleted_missing.json())

        # Other workspace member has empty list and uniform 404 (no existence leak).
        foreign = self.client(self.foreign_uid, workspace=self.foreign_wid)
        self.assertEqual(foreign.get('/api/saved-searches').json(), [])
        foreign_patch = foreign.patch(f'/api/saved-searches/{sid}',
                                      json={'name': 'Foreign', 'expected_version': 1})
        foreign_delete = foreign.delete(f'/api/saved-searches/{sid}')
        self.assertEqual((foreign_patch.status_code, foreign_delete.status_code), (404, 404))
        self.assertEqual(foreign_patch.json(), missing.json())
        self.assertEqual(foreign_delete.json(), deleted_missing.json())

        # Direct-share outsider and unauthenticated callers are denied.
        outsider = self.client(self.outsider_id)
        self.assertEqual(outsider.get('/api/saved-searches').status_code, 403)
        self.assertEqual(self.create_search(outsider).status_code, 403)
        self.assertEqual(outsider.patch(
            f'/api/saved-searches/{sid}', json={'name': 'X', 'expected_version': 1}
        ).status_code, 403)
        self.assertEqual(outsider.delete(f'/api/saved-searches/{sid}').status_code, 403)
        anonymous = TestClient(self.main.app, base_url=self.origin)
        self.addCleanup(anonymous.close)
        self.assertEqual(anonymous.get('/api/saved-searches').status_code, 401)
        anonymous_headers = {
            'X-Workspace-Id': DEFAULT, 'Origin': self.origin, 'X-CSRF': 'synthetic',
        }
        self.assertEqual(anonymous.post('/api/saved-searches', headers=anonymous_headers,
                                        json={'name': 'X', 'query_text': '토', 'mode': 'keyword'}
                                        ).status_code, 401)

        # CSRF/write_guard on every mutation.
        no_csrf = self.client(OWNER, csrf=False)
        self.assertEqual(no_csrf.get('/api/saved-searches').status_code, 200)
        self.assertEqual(self.create_search(no_csrf).status_code, 403)
        self.assertEqual(no_csrf.patch(
            f'/api/saved-searches/{sid}', json={'name': 'X', 'expected_version': 1}
        ).status_code, 403)
        self.assertEqual(no_csrf.delete(f'/api/saved-searches/{sid}').status_code, 403)
        wrong_csrf = self.client(OWNER)
        wrong_csrf.headers['X-CSRF'] = 'wrong-csrf'
        self.assertEqual(self.create_search(wrong_csrf).status_code, 403)

        # Rename preserves criteria; stale expected_version is 409 and unchanged.
        renamed = owner.patch(f'/api/saved-searches/{sid}',
                              json={'name': 'Renamed private search', 'expected_version': 1})
        self.assertEqual(renamed.status_code, 200, renamed.text)
        self.assertEqual(renamed.headers.get('cache-control'), 'no-store')
        self.assertEqual(renamed.json()['name'], 'Renamed private search')
        self.assertEqual(renamed.json()['query_text'], '토끼')
        self.assertEqual(renamed.json()['filters'], {'source': 'local-wiki'})
        self.assertEqual(renamed.json()['version'], 2)
        stale = owner.patch(f'/api/saved-searches/{sid}',
                            json={'name': 'Stale rename', 'expected_version': 1})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json(), {'detail': 'Saved search changed'})
        self.assertEqual(owner.get('/api/saved-searches').json()[0]['name'],
                         'Renamed private search')
        # Full criteria update bumps version and canonicalizes uuid filters.
        collection_id = self.make_collection()
        folder = self.make_note('Saved folder', updated='2026-12-15T00:00:00Z')
        updated = owner.patch(f'/api/saved-searches/{sid}', json={
            'name': 'Updated criteria',
            'query_text': '토',
            'mode': 'hybrid',
            'filters': {
                'updated_after': '2026-12-01',
                'updated_before': '2026-12-31',
                'source': 'local-wiki',
                'parent_id': folder.upper(),
                'collection_id': collection_id.upper(),
            },
            'expected_version': 2,
        })
        self.assertEqual(updated.status_code, 200, updated.text)
        updated_body = updated.json()
        self.assertEqual(updated_body['version'], 3)
        self.assertEqual(updated_body['query_text'], '토')
        self.assertEqual(updated_body['mode'], 'hybrid')
        self.assertEqual(updated_body['filters'], {
            'updated_after': '2026-12-01',
            'updated_before': '2026-12-31',
            'source': 'local-wiki',
            'parent_id': folder,
            'collection_id': collection_id,
        })

        # Per-user per-workspace cap of 50 (existing 1 + 49 inserted = 50).
        with self.db() as c:
            for index in range(49):
                c.execute(
                    'INSERT INTO saved_searches(workspace_id,id,owner_user_id,name,query_text,'
                    'mode,filters) VALUES(%s,%s,%s,%s,%s,%s,%s::jsonb)',
                    (DEFAULT, str(uuid.uuid4()), OWNER, f'Seed {index}', '토',
                     'keyword', json.dumps({'source': 'local-wiki'})),
                )
        capped = self.create_search(owner, name='Over cap')
        self.assertEqual(capped.status_code, 409)
        self.assertEqual(capped.json(), {'detail': 'Saved search limit reached'})
        # Another user in the same workspace has an independent cap.
        self.assertEqual(self.create_search(other).status_code, 201)
        # Deleting frees a slot and is owner-only uniform 404 afterwards.
        removed = owner.delete(f'/api/saved-searches/{sid}')
        self.assertEqual(removed.status_code, 200, removed.text)
        self.assertEqual(removed.headers.get('cache-control'), 'no-store')
        self.assertEqual(removed.json(), {'id': sid, 'deleted': True})
        self.assertEqual(owner.delete(f'/api/saved-searches/{sid}').status_code, 404)
        refill = self.create_search(owner, name='Refilled slot')
        self.assertEqual(refill.status_code, 201, refill.text)
        self.assertEqual(len(owner.get('/api/saved-searches').json()), 50)

    def test_filter_validation_and_sanitized_rejections_on_post_and_patch(self):
        owner = self.client(OWNER)
        self.make_note('Saved folder')
        collection = self.make_collection()
        other_wid_collection = self.make_collection('Foreign collection', self.foreign_wid)
        secret_query = 'SECRET-QUERY-NEVER-ECHO'
        invalid_bodies = [
            {'name': '', 'query_text': secret_query, 'mode': 'keyword'},
            {'name': '   ', 'query_text': secret_query, 'mode': 'keyword'},
            {'name': 'x' * 101, 'query_text': secret_query, 'mode': 'keyword'},
            {'name': 'Valid', 'query_text': '   ', 'mode': 'keyword'},
            {'name': 'Valid', 'query_text': 'x' * 501, 'mode': 'keyword'},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'bad'},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'database_id': collection}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'folder': collection}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'source': ''}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'source': '   '}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'source': 'bad source value'}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'updated_after': '2026-13-01'}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'updated_after': '2026-12-31', 'updated_before': '2026-12-01'}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'parent_id': 'not-a-uuid'}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'parent_id': str(uuid.uuid4())}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'collection_id': str(uuid.uuid4())}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': {'collection_id': other_wid_collection}},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': []},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'filters': None},
            {'name': 'Valid', 'query_text': secret_query, 'mode': 'keyword',
             'expected_version': 1},
        ]
        for body in invalid_bodies:
            with self.subTest(body=body):
                response = owner.post('/api/saved-searches', json=body)
                self.assertEqual(response.status_code, 400, response.text)
                self.assertNotIn(secret_query, response.text)
                self.assertNotIn(collection, response.text)
                self.assertNotIn('foreign', response.text.lower())
        for raw in (b'', b'{', b'[]', b'"text"', b'{"name":"x","name":"y"}',
                    b'{"name":"Valid","query_text":"\xff","mode":"keyword"}'):
            with self.subTest(raw=raw):
                response = owner.post('/api/saved-searches', content=raw,
                                      headers={'Content-Type': 'application/json'})
                self.assertEqual(response.status_code, 400, response.text)
                self.assertEqual(response.json(), {'detail': 'Invalid saved search request'})
        self.assertEqual(owner.get('/api/saved-searches').json(), [])

        created = self.create_search(owner, filters={'source': 'local-wiki'})
        self.assertEqual(created.status_code, 201, created.text)
        sid = created.json()['id']
        with self.db() as c:
            before = c.execute('SELECT * FROM saved_searches WHERE id=%s', (sid,)).fetchone()
        invalid_patches = [
            {'name': 'Renamed', 'expected_version': 1, 'extra': True},
            {'name': 'Renamed'},
            {'name': 'Renamed', 'expected_version': True},
            {'name': 'Renamed', 'expected_version': 0},
            {'expected_version': 1},
            {'name': '', 'expected_version': 1},
            {'query_text': '', 'expected_version': 1},
            {'mode': 'bad', 'expected_version': 1},
            {'filters': {'database_id': collection}, 'expected_version': 1},
            {'filters': {'source': ''}, 'expected_version': 1},
            {'filters': {'source': 'bad source leak'}, 'expected_version': 1},
            {'filters': {'updated_after': 'not-a-date'}, 'expected_version': 1},
            {'filters': {'collection_id': other_wid_collection}, 'expected_version': 1},
            {'filters': {'parent_id': 'not-a-uuid'}, 'expected_version': 1},
        ]
        for body in invalid_patches:
            with self.subTest(body=body):
                response = owner.patch(f'/api/saved-searches/{sid}', json=body)
                self.assertEqual(response.status_code, 400, response.text)
                self.assertNotIn('bad source leak', response.text)
        with self.db() as c:
            after = c.execute('SELECT * FROM saved_searches WHERE id=%s', (sid,)).fetchone()
        self.assertEqual(after['name'], before['name'])
        self.assertEqual(after['query_text'], before['query_text'])
        self.assertEqual(int(after['version']), 1)
        valid_empty = owner.patch(f'/api/saved-searches/{sid}', json={
            'filters': {}, 'expected_version': 1,
        })
        self.assertEqual(valid_empty.status_code, 200, valid_empty.text)
        self.assertEqual(valid_empty.json()['filters'], {})
        self.assertEqual(valid_empty.json()['version'], 2)

    def test_unicode_code_point_bounds_and_mixed_saved_list(self):
        owner = self.client(OWNER)
        emoji = "😀"
        await_251 = emoji * 251
        exact_500 = emoji * 500
        first = self.create_search(
            owner, name=emoji * 100, query_text=await_251, mode="keyword",
        )
        self.assertEqual(first.status_code, 201, first.text)
        self.assertEqual(first.json()["query_text"], await_251)
        second = self.create_search(
            owner, name="Normal search", query_text=exact_500, mode="keyword",
        )
        self.assertEqual(second.status_code, 201, second.text)
        self.assertEqual(second.json()["query_text"], exact_500)
        # Exact code-point boundaries: 501 query code points and 101 name
        # code points are rejected even though UTF-16 lengths differ.
        over_query = self.create_search(owner, name="Over query", query_text=emoji * 501)
        self.assertEqual(over_query.status_code, 400, over_query.text)
        self.assertEqual(over_query.json(), {"detail": "Invalid saved search query"})
        over_name = self.create_search(
            owner, name=emoji * 101, query_text="토끼", mode="keyword",
        )
        self.assertEqual(over_name.status_code, 400, over_name.text)
        self.assertEqual(over_name.json(), {"detail": "Invalid saved search request"})
        listed = owner.get("/api/saved-searches")
        self.assertEqual(listed.status_code, 200, listed.text)
        rows = listed.json()
        self.assertEqual(len(rows), 2)
        self.assertEqual({row["query_text"] for row in rows}, {await_251, exact_500})
        self.assertEqual({row["name"] for row in rows}, {emoji * 100, "Normal search"})

    # ---- filter authorization, revocation, live re-execution, egress -
    def test_revoked_filters_reject_without_cached_hits_or_widened_scope(self):
        owner = self.client(OWNER)
        folder = self.make_note('Saved folder', 'folder body', updated='2026-12-15T00:00:00Z')
        child = self.make_note('Child note', '토끼 childuq', parent_id=folder,
                               updated='2026-12-25T00:00:00Z')
        other = self.make_note('Other note', '토끼 otheruq', updated='2026-12-20T00:00:00Z')
        collection = self.make_collection()
        self.add_collection_item(collection, child)
        with patch.object(read_service, 'embed', side_effect=AssertionError('model called')), \
                patch.object(read_service, 'embedding_version', side_effect=AssertionError('fingerprint called')), \
                patch.object(provider, 'embed_query_text', side_effect=AssertionError('external query called')), \
                patch.object(provider, 'embed_workspace_texts', side_effect=AssertionError('external query called')):
            saved = self.create_search(owner, query_text='토끼', filters={
                'source': 'local-wiki', 'parent_id': folder, 'collection_id': collection,
            })
            self.assertEqual(saved.status_code, 201, saved.text)
            sid = saved.json()['id']
            listed = owner.get('/api/saved-searches')
            self.assertEqual(listed.status_code, 200)
            criteria = listed.json()[0]
            self.assertNotIn('hits', criteria)
            self.assertNotIn('results', criteria)
            # Saving/renaming/listing stays egress-free.
            renamed = owner.patch(f'/api/saved-searches/{sid}', json={
                'name': 'Still private', 'expected_version': 1,
            })
            self.assertEqual(renamed.status_code, 200, renamed.text)
            # Running the saved criteria through canonical GET /api/search.
            params = {'q': criteria['query_text'], 'mode': criteria['mode'], **criteria['filters']}
            live = owner.get('/api/search', params=params)
            self.assertEqual(live.status_code, 200, live.text)
            self.assertEqual({hit['id'] for hit in live.json()}, {child})
            # No hit snapshot survives note changes: criteria remain live.
            with self.db() as c:
                c.execute("UPDATE notes SET body='토끼 updated-live' WHERE id=%s", (child,))
            live_after = owner.get('/api/search', params=params)
            self.assertEqual({hit['id'] for hit in live_after.json()}, {child})
            self.assertIn('updated-live', live_after.json()[0]['snippet'])

        # Deleting the collection makes the saved filter fail closed, never
        # dropping the filter or widening to the unfiltered corpus.
        with self.db() as c:
            c.execute('DELETE FROM collections WHERE id=%s', (collection,))
        closed = owner.get('/api/search', params=params)
        self.assertEqual(closed.status_code, 400, closed.text)
        self.assertEqual(closed.json(), {'detail': 'Invalid search filter'})
        unfiltered = owner.get('/api/search', params={
            'q': '토끼', 'mode': 'keyword', 'collection_id': collection,
        })
        self.assertEqual(unfiltered.status_code, 400)
        self.assertEqual(unfiltered.json(), closed.json())
        # Saved criteria remain visible to their owner but only as criteria.
        still_there = owner.get('/api/saved-searches').json()
        self.assertEqual(still_there[0]['filters']['collection_id'], collection)
        self.assertEqual(still_there[0]['filters']['parent_id'], folder)

        # Workspace membership revocation denies the saved-search API and
        # re-executing collection-filtered search with 403 (zero widened hits).
        member_client = self.client(self.member_id)
        member_saved = self.create_search(member_client, query_text='토끼', filters={
            'collection_id': self.make_collection('Member collection'),
        })
        # The collection belongs to DEFAULT; member can save while membership live.
        self.assertEqual(member_saved.status_code, 201, member_saved.text)
        with self.db() as c:
            c.execute('DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                      (DEFAULT, self.member_id))
        self.assertEqual(member_client.get('/api/saved-searches').status_code, 403)
        self.assertEqual(member_saved.status_code, 201)
        self.assertEqual(member_client.post(
            '/api/saved-searches', json={'name': 'No', 'query_text': '토', 'mode': 'keyword'},
        ).status_code, 403)
        member_filter = member_saved.json()['filters']
        denied = member_client.get('/api/search', params={
            'q': '토끼', 'mode': 'keyword', **member_filter,
        })
        self.assertEqual(denied.status_code, 403, denied.text)
        self.assertEqual(denied.json(), {'detail': 'Workspace membership required'})
        # A different workspace member cannot reuse the collection ID either.
        foreign = self.client(self.foreign_uid, workspace=self.foreign_wid)
        foreign_search = foreign.get('/api/search', params={
            'q': '토끼', 'mode': 'keyword', 'collection_id': collection,
        })
        self.assertEqual(foreign_search.status_code, 400, foreign_search.text)
        self.assertEqual(foreign_search.json(), {'detail': 'Invalid search filter'})

    def test_short_korean_query_saved_reexecuted_and_not_exposed_to_mcp(self):
        owner = self.client(OWNER)
        hit = self.make_note('Korean note', '토끼 shortqueryuq')
        saved = self.create_search(owner, name='짧은 한국어 검색', query_text='토', mode='keyword')
        self.assertEqual(saved.status_code, 201, saved.text)
        self.assertEqual(saved.json()['query_text'], '토')
        self.assertEqual(saved.json()['name'], '짧은 한국어 검색')
        rerun = owner.get('/api/search', params={
            'q': saved.json()['query_text'], 'mode': saved.json()['mode'],
        })
        self.assertEqual(rerun.status_code, 200, rerun.text)
        self.assertEqual({item['id'] for item in rerun.json()}, {hit})

        from app import mcp_surface
        tools = asyncio.run(mcp_surface.mcp.list_tools())
        names = {tool.name for tool in tools}
        self.assertEqual(names, {
            'list_notes', 'search', 'read', 'backlinks', 'links', 'list_collections',
        })
        self.assertFalse(any('saved' in name.lower() for name in names))
        source = saved_searches_api.__doc__ or ''
        self.assertIn('never', source.lower())

        # Bearer-only MCP-style caller cannot reach the session API.
        token = 'mcp-like-' + uuid.uuid4().hex
        with self.db() as c:
            c.execute(
                'INSERT INTO mcp_tokens(id,label,token_hash,note_ids,scopes,expires,'
                'issuer_id,workspace_id) VALUES(%s,%s,%s,%s::uuid[],ARRAY[\'read\'],'
                'now()+interval \'1 hour\',%s,%s)',
                (str(uuid.uuid4()), 'fixture', hashlib.sha256(token.encode()).hexdigest(),
                 [], OWNER, DEFAULT),
            )
        anonymous = TestClient(self.main.app, base_url=self.origin)
        self.addCleanup(anonymous.close)
        response = anonymous.get('/api/saved-searches', headers={
            'Authorization': 'Bearer ' + token,
            'X-Workspace-Id': DEFAULT,
        })
        self.assertEqual(response.status_code, 401)
        self.assertEqual(response.json(), {'detail': 'Login required'})


if __name__ == '__main__':
    unittest.main()
