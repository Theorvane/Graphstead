"""Pure parser and lineage fixture coverage for durable heading anchors."""
from hashlib import sha256
import unittest

from app.domain.heading_anchors import (
    PARSER_VERSION, LineageGap, PreviousAnchor, baseline_decision,
    parse_headings, reconcile_lineage,
)


def anchors_for(doc, ids):
    return [
        PreviousAnchor(str(ids[i]), heading.start, heading.end,
                       heading.section_end, heading.level)
        for i, heading in enumerate(doc.headings)
    ]


class HeadingParserTests(unittest.TestCase):
    def test_parser_preserves_bom_crlf_nfd_korean_fences_and_unsupported_syntax(self):
        body = (
            '\ufeff# 제목\r\n'
            '본문 Cafe\u0301\r\n\r\n'
            '## 하위\r\n'
            '```markdown\r\n'
            '# 가짜 제목\r\n'
            '```\r\n\r\n'
            'Setext 제목\r\n'
            '===\r\n\r\n'
            '#NoSpace\r\n'
            '    # 들여쓰기\r\n'
            '> # 인용\r\n\r\n'
            '# Cafe\u0301\r\n'
            '# Café\r\n'
            '# 중복\r\nA\r\n'
            '# 중복\r\nB\r\n'
        )
        doc = parse_headings(body)
        self.assertEqual(doc.source, body.encode('utf-8'))
        self.assertEqual(doc.source_hash, sha256(doc.source).hexdigest())
        self.assertEqual(PARSER_VERSION, 'heading-anchors-v1')
        self.assertEqual(
            [h.title for h in doc.headings],
            ['제목', '하위', 'Setext 제목', 'Cafe\u0301', 'Café', '중복', '중복'],
        )
        # The BOM occupies the first three bytes; offsets refer to heading bytes.
        self.assertEqual(doc.headings[0].start, 3)
        self.assertEqual(
            doc.source[doc.headings[0].start:doc.headings[0].end],
            '# 제목'.encode('utf-8'),
        )
        self.assertEqual(
            doc.source[doc.headings[2].start:doc.headings[2].end],
            'Setext 제목\r\n==='.encode('utf-8'),
        )
        # CRLF and NFD remain byte-exact in slices and hashes.
        self.assertEqual(
            doc.source[doc.headings[0].start:doc.headings[0].section_end],
            ('# 제목\r\n본문 Cafe\u0301\r\n\r\n## 하위\r\n'
             '```markdown\r\n# 가짜 제목\r\n```\r\n\r\n').encode('utf-8'),
        )
        self.assertNotEqual(doc.headings[3].title, doc.headings[4].title)
        self.assertEqual(
            doc.headings[3].body_digest,
            sha256(doc.source[
                doc.headings[3].end:doc.headings[3].section_end
            ]).hexdigest(),
        )
        # Duplicate headings keep distinct byte starts and section ends.
        self.assertNotEqual(doc.headings[5].start, doc.headings[6].start)
        self.assertEqual(doc.headings[5].section_end, doc.headings[6].start)

    def test_parser_setext_and_empty_atx_headings(self):
        doc = parse_headings('#\n\nTitle\n---\n\nSub\n===\n')
        self.assertEqual([h.title for h in doc.headings], ['', 'Title', 'Sub'])
        self.assertEqual([h.level for h in doc.headings], [1, 2, 1])
        self.assertEqual(
            doc.source[doc.headings[1].start:doc.headings[1].end],
            b'Title\n---',
        )


