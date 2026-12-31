"""Disposable PostgreSQL evidence for bounded search filters and ACL-first search."""
import contextlib
import json
import os
import secrets
import unittest
import uuid
from unittest.mock import patch

from fastapi import HTTPException
from fastapi.testclient import TestClient

from app import access, read_service, worker
from app.access import AccessScope
from app.domain.access import Principal
from app.infra import embedding_provider as provider
from app.workspace_migration import DEFAULT, OWNER
try:
    from test_knowledge_sql import _KnowledgeDatabaseFixture
except ModuleNotFoundError:
    from tests.test_knowledge_sql import _KnowledgeDatabaseFixture

_MAIN = None


def _load_main():
    global _MAIN
    if _MAIN is None:
        with patch.dict(os.environ, {'ORIGIN': 'https://fixture.invalid'}):
            from app import main as main_mod
        _MAIN = main_mod
    return _MAIN


class _VectorCompat:
    def __init__(self, inner):
        self.inner = inner

    def execute(self, sql, args=None):
        if '<=>' in sql:
            sql = sql.replace(
                'r.embedding <=> %s::vector',
                'CASE WHEN r.embedding = %s::text THEN 0 ELSE 1 END',
            )
        return self.inner.execute(sql, args)

    def __getattr__(self, name):
        return getattr(self.inner, name)


