"""Pure validation and canonical decimal coverage for collection numeric summaries."""
import unittest
from decimal import Decimal

from app.domain import collection_rules as rules


class CollectionSummaryValidationTests(unittest.TestCase):
    def setUp(self):
        self.props = {
            'amount': {'id': 'amount', 'name': 'Amount', 'type': 'number'},
            'score': {'id': 'score', 'name': 'Score', 'type': 'number'},
            'status': {'id': 'status', 'name': 'Status', 'type': 'select'},
            'due': {'id': 'due', 'name': 'Due', 'type': 'date'},
            'flag': {'id': 'flag', 'name': 'Flag', 'type': 'checkbox'},
            'note': {'id': 'note', 'name': 'Note', 'type': 'text'},
        }

    def test_allowlisted_operations_and_none_omission(self):
        self.assertEqual(rules.SUMMARY_OPS, {'sum', 'avg', 'populated_count'})
        self.assertEqual(rules.SUMMARY_OPS_OPTIONAL, {'sum', 'avg', 'populated_count', 'none'})
        raw = [
            {'property_id': 'amount', 'op': 'sum'},
            {'property_id': 'amount', 'op': 'avg'},
            {'property_id': 'amount', 'op': 'populated_count'},
            {'property_id': 'score', 'op': 'none'},
            {'property_id': 'score', 'op': 'sum'},
        ]
        self.assertEqual(rules.validate_summaries(raw, self.props), [
            {'property_id': 'amount', 'op': 'sum'},
            {'property_id': 'amount', 'op': 'avg'},
            {'property_id': 'amount', 'op': 'populated_count'},
            {'property_id': 'score', 'op': 'sum'},
        ])
        self.assertIsNone(rules.validate_summaries(None, self.props))
        self.assertEqual(rules.validate_summaries([], self.props), [])
        self.assertEqual(rules.validate_summaries(
            [{'property_id': 'amount', 'op': 'none'}], self.props), [])

    def test_rejects_unknown_operations_and_free_form_payloads(self):
        for bad_op in (
            'SUM', 'count', 'min', 'max', 'median', 'sum(*)' , 'sum(values)',
            '1; DROP TABLE notes', '', None, True, 1, ['sum'], {'op': 'sum'},
        ):
            with self.subTest(op=bad_op):
                with self.assertRaises(ValueError) as err:
                    rules.validate_summaries(
                        [{'property_id': 'amount', 'op': bad_op}], self.props)
                self.assertEqual(str(err.exception), 'Invalid summary operation')
                self.assertNotIn('DROP', str(err.exception))

    def test_rejects_non_numeric_unknown_cross_collection_and_deleted_ids(self):
        for pid in ('status', 'due', 'flag', 'note', 'missing', 'other_collection'):
            with self.subTest(pid=pid):
                with self.assertRaises(ValueError):
                    rules.validate_summaries(
                        [{'property_id': pid, 'op': 'sum'}], self.props)
        for bad_pid in (None, 1, True, ['amount'], {'id': 'amount'}, ''):
            with self.subTest(pid=bad_pid):
                with self.assertRaises(ValueError):
                    rules.validate_summaries(
                        [{'property_id': bad_pid, 'op': 'sum'}], self.props)
        # A property removed from the collection no longer exists in prop_map.
        remaining = dict(self.props)
        remaining.pop('amount')
        with self.assertRaises(ValueError):
            rules.validate_summaries(
                [{'property_id': 'amount', 'op': 'sum'}], remaining)

    def test_exact_canonical_decimal_sum_and_average_contract(self):
        self.assertEqual(rules.SUMMARY_AVG_PRECISION, 34)
        self.assertEqual(rules.SUMMARY_MAX_DIGITS, 4096)
        self.assertEqual(
            rules.canonical_decimal(Decimal('1000000000000000') + Decimal('0.01')),
            '1000000000000000.01',
        )
        self.assertEqual(
            rules.canonical_summary_average(Decimal('1000000000000000.01'), 2),
            '500000000000000.005',
        )
        self.assertEqual(
            rules.canonical_decimal(Decimal('1e308') + Decimal('1e308')),
            '2' + ('0' * 308),
        )
        self.assertEqual(
            rules.canonical_summary_average(Decimal('2e308'), 2),
            '1' + ('0' * 308),
        )
        self.assertEqual(
            rules.canonical_summary_average(Decimal(10 ** 20) + Decimal(1), 2),
            '50000000000000000000.5',
        )
        self.assertEqual(
            rules.canonical_summary_average(Decimal(4), 3),
            '1.333333333333333333333333333333333',
        )
        for raw, expected in (
            (Decimal('0.00'), '0'),
            (Decimal('-0.0'), '0'),
            (Decimal('0.00100'), '0.001'),
            (Decimal('1000.00'), '1000'),
            (Decimal('-12.50'), '-12.5'),
            (Decimal('1E+2'), '100'),
            (Decimal('1E-2'), '0.01'),
        ):
            with self.subTest(raw=raw):
                self.assertEqual(rules.canonical_decimal(raw), expected)
        for bad in (Decimal('NaN'), Decimal('Infinity'), Decimal('-Infinity'), None, True, 1.5):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                rules.canonical_decimal(bad)
        for bad_total, bad_count in (
            (Decimal('1E+5000'), 1),
            (Decimal('1E-5000'), 1),
            (Decimal('1'), 0),
            (Decimal('1'), True),
            (Decimal('NaN'), 1),
        ):
            with self.subTest(total=bad_total, count=bad_count), self.assertRaises(ValueError):
                rules.canonical_summary_average(bad_total, bad_count)
        with self.assertRaisesRegex(ValueError, 'supported decimal precision'):
            rules.canonical_decimal(Decimal('1E+5000'))
        with self.assertRaisesRegex(ValueError, 'supported decimal precision'):
            rules.canonical_decimal(Decimal('1E-5000'))

    def test_rejects_malformed_shapes_duplicates_and_bounds(self):
        bad_payloads = (
            {}, {'amount': 'sum'}, 'sum', 7, True, [None], ['amount'],
            [{'property_id': 'amount'}],
            [{'property_id': 'amount', 'op': 'sum', 'formula': 'amount * 2'}],
            [{'property_id': 'amount', 'op': 'sum', 'extra': True}],
            [{'id': 'amount', 'op': 'sum'}],
            [{'property_id': 'amount', 'op': 'sum'}] * 2,
            [{'property_id': 'amount', 'op': 'none'}] * 2,
            [{'property_id': 'amount', 'op': 'sum'}] * (rules.MAX_SUMMARIES + 1),
        )
        for bad in bad_payloads:
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    rules.validate_summaries(bad, self.props)

    def test_saved_view_summary_preferences_validate_numeric_allowlist_and_none(self):
        props = list(self.props.values())
        base_view = {
            'id': 'view-saved', 'name': 'Saved', 'kind': 'table',
            'visible_properties': ['amount', 'score', 'status'],
            'widths': {}, 'filters': [], 'filter_match': 'and', 'sorts': [],
            'group_by': None, 'date_property_id': None,
            'summaries': [
                {'property_id': 'amount', 'op': 'sum'},
                {'property_id': 'score', 'op': 'none'},
                {'property_id': 'score', 'op': 'avg'},
            ],
        }
        cleaned = rules.validate_views([base_view], props)
        self.assertEqual(cleaned[0]['summaries'], [
            {'property_id': 'amount', 'op': 'sum'},
            {'property_id': 'score', 'op': 'avg'},
        ])
        self.assertIsNone(rules.validate_summaries(None, self.props))
        self.assertEqual(rules.validate_view_summaries(None, self.props), [])
        self.assertEqual(rules.validate_view_summaries(
            [{'property_id': 'amount', 'op': 'none'}], self.props), [])
        # Legacy stored views remain valid and default to no summaries.
        legacy = dict(base_view)
        legacy.pop('summaries')
        legacy['id'] = 'view-legacy'
        self.assertEqual(rules.validate_views([legacy], props)[0]['summaries'], [])

        invalid = (
            [{'property_id': 'amount', 'op': 'sum', 'formula': 'amount'}],
            [{'property_id': 'status', 'op': 'sum'}],
            [{'property_id': 'missing', 'op': 'sum'}],
            [{'property_id': 'amount', 'op': 'SUM'}],
            [{'property_id': 'amount', 'op': 'median'}],
            [{'property_id': 'amount', 'op': 'sum'}, {'property_id': 'amount', 'op': 'avg'}],
            [{'property_id': 'amount', 'op': 'sum'}] * 2,
            'sum', {'amount': 'sum'},
        )
        for bad in invalid:
            with self.subTest(bad=bad):
                view = dict(base_view, summaries=bad)
                with self.assertRaises(ValueError):
                    rules.validate_views([view], props)

        updated_props = [
            {'id': 'score', 'name': 'Score', 'type': 'number'},
            {'id': 'status', 'name': 'Status', 'type': 'select', 'options': []},
        ]
        rewritten = rules.rewrite_views_for_schema(
            [dict(base_view, summaries=[
                {'property_id': 'amount', 'op': 'sum'},
                {'property_id': 'score', 'op': 'avg'},
                {'property_id': 'status', 'op': 'populated_count'},
            ])],
            props,
            updated_props,
            {},
        )
        self.assertEqual(rewritten[0]['summaries'], [
            {'property_id': 'score', 'op': 'avg'},
        ])


if __name__ == '__main__':
    unittest.main()
