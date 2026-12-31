"""Disposable PostgreSQL coverage for authorized collection numeric summaries."""
import json
import os
import shutil
import subprocess
import uuid
from unittest.mock import patch

import psycopg
from psycopg.rows import dict_row
from fastapi import HTTPException, Request
from fastapi.testclient import TestClient

from app import (
    collection_store,
    collection_writes,
    collections_api,
    properties_api,
    property_store,
    store,
    workspace_api,
)
from app.access import AccessScope
from app.domain.access import Principal
from app.workspace_migration import DEFAULT
from test_knowledge_sql import _KnowledgeDatabaseFixture, SQLFixture


def _all_ops():
    return [
        {'property_id': 'amount', 'op': 'sum'},
        {'property_id': 'amount', 'op': 'avg'},
        {'property_id': 'amount', 'op': 'populated_count'},
        {'property_id': 'score', 'op': 'sum'},
        {'property_id': 'score', 'op': 'avg'},
        {'property_id': 'score', 'op': 'populated_count'},
    ]


def _summary_map(summaries):
    return {(entry['property_id'], entry['op']): entry for entry in summaries}


class ClosingSQLFixture(SQLFixture):
    def close(self):
        self.connection.close()

    def commit(self):
        self.connection.commit()

    def rollback(self):
        self.connection.rollback()

    def __exit__(self, *args):
        try:
            return self.connection.__exit__(*args)
        finally:
            self.connection.close()


