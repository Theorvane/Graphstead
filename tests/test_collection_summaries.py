"""Pure validation coverage for collection numeric summary contracts."""
import unittest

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


if __name__ == '__main__':
    unittest.main()