class SearchFilterSQL(_KnowledgeDatabaseFixture):
    def setUp(self):
        super().setUp()
        self.viewer_id = str(uuid.uuid4())
        with self.db() as c:
            c.execute('INSERT INTO app_users(id,username) VALUES(%s,%s)', (self.viewer_id, 'filter-viewer'))
            c.execute("INSERT INTO workspace_members VALUES(%s,%s,'viewer')", (DEFAULT, self.viewer_id))
        self.viewer = AccessScope(Principal(self.viewer_id, DEFAULT))
        self.folder = self._insert('Filter Folder', 'folder body', updated='2026-12-15T00:00:00Z')
        self.alpha = self._insert('Alpha', '토끼 alphauq', updated='2026-12-10T00:00:00Z')
        self.beta = self._insert(
            'Beta', '토끼 betauq', source='workspace:source-b', updated='2026-12-20T00:00:00Z',
        )
        self.gamma = self._insert('Gamma', '토끼 gammauq', updated='2026-12-30T00:00:00Z')
        self.child = self._insert(
            'Child', '토끼 childuq', parent_id=self.folder, updated='2026-12-25T00:00:00Z',
        )
        self.child_b = self._insert(
            'Child B', '토끼 childbuq', parent_id=self.folder,
            source='workspace:source-b', updated='2026-12-26T00:00:00Z',
        )
        self.secret = self._insert(
            'Secret', '토끼 secretuq', updated='2026-12-28T00:00:00Z', restricted=True,
        )
        self.collection_id = str(uuid.uuid4())
        self.foreign_collection_id = str(uuid.uuid4())
        self.other_wid = str(uuid.uuid4())
        with self.db() as c:
            c.execute("INSERT INTO workspaces(id,name) VALUES(%s,'Other')", (self.other_wid,))
            c.execute(
                "INSERT INTO collections(id,workspace_id,name) VALUES(%s,%s,'Filter Collection'),(%s,%s,'Foreign Collection')",
                (self.collection_id, DEFAULT, self.foreign_collection_id, self.other_wid),
            )
            for note_id in (self.beta, self.child, self.child_b):
                c.execute(
                    'INSERT INTO collection_items(id,collection_id,workspace_id,note_id,title) '
                    'VALUES(%s,%s,%s,%s,%s)',
                    (str(uuid.uuid4()), self.collection_id, DEFAULT, note_id, 'item'),
                )
        self.foreign = self._insert(
            'Foreign', '토끼 foreign-token', workspace_id=self.other_wid,
            updated='2026-12-27T00:00:00Z',
        )
        self.foreign_parent = self._insert(
            'Foreign Parent', 'foreign folder', workspace_id=self.other_wid,
            updated='2026-12-27T00:00:00Z',
        )
        with self.db() as c:
            c.execute(
                "INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                (self.foreign_parent, OWNER, OWNER),
            )

    def _insert(self, title, body, *, workspace_id=DEFAULT, parent_id=None,
                source='local-wiki', updated='2026-12-20T00:00:00Z', restricted=False):
        nid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                'INSERT INTO notes(id,workspace_id,title,body,parent_id,source_id,updated,restricted) '
                'VALUES(%s,%s,%s,%s,%s,%s,%s::timestamptz,%s)',
                (nid, workspace_id, title, body, parent_id, source, updated, restricted),
            )
        return nid

    def _search(self, query='토끼', filters=None, scope=None, mode='keyword'):
        parsed = read_service.parse_search_filters(filters or {})
        return read_service.search_notes(query, mode, scope or self.scope, filters=parsed)

    def _ids(self, query='토끼', filters=None, scope=None, mode='keyword'):
        return {hit['id'] for hit in self._search(query, filters, scope, mode)}

    def _index_all(self):
        with self.db() as c:
            c.execute(
                "INSERT INTO jobs(note_id,wanted) SELECT id,rev FROM notes WHERE NOT deleted "
                "ON CONFLICT(note_id) DO UPDATE SET wanted=excluded.wanted,attempts=0,next_try=now(),error=NULL"
            )
        self.due()
        for _ in range(40):
            if not worker.tick():
                break

    def test_each_typed_filter_combined_and_short_korean_queries(self):
        self.assertEqual(
            self._ids(),
            {self.alpha, self.beta, self.gamma, self.child, self.child_b, self.secret},
        )
        self.assertEqual(
            self._ids(filters={'updated_after': '2026-12-21'}),
            {self.gamma, self.child, self.child_b, self.secret},
        )
        self.assertEqual(
            self._ids(filters={'updated_before': '2026-12-21'}), {self.alpha, self.beta},
        )
        self.assertEqual(
            self._ids(filters={
                'updated_after': '2026-12-19T00:00:00Z',
                'updated_before': '2026-12-27T00:00:00Z',
            }),
            {self.beta, self.child, self.child_b},
        )
        self.assertEqual(
            self._ids(filters={'source': 'local-wiki'}),
            {self.alpha, self.gamma, self.child, self.secret},
        )
        self.assertEqual(
            self._ids(filters={'source': 'workspace:source-b'}), {self.beta, self.child_b},
        )
        self.assertEqual(
            self._ids(filters={'parent_id': self.folder}), {self.child, self.child_b},
        )
        self.assertEqual(
            self._ids(filters={'collection_id': self.collection_id}),
            {self.beta, self.child, self.child_b},
        )
        self.assertEqual(
            self._ids(filters={
                'updated_after': '2026-12-19',
                'updated_before': '2026-12-27',
                'source': 'workspace:source-b',
                'parent_id': self.folder,
                'collection_id': self.collection_id,
            }),
            {self.child_b},
        )
        # 1- and 2-character Korean queries remain exact with filters applied.
        self.assertEqual(
            self._ids(query='토', filters={'parent_id': self.folder, 'source': 'workspace:source-b'}),
            {self.child_b},
        )
        self.assertEqual(self._ids(query='토끼', filters={'source': 'unknown-source'}), set())

    def test_invalid_inaccessible_and_cross_workspace_filters_fail_closed(self):
        malformed = [
            {'updated_after': '2026-13-01'},
            {'updated_before': '2026-11-01', 'updated_after': '2026-12-01'},
            {'source': 'bad source'},
            {'parent_id': 'not-a-uuid'},
        ]
        for raw in malformed:
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError) as caught:
                    read_service.parse_search_filters(raw)
                self.assertEqual(str(caught.exception), 'Invalid search filter')
        cases = [
            {'parent_id': str(uuid.uuid4())},
            {'parent_id': self.foreign_parent},
            {'collection_id': str(uuid.uuid4())},
            {'collection_id': self.foreign_collection_id},
        ]
        for raw in cases:
            with self.subTest(raw=raw):
                with self.assertRaises(HTTPException) as caught:
                    self._search(filters=raw)
                self.assertEqual(caught.exception.status_code, 400)
                self.assertEqual(caught.exception.detail, 'Invalid search filter')
        with self.assertRaises(HTTPException) as denied:
            self._search(filters={'parent_id': self.secret}, scope=self.viewer)
        self.assertEqual(denied.exception.status_code, 400)
        self.assertEqual(denied.exception.detail, 'Invalid search filter')
        # A permitted folder with no matching children is empty, never unfiltered.
        self.assertEqual(self._ids(filters={'parent_id': self.alpha}), set())
        # Unknown source values never widen results.
        self.assertEqual(self._ids(filters={'source': 'secret-source-value'}), set())

    def test_acl_precedes_filter_ranking_counts_and_revocation(self):
        viewer_ids = self._ids(scope=self.viewer)
        self.assertEqual(viewer_ids, {self.alpha, self.beta, self.gamma, self.child, self.child_b})
        self.assertNotIn(self.secret, viewer_ids)
        self.assertEqual(
            self._ids(filters={'source': 'local-wiki'}, scope=self.viewer),
            {self.alpha, self.gamma, self.child},
        )
        self.assertEqual(
            self._ids(filters={'parent_id': self.folder}, scope=self.viewer),
            {self.child, self.child_b},
        )
        self.assertEqual(self._ids(query='secretuq', scope=self.viewer), set())
        self.assertEqual(self._ids(query='secretuq', scope=self.scope), {self.secret})
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.folder,))
        with self.assertRaises(HTTPException) as revoked_folder:
            self._ids(filters={'parent_id': self.folder}, scope=self.viewer)
        self.assertEqual(revoked_folder.exception.status_code, 400)
        self.assertEqual(revoked_folder.exception.detail, 'Invalid search filter')
        self.assertEqual(
            self._ids(filters={'source': 'workspace:source-b'}, scope=self.viewer), {self.beta},
        )
        with self.db() as c:
            c.execute('UPDATE notes SET restricted=true WHERE id=%s', (self.alpha,))
        self.assertEqual(
            self._ids(query='alphauq', filters={'source': 'local-wiki'}, scope=self.viewer),
            set(),
        )

    def test_filter_applies_before_hybrid_graph_boost_and_acl(self):
        link_source = self._insert(
            'Link Source', '토끼 seedlinkuq', source='workspace:source-b',
            updated='2026-12-20T00:00:00Z',
        )
        link_neighbor = self._insert(
            'Link Neighbor', '[[Link Source]] neighbor-only body',
            updated='2026-12-20T00:00:00Z',
        )
        self._index_all()

        class FakeGraph:
            def __init__(self):
                self.calls = []

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def execute_query(self, query, **kwargs):
                self.calls.append(kwargs)
                return [{'id': link_neighbor}], None, None

        fake = FakeGraph()

        with patch.object(read_service, 'db', self._compat_db), \
                patch.object(read_service, 'embedding_version', return_value='fixture-model-v1'), \
                patch.object(read_service, 'embed', return_value=[0.0] * 384), \
                patch.object(read_service, 'graph', return_value=fake):
            hits = read_service.search_notes(
                '토끼', 'hybrid', self.viewer,
                filters=read_service.parse_search_filters({
                    'source': 'workspace:source-b', 'updated_after': '2026-12-01',
                }),
            )
        result_ids = {hit['id'] for hit in hits}
        self.assertIn(link_source, result_ids)
        self.assertNotIn(link_neighbor, result_ids)
        self.assertNotIn(self.secret, result_ids)
        self.assertTrue(fake.calls, 'graph expansion should run over the filtered corpus')
        live_ids = {item['id'] for item in fake.calls[0]['live']}
        self.assertIn(link_source, live_ids)
        self.assertNotIn(link_neighbor, live_ids)
        self.assertNotIn(self.secret, live_ids)
        self.assertTrue(all('graph_neighbor' not in hit['retrieval'] for hit in hits))
        self.assertTrue(all(
            hit['id'] in {self.beta, self.child_b, link_source} for hit in hits
        ))

    def test_graph_guard_uses_full_authorized_corpus_with_narrow_filter(self):
        bulk = [
            self._insert(f'Bulk {index}', 'x' * 230000, source='bulk-source')
            for index in range(9)
        ]
        target = self._insert('Tiny Target', '토끼 targetguarduq', source='local-wiki')
        self._index_all()
        with self.db() as c:
            allowed_ids = self.scope.ids(c)
            self.assertFalse(read_service._graph_guard_ok(c, allowed_ids))
            total = c.execute(
                'SELECT coalesce(sum(octet_length(body)),0) AS b FROM notes WHERE NOT deleted'
            ).fetchone()['b']
            self.assertGreater(int(total), read_service._GRAPH_GUARD_BYTES)
            suffix, params = read_service.allowed_sql(allowed_ids)
            filter_suffix, filter_params = read_service._search_filter_sql(
                read_service.parse_search_filters({'source': 'local-wiki'}),
            )
            small = c.execute(
                'SELECT coalesce(sum(octet_length(body)),0) AS b FROM notes WHERE NOT deleted'
                + suffix + filter_suffix,
                params + filter_params,
            ).fetchone()['b']
            self.assertLess(int(small), read_service._GRAPH_GUARD_BYTES)

        class FakeGraph:
            def __init__(self):
                self.calls = []

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def execute_query(self, query, **kwargs):
                self.calls.append(kwargs)
                return [{'id': bulk[0]}], None, None

        fake = FakeGraph()
        with patch.object(read_service, 'db', self._compat_db), \
                patch.object(read_service, 'embedding_version', return_value='fixture-model-v1'), \
                patch.object(read_service, 'embed', return_value=[0.0] * 384), \
                patch.object(read_service, 'graph', return_value=fake):
            hits = read_service.search_notes(
                'targetguarduq', 'hybrid', self.scope,
                filters=read_service.parse_search_filters({
                    'source': 'local-wiki', 'updated_after': '2026-12-01',
                }),
            )
        self.assertTrue(any(hit['id'] == target for hit in hits))
        self.assertEqual(fake.calls, [])

    def test_collection_filter_requires_live_workspace_membership(self):
        with self.db() as c:
            c.execute(
                "INSERT INTO note_shares(note_id,user_id,role,created_by) VALUES(%s,%s,'viewer',%s)",
                (self.beta, self.viewer_id, OWNER),
            )
        self.assertIn(self.beta, self._ids(scope=self.viewer))
        with self.db() as c:
            c.execute(
                'DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (DEFAULT, self.viewer_id),
            )
        # Ordinary direct-share search remains available without a collection filter.
        self.assertEqual(self._ids(scope=self.viewer), {self.beta})
        for collection_id in (self.collection_id, str(uuid.uuid4()), self.foreign_collection_id):
            with self.subTest(collection_id=collection_id):
                with self.assertRaises(HTTPException) as denied:
                    self._search(filters={'collection_id': collection_id}, scope=self.viewer)
                self.assertEqual(denied.exception.status_code, 403)
                self.assertEqual(denied.exception.detail, 'Workspace membership required')
        main, viewer_client = self._client(self.viewer_id)
        plain = viewer_client.get('/api/search', params={'q': '토끼', 'mode': 'keyword'})
        self.assertEqual(plain.status_code, 200, plain.text)
        self.assertEqual({hit['id'] for hit in plain.json()}, {self.beta})
        known = viewer_client.get('/api/search', params={
            'q': '토끼', 'mode': 'keyword', 'collection_id': self.collection_id,
        })
        unknown = viewer_client.get('/api/search', params={
            'q': '토끼', 'mode': 'keyword', 'collection_id': str(uuid.uuid4()),
        })
        self.assertEqual(known.status_code, 403, known.text)
        self.assertEqual(unknown.status_code, 403, known.text)
        self.assertEqual(known.json(), {'detail': 'Workspace membership required'})
        self.assertEqual(unknown.json(), known.json())

    def test_collection_filter_revoked_member_without_share_indistinguishable(self):
        with self.db() as c:
            c.execute(
                'DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (DEFAULT, self.viewer_id),
            )
        self.assertEqual(self._ids(scope=self.viewer), set())
        known = self._client(self.viewer_id)[1].get('/api/search', params={
            'q': '토끼', 'mode': 'keyword', 'collection_id': self.collection_id,
        })
        unknown = self._client(self.viewer_id)[1].get('/api/search', params={
            'q': '토끼', 'mode': 'keyword', 'collection_id': str(uuid.uuid4()),
        })
        self.assertEqual(known.status_code, 403, known.text)
        self.assertEqual(unknown.status_code, 403, known.text)
        self.assertEqual(known.json(), {'detail': 'Workspace membership required'})
        self.assertEqual(unknown.json(), known.json())
        plain = self._ids(scope=self.viewer)
        self.assertEqual(plain, set())

    def test_explicit_empty_filters_rejected_and_omitted_accepted_on_get_and_post(self):
        main, client = self._client()
        all_ids = {self.alpha, self.beta, self.gamma, self.child, self.child_b, self.secret}
        with patch.object(read_service, 'embed', side_effect=AssertionError('model called')), \
                patch.object(read_service, 'embedding_version', side_effect=AssertionError('fingerprint called')), \
                patch.object(provider, 'embed_query_text', side_effect=AssertionError('external query called')):
            omitted = client.get('/api/search', params={'q': '토끼', 'mode': 'keyword'})
            self.assertEqual(omitted.status_code, 200, omitted.text)
            self.assertEqual({hit['id'] for hit in omitted.json()}, all_ids)
            for key in read_service.SEARCH_FILTER_KEYS:
                for value in ('', '   '):
                    with self.subTest(key=key, value=value):
                        response = client.get(
                            '/api/search', params={'q': '토끼', 'mode': 'keyword', key: value},
                        )
                        self.assertEqual(response.status_code, 400, response.text)
                        self.assertEqual(response.json(), {'detail': 'Invalid search filter'})
        base = {
            'q': '토끼',
            'mode': 'semantic',
            'expected_active': str(uuid.uuid4()),
            'approval_id': str(uuid.uuid4()),
            'model': 'synthetic-model',
        }
        with patch.dict(os.environ, {'LIVE_EMBEDDING_HTTP_ENABLED': '1'}), \
                patch.object(provider, 'embed_query_text', side_effect=AssertionError('external query called')):
            omitted_body = main._parse_external_search_body({
                **base, 'external_query_confirmed': True,
            })
            self.assertEqual(omitted_body[5], read_service.parse_search_filters({}))
            for key in read_service.SEARCH_FILTER_KEYS:
                for value in ('', '   '):
                    with self.subTest(key=key, value=value):
                        body = {**base, key: value, 'external_query_confirmed': True}
                        response = client.post('/api/search', json=body)
                        self.assertEqual(response.status_code, 400, response.text)
                        self.assertEqual(response.json(), {'detail': 'Invalid search filter'})
                        self.assertNotIn('토끼', response.text)
                with self.assertRaises(HTTPException) as caught:
                    main._parse_external_search_body({
                        **base, 'external_query_confirmed': True, key: '',
                    })
                self.assertEqual(caught.exception.status_code, 400)
                self.assertEqual(caught.exception.detail, 'Invalid search filter')
            unconsented_empty = client.post('/api/search', json={
                **base, 'source': '', 'external_query_confirmed': False,
            })
            self.assertEqual(unconsented_empty.status_code, 400, unconsented_empty.text)
            self.assertEqual(unconsented_empty.json(), {'detail': 'Invalid search filter'})

    def test_external_rank_applies_authorized_filters_before_ranking(self):
        with self.db() as c:
            c.execute('DELETE FROM note_shares')
        self._index_all()
        main = _load_main()
        with self.db() as c:
            head = c.execute(
                'SELECT h.generation_id FROM index_generation_heads h WHERE h.workspace_id=%s',
                (DEFAULT,),
            ).fetchone()
            self.assertIsNotNone(head)
            expected_active = str(head['generation_id'])
            policy_epoch = read_service._policy_epoch(c)

        filters = read_service.authorize_search_filters(
            self.scope,
            read_service.parse_search_filters({
                'source': 'workspace:source-b', 'updated_after': '2026-12-01',
            }),
        )
        with patch.object(main, 'db', self._compat_db), patch.object(read_service, 'db', self._compat_db):
            hits = main._rank_external_search(
                '토끼', 'hybrid', self.scope, [0.0] * 384, 'fixture-model-v1',
                expected_active, policy_epoch, filters=filters,
            )
        result_ids = {hit['id'] for hit in hits}
        self.assertTrue(result_ids)
        self.assertTrue(result_ids <= {self.beta, self.child_b})
        self.assertNotIn(self.secret, result_ids)
        self.assertNotIn(self.alpha, result_ids)
        self.assertTrue(hits.semantic_available)

    @contextlib.contextmanager
    def _compat_db(self):
        with self.db() as raw:
            yield _VectorCompat(raw)

    def _client(self, user_id=OWNER):
        main = _load_main()
        self.patches.enter_context(patch.object(main, 'db', self.db))
        self.patches.enter_context(patch.object(access, 'db', lambda: self.db().connection))
        session_token = secrets.token_hex(16)
        with self.db() as c:
            c.execute(
                "INSERT INTO sessions(token,csrf,expires,user_id) VALUES(%s,%s,now()+interval '1 hour',%s)",
                (main.digest(session_token), 'synthetic-csrf', user_id),
            )
        client = TestClient(main.app, base_url=main.ORIGIN)
        self.addCleanup(client.close)
        client.cookies.set('__Host-wiki', session_token)
        client.headers.update({
            'X-Workspace-Id': DEFAULT,
            'Origin': main.ORIGIN,
            'X-CSRF': 'synthetic-csrf',
        })
        return main, client

    def test_get_search_parity_filters_validation_and_zero_egress(self):
        main, client = self._client()
        with patch.object(read_service, 'embed', side_effect=AssertionError('model called')), \
                patch.object(read_service, 'embedding_version', side_effect=AssertionError('fingerprint called')), \
                patch.object(provider, 'embed_query_text', side_effect=AssertionError('external query called')), \
                patch.object(provider, 'embed_workspace_texts', side_effect=AssertionError('external query called')):
            direct = list(read_service.search_notes('토끼', 'keyword', self.scope))
            unfiltered = client.get('/api/search', params={'q': '토끼', 'mode': 'keyword'})
            self.assertEqual(unfiltered.status_code, 200, unfiltered.text)
            self.assertEqual(unfiltered.headers.get('X-Semantic-Available'), 'false')
            self.assertEqual(unfiltered.json(), json.loads(json.dumps(direct)))
            filtered = client.get('/api/search', params={
                'q': '토', 'mode': 'keyword', 'source': 'workspace:source-b',
                'parent_id': self.folder, 'updated_after': '2026-12-01',
            })
            self.assertEqual(filtered.status_code, 200, filtered.text)
            self.assertEqual(filtered.headers.get('X-Semantic-Available'), 'false')
            self.assertEqual({hit['id'] for hit in filtered.json()}, {self.child_b})
            empty = client.get('/api/search', params={
                'q': '토끼', 'mode': 'keyword', 'source': 'unknown-source',
            })
            self.assertEqual(empty.status_code, 200, empty.text)
            self.assertEqual(empty.json(), [])
            invalid_cases = [
                {'updated_after': 'secret-date-leak'},
                {'updated_after': '2026-12-31', 'updated_before': '2026-12-01'},
                {'parent_id': 'not-a-uuid'},
                {'parent_id': self.foreign_parent},
                {'collection_id': self.foreign_collection_id},
                {'source': 'secret source leak'},
                {'folder': self.folder},
                {'note_type': 'note'},
                {'database_id': self.collection_id},
            ]
            for params in invalid_cases:
                with self.subTest(params=params):
                    response = client.get('/api/search', params={'q': '토끼', **params})
                    self.assertEqual(response.status_code, 400, response.text)
                    self.assertEqual(response.json(), {'detail': 'Invalid search filter'})
                    self.assertNotIn('secret', response.text)
                    self.assertNotIn('foreign', response.text)

    def test_post_search_unconsented_fallback_and_filter_validation_zero_egress(self):
        main, client = self._client()
        base = {
            'q': '토끼',
            'mode': 'semantic',
            'expected_active': str(uuid.uuid4()),
            'approval_id': str(uuid.uuid4()),
            'model': 'synthetic-model',
        }
        filters = {
            'source': 'local-wiki',
            'updated_after': '2026-12-01',
            'parent_id': self.folder,
        }
        parsed = read_service.parse_search_filters(filters)
        with patch.dict(os.environ, {'LIVE_EMBEDDING_HTTP_ENABLED': '1'}), \
                patch.object(provider, 'embed_query_text', side_effect=AssertionError('external query called')):
            valid = main._parse_external_search_body({
                **base, **filters, 'external_query_confirmed': True,
            })
            self.assertEqual(valid[5], parsed)
            for body, status, detail in [
                ({**base, **filters, 'external_query_confirmed': False}, 403,
                 'External query confirmation required'),
                ({**base, 'external_query_confirmed': False, 'updated_after': 'bad-date'}, 400,
                 'Invalid search filter'),
                ({**base, **filters, 'external_query_confirmed': True, 'updated_after': 'bad-date'}, 400,
                 'Invalid search filter'),
                ({**base, **filters, 'external_query_confirmed': True, 'parent_id': 'bad'}, 400,
                 'Invalid search filter'),
                ({**base, 'extra': 'field', 'external_query_confirmed': True}, 400,
                 'Invalid search request'),
            ]:
                with self.subTest(body=body):
                    response = client.post('/api/search', json=body)
                    self.assertEqual(response.status_code, status, response.text)
                    self.assertEqual(response.json(), {'detail': detail})
                    self.assertNotIn('토끼', response.text)


if __name__ == '__main__':
    unittest.main()