class SummaryDatabaseFixture(_KnowledgeDatabaseFixture):
    def db(self):
        return ClosingSQLFixture(psycopg.connect(
            host=str(self.socket), port=15439, dbname='postgres',
            options=f'-c search_path={self.schema},public -c lock_timeout=5000 -c statement_timeout=60000',
            row_factory=dict_row,
        ))

    def setUp(self):
        super().setUp()
        with patch.dict(os.environ, ORIGIN='https://example.invalid'):
            from app import main
        self.main = main
        for module in (
            self.main, workspace_api, collection_writes, collections_api, properties_api, store,
        ):
            self.patches.enter_context(patch.object(module, 'db', self.db))
        self.routes = {r.name: r.endpoint for r in self.main.app.routes if hasattr(r, 'endpoint')}
        self.editor_uid = str(uuid.uuid4())
        self.viewer_uid = str(uuid.uuid4())
        self.foreign_wid = str(uuid.uuid4())
        self.foreign_uid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                "INSERT INTO app_users(id,username) VALUES(%s,'editor'),(%s,'viewer'),(%s,'foreign')",
                (self.editor_uid, self.viewer_uid, self.foreign_uid),
            )
            c.execute("INSERT INTO workspaces VALUES(%s,'Foreign')", (self.foreign_wid,))
            c.execute(
                "INSERT INTO workspace_members VALUES(%s,%s,'editor'),(%s,%s,'viewer'),(%s,%s,'owner')",
                (DEFAULT, self.editor_uid, DEFAULT, self.viewer_uid,
                 self.foreign_wid, self.foreign_uid),
            )
        self.owner = {'scope': self.scope}
        self.editor = {'scope': AccessScope(Principal(self.editor_uid, DEFAULT))}
        self.viewer = {'scope': AccessScope(Principal(self.viewer_uid, DEFAULT))}
        self.foreign = {'scope': AccessScope(Principal(self.foreign_uid, self.foreign_wid))}

    def db_meta(self, did):
        with self.db() as c:
            return c.execute('SELECT * FROM collections WHERE id=%s', (did,)).fetchone()

    def create_db(self, name='Summary', properties=None, who=None, **extra):
        body = {'name': name, 'seed_samples': False, 'properties': properties or []}
        body.update(extra)
        return self.routes['create_collection'](body, who or self.owner)

    def query_collection(self, did, body, who=None):
        body = dict(body)
        if 'expected_collection_rev' not in body and 'expected_content_rev' not in body:
            meta = self.db_meta(did)
            if meta is not None:
                body['expected_collection_rev'] = int(meta['rev'])
                body['expected_content_rev'] = int(meta['content_rev'])
        return self.routes['query_collection'](did, body, who or self.owner)

    def add_row(self, did, title, values=None, who=None, create_document=False):
        meta = self.db_meta(did)
        body = {
            'title': title,
            'expected_collection_rev': int(meta['rev']),
            'create_document': create_document,
        }
        if values is not None:
            body['values'] = values
        return self.routes['create_item'](did, body, who or self.owner)['item']

    def update_collection(self, did, body, who=None):
        body = dict(body)
        if 'properties' in body:
            meta = self.db_meta(did)
            if meta is not None:
                if 'expected_content_rev' not in body:
                    body['expected_content_rev'] = int(meta['content_rev'])
                if 'expected_properties' not in body:
                    with self.db() as c:
                        body['expected_properties'] = property_store.canonical_properties(
                            c, str(meta['workspace_id']),
                            meta['properties'] if isinstance(meta['properties'], list) else [],
                        )
        return self.routes['update_collection'](did, body, who or self.owner)

    def make_note(self, title, *, workspace_id=DEFAULT, restricted=False, deleted=False,
                  parent_id=None, body='note body'):
        nid = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO notes(id,workspace_id,title,body,parent_id,restricted,deleted)
                   VALUES(%s,%s,%s,%s,%s,%s,%s)""",
                (nid, workspace_id, f'{title} {nid[:8]}', body, parent_id, restricted, deleted),
            )
        return nid

    def link_row(self, did, note_id, values, *, title='Linked row', physical=None):
        rid = str(uuid.uuid4())
        with self.db() as c:
            pos = c.execute(
                'SELECT COALESCE(MAX(position), -1) + 1 AS n FROM collection_items WHERE collection_id=%s',
                (did,),
            ).fetchone()['n']
            c.execute(
                """INSERT INTO collection_items(
                       id,collection_id,workspace_id,note_id,title,values,position)
                   VALUES(%s,%s,%s,%s,%s,%s::jsonb,%s)""",
                (rid, did, DEFAULT, note_id, title,
                 json.dumps(physical if physical is not None else {}), int(pos)),
            )
            c.execute(
                """INSERT INTO note_properties(workspace_id,note_id,properties,rev)
                   VALUES(%s,%s,%s::jsonb,1)
                   ON CONFLICT (workspace_id,note_id)
                   DO UPDATE SET properties=EXCLUDED.properties, rev=note_properties.rev+1""",
                (DEFAULT, note_id, json.dumps(values)),
            )
        return rid


class CollectionSummaryQueryTests(SummaryDatabaseFixture):
    PROPS = [
        {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
            {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]},
        {'id': 'amount', 'name': 'Amount', 'type': 'number'},
        {'id': 'score', 'name': 'Score', 'type': 'number'},
    ]

    def _seed_metrics(self):
        db = self.create_db('Metrics', self.PROPS)
        did = db['id']
        self.add_row(did, 'A1', {'status': 'A', 'amount': 0, 'score': 0})
        self.add_row(did, 'A2', {'status': 'A', 'amount': 10, 'score': 2.5})
        self.add_row(did, 'A3', {'status': 'A', 'amount': 0.1})
        self.add_row(did, 'A4', {'status': 'A', 'amount': 0.2})
        self.add_row(did, 'B1', {'status': 'B', 'amount': 5, 'score': 10})
        self.add_row(did, 'B2', {'status': 'B'})
        legacy = str(uuid.uuid4())
        with self.db() as c:
            c.execute(
                """INSERT INTO collection_items(id,collection_id,workspace_id,title,values,position)
                   VALUES(%s,%s,%s,'Legacy',%s::jsonb,99)""",
                (legacy, did, DEFAULT, json.dumps({'status': 'B', 'amount': '42', 'score': None})),
            )
        linked = self.add_row(
            did, 'L1', {'status': 'A', 'amount': 7, 'score': 1}, create_document=True)
        updated = self.routes['update_note_properties'](
            linked['note_id'], {'properties': {'amount': 8}, 'expected_rev': 1}, self.owner)
        self.assertTrue(updated['changed'])
        return did

    def test_filtered_summaries_across_pages_and_empty_vs_zero(self):
        did = self._seed_metrics()
        page_one = self.query_collection(did, {'limit': 1, 'summaries': _all_ops()}, self.editor)
        self.assertEqual(set(page_one), {
            'collection', 'items', 'page', 'page_size', 'item_count', 'document_count',
            'matched_count', 'has_more', 'group_totals', 'rev', 'content_rev', 'summaries',
        })
        filtered = _summary_map(page_one['summaries']['filtered'])
        self.assertEqual(filtered[('amount', 'populated_count')]['value'], 6)
        self.assertEqual(filtered[('amount', 'populated_count')]['populated_count'], 6)
        self.assertEqual(filtered[('amount', 'sum')]['value'], '23.3')
        self.assertEqual(filtered[('amount', 'avg')]['value'], '3.883333333333333333333333333333333')
        self.assertEqual(filtered[('score', 'populated_count')]['value'], 4)
        self.assertEqual(filtered[('score', 'sum')]['value'], '13.5')
        self.assertEqual(filtered[('score', 'avg')]['value'], '3.375')
        for entry in filtered.values():
            if entry['op'] in ('sum', 'avg'):
                self.assertIsInstance(entry['value'], str)
        self.assertEqual(page_one['summaries']['groups'], [])

        # Exact totals are identical for every page size and page offset.
        expected_entries = page_one['summaries']['filtered']
        for limit, page in ((1, 2), (1, 8), (2, 4), (50, 1), (500, 1)):
            result = self.query_collection(
                did, {'limit': limit, 'page': page, 'summaries': _all_ops()}, self.editor)
            self.assertEqual(result['summaries']['filtered'], expected_entries)
            self.assertEqual(result['matched_count'], 8)

        # Explicit numeric 0 is populated; missing/null/legacy strings are not.
        zero = self.query_collection(did, {
            'filters': [{'field': {'kind': 'builtin', 'name': 'title'}, 'op': 'equals', 'value': 'A1'}],
            'summaries': _all_ops(),
        }, self.editor)
        zm = _summary_map(zero['summaries']['filtered'])
        self.assertEqual((zm[('amount', 'sum')]['value'], zm[('amount', 'avg')]['value'],
                          zm[('amount', 'populated_count')]['value']), ('0', '0', 1))
        self.assertEqual((zm[('score', 'sum')]['value'], zm[('score', 'populated_count')]['value']),
                         ('0', 1))

        # All-empty matched rows return null aggregates and a zero count, not 0 sums.
        empty = self.query_collection(did, {
            'filters': [{'field': {'kind': 'builtin', 'name': 'title'}, 'op': 'equals', 'value': 'B2'}],
            'summaries': _all_ops(),
        }, self.editor)
        em = _summary_map(empty['summaries']['filtered'])
        for pid in ('amount', 'score'):
            self.assertIsNone(em[(pid, 'sum')]['value'])
            self.assertIsNone(em[(pid, 'avg')]['value'])
            self.assertEqual(em[(pid, 'sum')]['populated_count'], 0)
            self.assertEqual(em[(pid, 'avg')]['populated_count'], 0)
            self.assertEqual(em[(pid, 'populated_count')]['value'], 0)
            self.assertEqual(em[(pid, 'populated_count')]['populated_count'], 0)

        # No matched rows produces the same empty semantics.
        none = self.query_collection(did, {
            'filters': [{'field': {'kind': 'builtin', 'name': 'title'}, 'op': 'equals', 'value': 'Missing'}],
            'summaries': _all_ops(),
        }, self.editor)
        self.assertEqual(none['matched_count'], 0)
        nm = _summary_map(none['summaries']['filtered'])
        self.assertIsNone(nm[('amount', 'sum')]['value'])
        self.assertIsNone(nm[('amount', 'avg')]['value'])
        self.assertEqual(nm[('amount', 'populated_count')]['value'], 0)

        # Active filters apply to summaries before pagination.
        filtered_a = self.query_collection(did, {
            'filters': [{'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'A'}],
            'limit': 1,
            'page': 2,
            'summaries': _all_ops(),
        }, self.editor)
        fa = _summary_map(filtered_a['summaries']['filtered'])
        self.assertEqual(fa[('amount', 'populated_count')]['value'], 5)
        self.assertEqual(fa[('amount', 'sum')]['value'], '18.3')
        self.assertEqual(fa[('amount', 'avg')]['value'], '3.66')
        self.assertEqual(fa[('score', 'populated_count')]['value'], 3)
        self.assertEqual(fa[('score', 'sum')]['value'], '3.5')
        self.assertEqual(fa[('score', 'avg')]['value'], '1.166666666666666666666666666666667')

        filtered_b = self.query_collection(did, {
            'filters': [{'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'B'}],
            'summaries': _all_ops(),
        }, self.editor)
        fb = _summary_map(filtered_b['summaries']['filtered'])
        self.assertEqual(fb[('amount', 'populated_count')]['value'], 1)
        self.assertEqual(fb[('amount', 'sum')]['value'], '5')
        self.assertEqual(fb[('amount', 'avg')]['value'], '5')
        self.assertEqual(fb[('score', 'populated_count')]['value'], 1)

    def test_grouped_summaries_cover_filtered_authorized_rows(self):
        did = self._seed_metrics()
        grouped = self.query_collection(did, {
            'group_by': 'status',
            'limit': 2,
            'page': 2,
            'summaries': _all_ops(),
        }, self.editor)
        self.assertEqual([g['key'] for g in grouped['group_totals']], ['A', 'B'])
        self.assertEqual([g['key'] for g in grouped['summaries']['groups']], ['A', 'B'])
        filtered = _summary_map(grouped['summaries']['filtered'])
        self.assertEqual(filtered[('amount', 'populated_count')]['value'], 6)
        groups = {g['key']: _summary_map(g['summaries']) for g in grouped['summaries']['groups']}
        a = groups['A']
        self.assertEqual(a[('amount', 'populated_count')]['value'], 5)
        self.assertEqual(a[('amount', 'sum')]['value'], '18.3')
        self.assertEqual(a[('amount', 'avg')]['value'], '3.66')
        self.assertEqual(a[('amount', 'avg')]['populated_count'], 5)
        self.assertEqual(a[('score', 'populated_count')]['value'], 3)
        self.assertEqual(a[('score', 'sum')]['value'], '3.5')
        b = groups['B']
        self.assertEqual(b[('amount', 'populated_count')]['value'], 1)
        self.assertEqual(b[('amount', 'sum')]['value'], '5')
        self.assertEqual(b[('amount', 'avg')]['value'], '5')
        self.assertEqual(b[('score', 'populated_count')]['value'], 1)
        self.assertEqual(b[('score', 'sum')]['value'], '10')

        # Selected group paging keeps group and filtered summary totals stable.
        selected = self.query_collection(did, {
            'group_by': 'status',
            'group_key': 'A',
            'limit': 1,
            'page': 2,
            'summaries': _all_ops(),
        }, self.editor)
        self.assertEqual(selected['matched_count'], 5)
        self.assertEqual([g['key'] for g in selected['summaries']['groups']], ['A', 'B'])
        self.assertEqual(selected['summaries'], grouped['summaries'])

        # Filters intersect both filtered and per-group summaries.
        filtered = self.query_collection(did, {
            'filters': [{'field': {'kind': 'property', 'id': 'status'}, 'op': 'equals', 'value': 'B'}],
            'group_by': 'status',
            'summaries': _all_ops(),
        }, self.editor)
        self.assertEqual([g['key'] for g in filtered['summaries']['groups']], ['B'])
        b_filtered = _summary_map(filtered['summaries']['groups'][0]['summaries'])
        self.assertEqual(b_filtered[('amount', 'sum')]['value'], '5')
        self.assertEqual(b_filtered[('amount', 'populated_count')]['value'], 1)

    def test_duplicate_and_linked_effective_row_semantics(self):
        db = self.create_db('Duplicates', [
            {'id': 'amount', 'name': 'Amount', 'type': 'number'},
        ])
        did = db['id']
        linked = self.add_row(did, 'Source', {'amount': 3}, create_document=True)
        meta = self.db_meta(did)
        standalone_dup = self.routes['duplicate_item'](did, linked['id'], {
            'expected_item_rev': linked['rev'],
            'expected_collection_rev': int(meta['rev']),
            'expected_note_rev': linked['note_rev'],
            'expected_properties_rev': linked['properties_rev'],
            'create_document': False,
        }, self.owner)['item']
        linked_dup = self.routes['duplicate_item'](did, linked['id'], {
            'expected_item_rev': linked['rev'],
            'expected_collection_rev': int(self.db_meta(did)['rev']),
            'expected_note_rev': linked['note_rev'],
            'expected_properties_rev': linked['properties_rev'],
            'create_document': True,
        }, self.owner)['item']
        self.assertIsNone(standalone_dup['note_id'])
        self.assertIsNotNone(linked_dup['note_id'])
        summaries = [{'property_id': 'amount', 'op': 'sum'},
                     {'property_id': 'amount', 'op': 'avg'},
                     {'property_id': 'amount', 'op': 'populated_count'}]
        for limit in (1, 2, 50):
            result = self.query_collection(did, {'limit': limit, 'summaries': summaries}, self.owner)
            entries = _summary_map(result['summaries']['filtered'])
            self.assertEqual(entries[('amount', 'populated_count')]['value'], 3)
            self.assertEqual(entries[('amount', 'sum')]['value'], '9')
            self.assertEqual(entries[('amount', 'avg')]['value'], '3')
        # Updating the canonical linked note changes only its effective row.
        updated = self.routes['update_note_properties'](
            linked['note_id'], {'properties': {'amount': 10}, 'expected_rev': 1}, self.owner)
        self.assertTrue(updated['changed'])
        result = self.query_collection(did, {'summaries': summaries}, self.owner)
        entries = _summary_map(result['summaries']['filtered'])
        self.assertEqual(entries[('amount', 'populated_count')]['value'], 3)
        self.assertEqual(entries[('amount', 'sum')]['value'], '16')
        self.assertEqual(entries[('amount', 'avg')]['value'], '5.333333333333333333333333333333333')

    def test_acl_hidden_revoked_ancestor_share_and_cross_workspace_zero_leakage(self):
        db = self.create_db('ACL', [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]},
            {'id': 'amount', 'name': 'Amount', 'type': 'number'},
        ])
        did = db['id']
        self.add_row(did, 'Standalone', {'status': 'A', 'amount': 5})
        live = self.make_note('Live')
        self.link_row(did, live, {'status': 'A', 'amount': 10},
                      physical={'status': 'A', 'amount': 999})
        hidden = self.make_note('Hidden', restricted=True)
        self.link_row(did, hidden, {'status': 'B', 'amount': 100},
                      physical={'status': 'B', 'amount': 999})
        parent = self.make_note('Restricted parent', restricted=True)
        child = self.make_note('Child under restricted', parent_id=parent)
        self.link_row(did, child, {'status': 'B', 'amount': 1000},
                      physical={'status': 'B', 'amount': 999})
        shared = self.make_note('Shared', restricted=True)
        self.link_row(did, shared, {'status': 'B', 'amount': 50},
                      physical={'status': 'B', 'amount': 999})
        with self.db() as c:
            c.execute(
                "INSERT INTO note_shares(note_id,user_id,role,created_by) "
                "VALUES(%s,%s,'viewer',%s)",
                (shared, self.editor_uid, self.scope.principal.user_id),
            )
        deleted = self.make_note('Deleted', deleted=True)
        self.link_row(did, deleted, {'status': 'B', 'amount': 500},
                      physical={'status': 'B', 'amount': 999})

        summaries = [
            {'property_id': 'amount', 'op': 'sum'},
            {'property_id': 'amount', 'op': 'avg'},
            {'property_id': 'amount', 'op': 'populated_count'},
        ]

        def summary_for(who):
            result = self.query_collection(
                did, {'group_by': 'status', 'summaries': summaries}, who)
            return _summary_map(result['summaries']['filtered']), result

        editor_entries, editor_result = summary_for(self.editor)
        self.assertEqual(editor_entries[('amount', 'populated_count')]['value'], 3)
        self.assertEqual(editor_entries[('amount', 'sum')]['value'], '65')
        self.assertEqual(editor_entries[('amount', 'avg')]['value'], '21.66666666666666666666666666666667')
        self.assertEqual(editor_entries[('amount', 'avg')]['populated_count'], 3)
        self.assertEqual(editor_result['item_count'], 3)
        self.assertEqual([g['key'] for g in editor_result['group_totals']], ['A', 'B'])
        editor_groups = {
            g['key']: _summary_map(g['summaries']) for g in editor_result['summaries']['groups']
        }
        self.assertEqual(editor_groups['A'][('amount', 'sum')]['value'], '15')
        self.assertEqual(editor_groups['B'][('amount', 'sum')]['value'], '50')
        self.assertEqual(editor_groups['B'][('amount', 'populated_count')]['value'], 1)

        viewer_entries, viewer_result = summary_for(self.viewer)
        # Viewer lacks the direct share and never sees restricted/ancestor/deleted rows.
        self.assertEqual(viewer_entries[('amount', 'populated_count')]['value'], 2)
        self.assertEqual(viewer_entries[('amount', 'sum')]['value'], '15')
        self.assertEqual(viewer_entries[('amount', 'avg')]['value'], '7.5')
        self.assertEqual(viewer_result['item_count'], 2)
        self.assertEqual([g['key'] for g in viewer_result['group_totals']], ['A'])

        owner_entries, _ = summary_for(self.owner)
        # Owner sees all non-deleted authorized rows; deleted rows never fall back.
        self.assertEqual(owner_entries[('amount', 'populated_count')]['value'], 5)
        self.assertEqual(owner_entries[('amount', 'sum')]['value'], '1165')
        self.assertEqual(owner_entries[('amount', 'avg')]['value'], '233')

        # Revoking the direct share removes the row from summaries immediately.
        with self.db() as c:
            c.execute(
                'DELETE FROM note_shares WHERE note_id=%s AND user_id=%s',
                (shared, self.editor_uid),
            )
        revoked_entries, revoked_result = summary_for(self.editor)
        self.assertEqual(revoked_entries[('amount', 'populated_count')]['value'], 2)
        self.assertEqual(revoked_entries[('amount', 'sum')]['value'], '15')
        self.assertEqual(revoked_entries[('amount', 'avg')]['value'], '7.5')
        self.assertEqual(revoked_result['item_count'], 2)
        self.assertEqual([g['key'] for g in revoked_result['group_totals']], ['A'])

        # Cross-workspace collections and rows remain inaccessible to default workspace users.
        foreign_db = self.create_db('Foreign ACL', [
            {'id': 'amount', 'name': 'Amount', 'type': 'number'},
        ], who=self.foreign)
        self.add_row(foreign_db['id'], 'Foreign row', {'amount': 777}, who=self.foreign)
        with self.assertRaises(HTTPException) as foreign_err:
            self.query_collection(
                foreign_db['id'], {'summaries': summaries}, self.editor)
        self.assertEqual(foreign_err.exception.status_code, 404)

        # Revoked workspace membership denies the whole request before aggregation.
        with self.db() as c:
            c.execute(
                'DELETE FROM workspace_members WHERE workspace_id=%s AND user_id=%s',
                (DEFAULT, self.editor_uid),
            )
        with self.assertRaises(HTTPException) as member_err:
            self.query_collection(did, {'summaries': summaries}, self.editor)
        self.assertEqual(member_err.exception.status_code, 403)

    def test_summary_validation_errors_backward_compat_and_property_lifecycle(self):
        props = [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'A', 'color': 'gray'}]},
            {'id': 'amount', 'name': 'Amount', 'type': 'number'},
            {'id': 'label', 'name': 'Label', 'type': 'text'},
        ]
        db = self.create_db('Validation', props)
        did = db['id']
        self.add_row(did, 'Row', {'status': 'A', 'amount': 7, 'label': 'x'})
        plain = self.query_collection(did, {}, self.viewer)
        self.assertEqual(set(plain), {
            'collection', 'items', 'page', 'page_size', 'item_count', 'document_count',
            'matched_count', 'has_more', 'group_totals', 'rev', 'content_rev',
        })
        self.assertNotIn('summaries', plain)
        explicit_none = self.query_collection(did, {'summaries': None}, self.viewer)
        self.assertNotIn('summaries', explicit_none)
        empty = self.query_collection(did, {'summaries': []}, self.viewer)
        self.assertEqual(empty['summaries'], {'filtered': [], 'groups': []})
        none_op = self.query_collection(did, {
            'summaries': [{'property_id': 'amount', 'op': 'none'}],
        }, self.viewer)
        self.assertEqual(none_op['summaries'], {'filtered': [], 'groups': []})

        bad_bodies = [
            {'summaries': {'amount': 'sum'}},
            {'summaries': 'sum'},
            {'summaries': [None]},
            {'summaries': [{'property_id': 'amount'}]},
            {'summaries': [{'property_id': 'amount', 'op': 'SUM'}]},
            {'summaries': [{'property_id': 'amount', 'op': 'sum(amount)'}]},
            {'summaries': [{'property_id': 'amount', 'op': 'sum', 'formula': 'amount'}]},
            {'summaries': [{'property_id': 'label', 'op': 'sum'}]},
            {'summaries': [{'property_id': 'status', 'op': 'populated_count'}]},
            {'summaries': [{'property_id': 'missing', 'op': 'sum'}]},
            {'summaries': [{'property_id': 'amount', 'op': 'sum'}] * 2},
        ]
        for body in bad_bodies:
            with self.subTest(body=body), self.assertRaises(ValueError) as err:
                self.query_collection(did, body, self.viewer)
            self.assertNotIn('sum(amount)', str(err.exception))

        other = self.create_db('Other', [
            {'id': 'other_amount', 'name': 'Other amount', 'type': 'number'},
        ])
        with self.assertRaisesRegex(ValueError, 'Unknown summary property'):
            self.query_collection(
                did, {'summaries': [{'property_id': 'other_amount', 'op': 'sum'}]}, self.viewer)

        # Removing a collection property makes its old ID invalid for summaries.
        removed = self.update_collection(did, {
            'properties': [p for p in props if p['id'] != 'amount'],
            'expected_collection_rev': int(self.db_meta(did)['rev']),
        })
        self.assertNotIn('amount', [p['id'] for p in removed['properties']])
        with self.assertRaisesRegex(ValueError, 'Unknown summary property'):
            self.query_collection(
                did, {'summaries': [{'property_id': 'amount', 'op': 'sum'}]}, self.viewer)
        # A deleted/removed field also invalidates a cross-collection query reference.
        with self.assertRaisesRegex(ValueError, 'Unknown summary property'):
            self.query_collection(
                did, {'summaries': [{'property_id': 'other_amount', 'op': 'avg'}]}, self.viewer)
        # Valid query on the other collection still works without cross collection ID reuse.
        self.add_row(other['id'], 'Other row', {'other_amount': 2.5})
        other_result = self.query_collection(other['id'], {
            'summaries': [
                {'property_id': 'other_amount', 'op': 'sum'},
                {'property_id': 'other_amount', 'op': 'avg'},
                {'property_id': 'other_amount', 'op': 'populated_count'},
            ],
        }, self.viewer)
        values = _summary_map(other_result['summaries']['filtered'])
        self.assertEqual(values[('other_amount', 'sum')]['value'], '2.5')
        self.assertEqual(values[('other_amount', 'avg')]['value'], '2.5')
        self.assertEqual(values[('other_amount', 'populated_count')]['value'], 1)

    def test_saved_view_summary_preferences_persist_in_view_jsonb_and_rewrite(self):
        props = [
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                {'value': 'A', 'color': 'gray'}, {'value': 'B', 'color': 'blue'}]},
            {'id': 'amount', 'name': 'Amount', 'type': 'number'},
            {'id': 'score', 'name': 'Score', 'type': 'number'},
        ]
        db = self.create_db('Saved summary prefs', props)
        did = db['id']
        self.add_row(did, 'A row', {'status': 'A', 'amount': 2, 'score': 3})
        view = {
            'id': 'saved-summary-view', 'name': 'Saved summary', 'kind': 'table',
            'visible_properties': ['status', 'amount', 'score'], 'widths': {},
            'filters': [], 'filter_match': 'and', 'sorts': [],
            'group_by': 'status', 'date_property_id': None,
            'summaries': [
                {'property_id': 'amount', 'op': 'sum'},
                {'property_id': 'score', 'op': 'none'},
                {'property_id': 'score', 'op': 'avg'},
            ],
        }
        saved = self.update_collection(did, {
            'views': [view], 'default_view_id': 'saved-summary-view',
            'expected_collection_rev': int(self.db_meta(did)['rev']),
        }, self.owner)
        self.assertEqual(saved['rev'], 2)
        self.assertEqual(saved['views'][0]['summaries'], [
            {'property_id': 'amount', 'op': 'sum'},
            {'property_id': 'score', 'op': 'avg'},
        ])
        with self.db() as c:
            stored = c.execute(
                'SELECT views FROM collections WHERE id=%s', (did,)
            ).fetchone()['views']
        self.assertEqual(stored[0]['summaries'], [
            {'property_id': 'amount', 'op': 'sum'},
            {'property_id': 'score', 'op': 'avg'},
        ])
        loaded = self.routes['get_collection'](did, self.viewer)
        self.assertEqual(loaded['collection']['views'][0]['summaries'], [
            {'property_id': 'amount', 'op': 'sum'},
            {'property_id': 'score', 'op': 'avg'},
        ])
        # Querying by saved view id honors the request summaries contract.
        result = self.query_collection(did, {
            'view_id': 'saved-summary-view',
            'summaries': saved['views'][0]['summaries'],
        }, self.viewer)
        filtered = _summary_map(result['summaries']['filtered'])
        self.assertEqual(filtered[('amount', 'sum')]['value'], '2')

        # Invalid saved summary configs are rejected without any write.
        bad_summaries = (
            [{'property_id': 'status', 'op': 'sum'}],
            [{'property_id': 'missing', 'op': 'sum'}],
            [{'property_id': 'amount', 'op': 'SUM'}],
            [{'property_id': 'amount', 'op': 'sum'}, {'property_id': 'amount', 'op': 'avg'}],
            [{'property_id': 'amount', 'op': 'sum', 'formula': 'amount'}],
        )
        for bad in bad_summaries:
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                self.update_collection(did, {
                    'views': [dict(view, summaries=bad)],
                    'expected_collection_rev': int(self.db_meta(did)['rev']),
                }, self.owner)
        with self.db() as c:
            unchanged = c.execute(
                'SELECT rev, views FROM collections WHERE id=%s', (did,)
            ).fetchone()
        self.assertEqual(int(unchanged['rev']), 2)
        self.assertEqual(unchanged['views'][0]['summaries'], [
            {'property_id': 'amount', 'op': 'sum'},
            {'property_id': 'score', 'op': 'avg'},
        ])

        # Removing a numeric property rewrites away its saved summary preference.
        cleaned = self.update_collection(did, {
            'properties': [p for p in props if p['id'] != 'amount'],
            'expected_collection_rev': int(self.db_meta(did)['rev']),
        }, self.owner)
        self.assertEqual(cleaned['views'][0]['summaries'], [
            {'property_id': 'score', 'op': 'avg'},
        ])

    def test_http_query_summaries_exact_decimal_strings_filtered_and_grouped(self):
        if not shutil.which('node'):
            self.skipTest('node is required for JSON.parse regression check')
        summaries = [
            {'property_id': 'amount', 'op': 'sum'},
            {'property_id': 'amount', 'op': 'avg'},
            {'property_id': 'amount', 'op': 'populated_count'},
        ]
        cases = [
            ('cent', [1000000000000000, 0.01],
             '1000000000000000.01', '500000000000000.005'),
            ('huge-finite', [1e308, 1e308],
             '2' + ('0' * 308), '1' + ('0' * 308)),
            ('large-integer', [10 ** 20, 1],
             '100000000000000000001', '50000000000000000000.5'),
            ('repeating', [1, 1, 2],
             '4', '1.' + ('3' * 33)),
        ]

        def override_current(request: Request):
            return {
                'csrf': 'ok',
                'scope': AccessScope(
                    Principal(self.editor_uid, DEFAULT),
                    state=request.scope.get('state', {}),
                ),
            }

        headers = {'origin': self.main.ORIGIN, 'x-csrf': 'ok'}
        with patch.dict(self.main.app.dependency_overrides, {self.main.current: override_current}):
            client = TestClient(self.main.app, base_url=self.main.ORIGIN, headers=headers)
            try:
                for name, values, expected_sum, expected_avg in cases:
                    db = self.create_db(f'Exact {name}', [
                        {'id': 'status', 'name': 'Status', 'type': 'select', 'options': [
                            {'value': 'All', 'color': 'gray'}]},
                        {'id': 'amount', 'name': 'Amount', 'type': 'number'},
                    ])
                    did = db['id']
                    for index, value in enumerate(values):
                        self.add_row(did, f'{name} {index}', {'status': 'All', 'amount': value})
                    meta = self.db_meta(did)
                    url = f'/api/collections/{did}/query'
                    body = {
                        'expected_collection_rev': int(meta['rev']),
                        'expected_content_rev': int(meta['content_rev']),
                        'summaries': summaries,
                    }
                    filtered_response = client.post(url, json={**body, 'limit': 1})
                    self.assertEqual(filtered_response.status_code, 200, filtered_response.text)
                    filtered_payload = filtered_response.json()
                    filtered = _summary_map(filtered_payload['summaries']['filtered'])
                    self.assertEqual(filtered[('amount', 'sum')]['value'], expected_sum)
                    self.assertEqual(filtered[('amount', 'avg')]['value'], expected_avg)
                    self.assertEqual(filtered[('amount', 'sum')]['populated_count'], 2 if len(values) == 2 else 3)
                    self.assertEqual(filtered[('amount', 'avg')]['populated_count'], 2 if len(values) == 2 else 3)
                    self.assertEqual(
                        filtered[('amount', 'populated_count')]['value'], 2 if len(values) == 2 else 3)
                    self.assertIsInstance(filtered[('amount', 'sum')]['value'], str)
                    self.assertIsInstance(filtered[('amount', 'avg')]['value'], str)

                    grouped_response = client.post(
                        url, json={**body, 'group_by': 'status', 'limit': 1, 'page': 2})
                    self.assertEqual(grouped_response.status_code, 200, grouped_response.text)
                    grouped_payload = grouped_response.json()
                    self.assertEqual(
                        [g['key'] for g in grouped_payload['summaries']['groups']], ['All'])
                    grouped = _summary_map(grouped_payload['summaries']['groups'][0]['summaries'])
                    self.assertEqual(grouped[('amount', 'sum')]['value'], expected_sum)
                    self.assertEqual(grouped[('amount', 'avg')]['value'], expected_avg)
                    self.assertEqual(grouped[('amount', 'sum')]['populated_count'], len(values))
                    self.assertEqual(grouped[('amount', 'populated_count')]['value'], len(values))
                    if name == 'huge-finite':
                        script = r"""
