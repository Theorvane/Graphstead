"""Bounded typed search filter contracts; no database or network is contacted."""
import unittest
from datetime import datetime, timezone
from uuid import uuid4

from fastapi import HTTPException

from app import read_service

UTC = timezone.utc


class SearchFilterContractTests(unittest.TestCase):
    def test_parses_strict_dates_utc_timestamps_and_combined_filters(self):
        parent = str(uuid4())
        database = str(uuid4())
        parsed = read_service.parse_search_filters({
            'updated_after': '2026-12-01',
            'updated_before': '2026-12-31',
            'source': 'workspace:source-a',
            'parent_id': parent.upper(),
            'collection_id': database,
        })
        self.assertEqual(parsed['updated_after'], datetime(2026, 12, 1, tzinfo=UTC))
        self.assertEqual(
            parsed['updated_before'], datetime(2026, 12, 31, 23, 59, 59, 999999, tzinfo=UTC),
        )
        self.assertEqual(parsed['source'], 'workspace:source-a')
        self.assertEqual(parsed['parent_id'], parent)
        self.assertEqual(parsed['collection_id'], database)
        stamp = read_service.parse_search_filters({
            'updated_after': '2026-12-01T10:20:30.123456Z',
            'updated_before': '2026-12-01T10:20:30.123456Z',
        })
        self.assertEqual(stamp['updated_after'], datetime(2026, 12, 1, 10, 20, 30, 123456, tzinfo=UTC))
        self.assertEqual(stamp['updated_before'], stamp['updated_after'])

    def test_rejects_malformed_inverted_and_unknown_values_with_sanitized_error(self):
        malformed = [
            {'updated_after': '2026-02-30'},
            {'updated_after': '2026-12-01T10:00:00'},
            {'updated_after': '2026-12-01T10:00:00+00:00'},
            {'updated_before': 'not-a-date'},
            {'updated_after': 'secret-date-value'},
            {'updated_after': '2026-12-31', 'updated_before': '2026-12-01'},
            {'updated_after': '2026-12-01T12:00:00Z', 'updated_before': '2026-12-01T11:59:59Z'},
            {'source': 'bad source'},
            {'source': 'x' * 201},
            {'source': 'local-wiki\n'},
            {'parent_id': 'not-a-uuid'},
            {'parent_id': '00000000-0000-0000-0000-00000000000'},
            {'parent_id': 'secret-parent-value'},
            {'collection_id': 'not-a-uuid'},
            {'collection_id': 'secret-database-value'},
            {'source': 7},
            {'parent_id': ['id']},
        ]
        for raw in malformed:
            with self.subTest(raw=raw):
                with self.assertRaises(ValueError) as caught:
                    read_service.parse_search_filters(raw)
                self.assertEqual(str(caught.exception), 'Invalid search filter')
        for raw in (['updated_after=2026-12-01'], 'source=local-wiki'):
            with self.assertRaises(ValueError):
                read_service.parse_search_filters(raw)

    def test_sql_is_parameterized_and_requires_authorized_collection_workspace(self):
        parent = str(uuid4())
        database = str(uuid4())
        parsed = read_service.parse_search_filters({
            'updated_after': '2026-12-01',
            'updated_before': '2026-12-31T12:00:00Z',
            'source': 'local-wiki',
            'parent_id': parent,
            'collection_id': database,
        })
        with self.assertRaises(HTTPException) as denied:
            read_service._search_filter_sql(parsed)
        self.assertEqual(denied.exception.status_code, 400)
        self.assertEqual(denied.exception.detail, 'Invalid search filter')
        workspace = str(uuid4())
        parsed['workspace_id'] = workspace
        sql, params = read_service._search_filter_sql(parsed, 'n')
        self.assertIn('n.updated >= %s', sql)
        self.assertIn('n.updated <= %s', sql)
        self.assertIn('n.source_id = %s', sql)
        self.assertIn('n.parent_id = %s::uuid', sql)
        self.assertIn('ci.note_id=n.id', sql)
        self.assertIn('ci.collection_id=%s::uuid', sql)
        self.assertIn('ci.workspace_id=%s::uuid', sql)
        self.assertIn('n.workspace_id=%s::uuid', sql)
        bare_sql, _ = read_service._search_filter_sql(parsed)
        self.assertIn('notes.parent_id = %s::uuid', bare_sql)
        self.assertIn('ci.note_id=notes.id', bare_sql)
        for raw in ('local-wiki', parent, database, workspace, '2026-12'):
            self.assertNotIn(raw, sql)
        self.assertEqual(len(params), 7)

    def test_empty_filters_preserve_unfiltered_sql_shape(self):
        for raw in (None, {}):
            parsed = read_service.parse_search_filters(raw)
            self.assertEqual(read_service._search_filter_sql(parsed), ('', []))
            self.assertEqual(read_service._search_filter_sql(parsed, 'n'), ('', []))
        self.assertEqual(read_service._search_filter_sql(None), ('', []))

    def test_omitted_filters_are_absent_but_explicit_empty_values_rejected(self):
        omitted = read_service.parse_search_filters({})
        self.assertEqual(read_service.parse_search_filters(None), omitted)
        for key in read_service.SEARCH_FILTER_KEYS:
            self.assertIsNone(omitted[key])
            for value in ('', '   ', '\t'):
                with self.subTest(key=key, value=value):
                    with self.assertRaises(ValueError) as caught:
                        read_service.parse_search_filters({key: value})
                    self.assertEqual(str(caught.exception), 'Invalid search filter')
            with self.assertRaises(ValueError):
                read_service.parse_search_filters({key: None})


if __name__ == '__main__':
    unittest.main()