class HeadingLineageTests(unittest.TestCase):
    def test_body_edit_reorder_rename_and_unique_subtree(self):
        old = parse_headings('# Alpha\none\n# Beta\ntwo\n# Gamma\nthree')
        old_anchors = anchors_for(old, ['a1', 'a2', 'a3'])
        new = parse_headings('# Gamma\nthree edited\n# Beta\ntwo\n# Alpha\none')
        decision = reconcile_lineage(old, old_anchors, new)
        self.assertEqual(
            [(m.heading_index, m.anchor_id) for m in decision.new_headings],
            [(0, 'a3'), (1, 'a2'), (2, 'a1')],
        )
        self.assertEqual(decision.retired, ())

        renamed = parse_headings('# Uno\none\n# Beta\ntwo')
        old2 = parse_headings('# Alpha\none\n# Beta\ntwo')
        d2 = reconcile_lineage(old2, anchors_for(old2, ['a1', 'a2']), renamed)
        self.assertEqual([m.anchor_id for m in d2.new_headings], ['a1', 'a2'])
        self.assertEqual(
            [m.match_reason for m in d2.new_headings],
            ['subtree', 'unchanged'],
        )

        old3 = parse_headings('# Parent\nBody\n## Child\nC')
        new3 = parse_headings('# Renamed\nBody\n## Child\nC')
        d3 = reconcile_lineage(old3, anchors_for(old3, ['p', 'c']), new3)
        self.assertEqual([m.anchor_id for m in d3.new_headings], ['p', 'c'])
        self.assertEqual(d3.retired, ())

    def test_duplicate_titles_never_match_by_title_or_ordinal(self):
        old = parse_headings('# Same\nAlpha\n# Same\nBeta')
        old_anchors = anchors_for(old, ['a1', 'a2'])
        new = parse_headings('# Same\nAlpha edited\n# Same\nBeta')
        decision = reconcile_lineage(old, old_anchors, new)
        self.assertEqual(
            [m.anchor_id for m in decision.new_headings], [None, 'a2'],
        )
        self.assertEqual(
            [(r.anchor_id, r.state, r.reason) for r in decision.retired],
            [('a1', 'ambiguous', 'duplicate')],
        )

        same_body_old = parse_headings('# Same\nAlpha\n# Same\nAlpha\n')
        same_body_new = parse_headings('# One\nAlpha\n# Two\nAlpha\n')
        decision2 = reconcile_lineage(
            same_body_old, anchors_for(same_body_old, ['a1', 'a2']),
            same_body_new,
        )
        self.assertEqual([m.anchor_id for m in decision2.new_headings], [None, None])
        self.assertEqual(
            {(r.anchor_id, r.state) for r in decision2.retired},
            {('a1', 'ambiguous'), ('a2', 'ambiguous')},
        )

    def test_conflicting_evidence_is_rejected_and_missing_mapping_gap(self):
        old = parse_headings('# Alpha\none\n# Beta\n')
        old_anchors = anchors_for(old, ['a1', 'a2'])
        new = parse_headings('# Alpha\ntwo\n# Gamma\none\n')
        decision = reconcile_lineage(old, old_anchors, new)
        self.assertEqual([m.anchor_id for m in decision.new_headings], [None, None])
        self.assertEqual(
            [(r.anchor_id, r.state, r.reason) for r in decision.retired],
            [('a1', 'ambiguous', 'conflict'), ('a2', 'ambiguous', 'unresolved')],
        )
        with self.assertRaises(LineageGap):
            reconcile_lineage(parse_headings('# A\nbody'), [], parse_headings('# A\nbody'))

    def test_split_merge_delete_retype_and_identical_restore(self):
        old_split = parse_headings('# One\nAlpha\nBeta')
        new_split = parse_headings('# One\nAlpha\n# Two\nBeta')
        d_split = reconcile_lineage(
            old_split, anchors_for(old_split, ['split1']), new_split,
        )
        self.assertEqual([m.anchor_id for m in d_split.new_headings], [None, None])
        self.assertEqual(
            [(r.anchor_id, r.state, r.reason) for r in d_split.retired],
            [('split1', 'ambiguous', 'split')],
        )
        # Single-line split uses token transfer evidence too.
        word_old = parse_headings('# One\nAlpha Beta')
        word_new = parse_headings('# One\nAlpha\n# Two\nBeta')
        d_words = reconcile_lineage(
            word_old, anchors_for(word_old, ['w1']), word_new,
        )
        self.assertEqual(d_words.retired[0].reason, 'split')
        self.assertEqual([m.anchor_id for m in d_words.new_headings], [None, None])

        old_merge = parse_headings('# One\nAlpha\n# Two\nBeta')
        new_merge = parse_headings('# One\nAlpha\nBeta')
        d_merge = reconcile_lineage(
            old_merge, anchors_for(old_merge, ['m1', 'm2']), new_merge,
        )
        self.assertEqual([m.anchor_id for m in d_merge.new_headings], [None])
        self.assertEqual(
            {(r.anchor_id, r.state, r.reason) for r in d_merge.retired},
            {('m1', 'ambiguous', 'merge'), ('m2', 'ambiguous', 'merge')},
        )

        old_del = parse_headings('# A\nbody')
        gone = parse_headings('')
        d_del = reconcile_lineage(
            old_del, anchors_for(old_del, ['d1']), gone,
        )
        self.assertEqual(d_del.new_headings, ())
        self.assertEqual(
            [(r.anchor_id, r.state, r.reason) for r in d_del.retired],
            [('d1', 'deleted', 'deleted')],
        )
        # A later lookalike only gets a fresh ID; tombstones are not live inputs.
        later = parse_headings('# A\nbody')
        d_later = reconcile_lineage(gone, [], later)
        self.assertEqual(d_later.new_headings[0].anchor_id, None)

        renamed_rewritten = parse_headings('# B\nnew')
        d_rewrite = reconcile_lineage(
            old_del, anchors_for(old_del, ['d1']), renamed_rewritten,
        )
        self.assertEqual([m.anchor_id for m in d_rewrite.new_headings], [None])
        self.assertEqual(d_rewrite.retired[0].state, 'ambiguous')
        self.assertEqual(d_rewrite.retired[0].reason, 'unresolved')

        # Trash restoration with byte-identical content resumes all ranges.
        duplicate_old = parse_headings('# Same\nAlpha\n# Same\nAlpha\n')
        duplicate_ids = anchors_for(duplicate_old, ['r1', 'r2'])
        restored = parse_headings('# Same\nAlpha\n# Same\nAlpha\n')
        d_restore = reconcile_lineage(duplicate_old, duplicate_ids, restored)
        self.assertEqual(
            [m.anchor_id for m in d_restore.new_headings], ['r1', 'r2'],
        )
        self.assertTrue(all(m.match_reason == 'restored' for m in d_restore.new_headings))
        self.assertEqual(baseline_decision(restored).new_headings[0].anchor_id, None)

    def test_unicode_composition_is_not_normalized(self):
        old = parse_headings('# Cafe\u0301\nAlpha\n# Café\nBeta')
        old_anchors = anchors_for(old, ['nfd', 'nfc'])
        new = parse_headings('# Cafe\u0301\nAlpha\n# Café\nBeta')
        decision = reconcile_lineage(old, old_anchors, new)
        self.assertEqual([m.anchor_id for m in decision.new_headings], ['nfd', 'nfc'])
        self.assertEqual(
            [h.title for h in parse_headings(old.source).headings],
            ['Cafe\u0301', 'Café'],
        )


if __name__ == '__main__':
    unittest.main()