const fs = require('fs');
const data = JSON.parse(fs.readFileSync(0, 'utf8'));
const sum = '2' + '0'.repeat(308);
const avg = '1' + '0'.repeat(308);
function inspect(entries) {
  const by = Object.fromEntries(entries.map((e) => [e.property_id + ':' + e.op, e]));
  if (typeof by['amount:sum'].value !== 'string' || typeof by['amount:avg'].value !== 'string') {
    throw new Error('summary values must parse as JSON strings');
  }
  if (by['amount:sum'].value !== sum) throw new Error('sum mismatch');
  if (by['amount:avg'].value !== avg) throw new Error('avg mismatch');
  if (by['amount:populated_count'].value !== 2) throw new Error('count mismatch');
}
inspect(data.summaries.filtered);
if (data.summaries.groups.length !== 1 || data.summaries.groups[0].key !== 'All') {
  throw new Error('group mismatch');
}
inspect(data.summaries.groups[0].summaries);
process.stdout.write('ok');
"""
                        checked = subprocess.run(
                            ['node', '-e', script],
                            input=grouped_response.text,
                            text=True,
                            capture_output=True,
                            check=False,
                        )
                        self.assertEqual(checked.returncode, 0, checked.stderr)
                        self.assertEqual(checked.stdout, 'ok')
                    if name == 'cent':
                        bad = client.post(url, json={
                            **body,
                            'summaries': [{'property_id': 'amount', 'op': 'sum(values)'}],
                        })
                        self.assertEqual(bad.status_code, 400)
                        self.assertEqual(bad.json(), {'detail': 'Invalid summary operation'})
                        self.assertEqual(bad.headers.get('cache-control'), 'no-store')
                        self.assertNotIn('sum(values)', bad.text)
                        bad_view = client.put(f'/api/collections/{did}', json={
                            'expected_collection_rev': int(meta['rev']),
                            'views': [{
                                'id': 'saved', 'name': 'Saved', 'kind': 'table',
                                'visible_properties': ['status', 'amount'], 'widths': {},
                                'filters': [], 'filter_match': 'and', 'sorts': [],
                                'group_by': None, 'date_property_id': None,
                                'summaries': [{'property_id': 'status', 'op': 'sum'}],
                            }],
                        })
                        self.assertEqual(bad_view.status_code, 400)
                        self.assertEqual(
                            bad_view.json(), {'detail': 'Summary property must be numeric'})
            finally:
                client.close()


if __name__ == '__main__':
    import unittest
    unittest.main()
