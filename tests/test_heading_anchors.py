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

    def test_closed_leading_frontmatter_is_skipped_with_bom_crlf_offsets(self):
        prefix = '\ufeff---\r\ntitle: Example\r\n# Metadata\r\nFake Setext\r\n---\r\n'
        body = prefix + '# Real\r\n\r\nAfter\r\n---\r\n'
        doc = parse_headings(body)
        self.assertEqual([h.title for h in doc.headings], ['Real', 'After'])
        self.assertEqual([h.level for h in doc.headings], [1, 2])
        expected_start = len(prefix.encode('utf-8'))
        self.assertEqual(doc.headings[0].start, expected_start)
        self.assertEqual(
            doc.source[doc.headings[0].start:doc.headings[0].end],
            b'# Real',
        )
        # An unclosed leading delimiter is ordinary Markdown, not frontmatter.
        unclosed = parse_headings('---\n# Visible\n')
        self.assertEqual([h.title for h in unclosed.headings], ['Visible'])


class HeadingLineageTests(unittest.TestCase):
    def test_body_edit_reorder_rename_and_unique_subtree(self):
        old = parse_headings('# Alpha\none\n# Beta\ntwo\n# Gamma\nthree\n')
        old_anchors = anchors_for(old, ['a1', 'a2', 'a3'])
        new = parse_headings('# Gamma\nthree edited\n# Beta\ntwo\n# Alpha\none\n')
        decision = reconcile_lineage(old, old_anchors, new)
        self.assertEqual(
            [(m.heading_index, m.anchor_id) for m in decision.new_headings],
            [(0, None), (1, 'a2'), (2, 'a1')],
        )
        self.assertEqual(
            [(r.anchor_id, r.state) for r in decision.retired],
            [('a3', 'ambiguous')],
        )

        renamed = parse_headings('# Uno\none\n# Beta\ntwo')
        old2 = parse_headings('# Alpha\none\n# Beta\ntwo')
        d2 = reconcile_lineage(old2, anchors_for(old2, ['a1', 'a2']), renamed)
        self.assertEqual([m.anchor_id for m in d2.new_headings], ['a1', 'a2'])
        self.assertEqual(
            [m.match_reason for m in d2.new_headings],
            ['subtree', 'unchanged'],
        )

        # An unchanged heading at the same context keeps its ID across a body edit.
        same_context_old = parse_headings('# A\nold\n# B\nstable\n')
        same_context_new = parse_headings('# A\nnew\n# B\nstable\n')
        same_context = reconcile_lineage(
            same_context_old, anchors_for(same_context_old, ['a', 'b']),
            same_context_new,
        )
        self.assertEqual([m.anchor_id for m in same_context.new_headings], ['a', 'b'])
        self.assertEqual(same_context.new_headings[0].match_reason, 'unchanged')

        old3 = parse_headings('# Parent\nBody\n## Child\nC')
        new3 = parse_headings('# Renamed\nBody\n## Child\nC')
        d3 = reconcile_lineage(old3, anchors_for(old3, ['p', 'c']), new3)
        self.assertEqual([m.anchor_id for m in d3.new_headings], ['p', 'c'])
        self.assertEqual(d3.retired, ())

    def test_moved_rewritten_heading_or_child_is_not_matched_by_title_line(self):
        old = parse_headings('# A\nold\n# B\nstable\n')
        new = parse_headings('# B\nstable\n# A\nunrelated\n')
        decision = reconcile_lineage(old, anchors_for(old, ['a', 'b']), new)
        self.assertEqual(
            [(m.heading_index, m.anchor_id) for m in decision.new_headings],
            [(0, 'b'), (1, None)],
        )
        self.assertEqual(
            [(r.anchor_id, r.state) for r in decision.retired],
            [('a', 'ambiguous')],
        )

        old_children = parse_headings(
            '# Parent\npbody\n## Child\nold child body\n# Other\nqbody\n'
        )
        old_child = anchors_for(old_children, ['p', 'child', 'q'])[1]
        new_children = parse_headings(
            '# Parent\npbody\n# Other\nqbody\n## Child\nnew child body\n'
        )
        moved = reconcile_lineage(
            old_children,
            anchors_for(old_children, ['p', 'child', 'q']),
            new_children,
        )
        new_child = next(m for m in moved.new_headings if m.heading_index == 2)
        self.assertIsNone(new_child.anchor_id)
        self.assertIn(
            (old_child.anchor_id, 'ambiguous'),
            [(r.anchor_id, r.state) for r in moved.retired],
        )

    def test_block_move_with_rewritten_heading_and_nested_child_retire(self):
        old = parse_headings(
            '# B\nb\n# A\nold\n# C\nc\n# D\nd\n# E\ne\n'
        )
        new = parse_headings(
            '# C\nc\n# D\nd\n# B\nb\n# A\nunrelated\n# E\ne\n'
        )
        decision = reconcile_lineage(
            old, anchors_for(old, ['b', 'a', 'c', 'd', 'e']), new,
        )
        by_title = {
            new.headings[m.heading_index].title: m.anchor_id
            for m in decision.new_headings
        }
        self.assertIsNone(by_title['A'])
        self.assertEqual(by_title['E'], 'e')
        self.assertIn(
            ('a', 'ambiguous'),
            [(r.anchor_id, r.state) for r in decision.retired],
        )

        root_old = parse_headings(
            '# Root\nroot\n# Left\nleft\n## Group\ng\n### Child\nold\n# Right\nright\n'
        )
        root_new = parse_headings(
            '# Root\nroot\n# Right\nright\n## Group\ng\n### Child\nunrelated\n'
        )
        root_decision = reconcile_lineage(
            root_old,
            anchors_for(root_old, ['root', 'left', 'group', 'child', 'right']),
            root_new,
        )
        root_by_title = {
            root_new.headings[m.heading_index].title: m.anchor_id
            for m in root_decision.new_headings
        }
        self.assertIsNone(root_by_title['Group'])
        self.assertIsNone(root_by_title['Child'])
        retired = {(r.anchor_id, r.state) for r in root_decision.retired}
        self.assertIn(('group', 'ambiguous'), retired)
        self.assertIn(('child', 'ambiguous'), retired)

    def test_rewritten_crossing_move_and_prepended_in_place_edit(self):
        old = parse_headings(
            '# B\nb\n# A\nold\n# C\nc\n# D\nd\n# E\ne\n'
        )
        new = parse_headings(
            '# D\nd\n# A\nunrelated\n# B\nb\n# C\nc\n# E\ne\n'
        )
        decision = reconcile_lineage(
            old, anchors_for(old, ['b', 'a', 'c', 'd', 'e']), new,
        )
        by_title = {
            new.headings[m.heading_index].title: m.anchor_id
            for m in decision.new_headings
        }
        self.assertIsNone(by_title['A'])
        self.assertIn(
            ('a', 'ambiguous'),
            [(r.anchor_id, r.state) for r in decision.retired],
        )

        prepended_old = parse_headings('# B\nb\n# A\nold\n# C\nc\n')
        prepended_new = parse_headings(
            '# New\nn\n# B\nb\n# A\nedited\n# C\nc\n'
        )
        prepended = reconcile_lineage(
            prepended_old,
            anchors_for(prepended_old, ['b', 'a', 'c']),
            prepended_new,
        )
        by_title = {
            prepended_new.headings[m.heading_index].title: m.anchor_id
            for m in prepended.new_headings
        }
        self.assertEqual(by_title['A'], 'a')
        self.assertIsNone(by_title['New'])
        self.assertEqual(prepended.retired, ())

    def test_deep_nested_split_and_merge_preserve_outer_ancestors_and_children(self):
        nested_cases = [
            ['Root'],
            ['Book', 'Root'],
            ['Library', 'Book', 'Root'],
        ]
        for wrappers in nested_cases:
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1

                p_heading = f'{"#" * p_level} P\npbody\n'
                x_heading = f'{"#" * child_level} X\nalpha\n'
                q_heading = f'{"#" * p_level} Q\nqbody\n'
                y_heading = f'{"#" * child_level} Y\nbeta\n'
                split_old_text = prefix + p_heading + x_heading + y_heading
                split_new_text = (
                    prefix + p_heading + x_heading + q_heading + y_heading
                )

                old_split = parse_headings(split_old_text)
                new_split = parse_headings(split_new_text)
                old_ids = {h.title: f'id-{h.title}' for h in old_split.headings}
                split = reconcile_lineage(
                    old_split,
                    anchors_for(old_split, [old_ids[h.title] for h in old_split.headings]),
                    new_split,
                )
                split_by_title = {
                    new_split.headings[m.heading_index].title: m.anchor_id
                    for m in split.new_headings
                }
                for name in wrappers:
                    self.assertEqual(split_by_title[name], f'id-{name}')
                self.assertEqual(split_by_title['X'], 'id-X')
                self.assertEqual(split_by_title['Y'], 'id-Y')
                self.assertIsNone(split_by_title['P'])
                self.assertIsNone(split_by_title['Q'])
                self.assertEqual(
                    [(r.anchor_id, r.state, r.reason) for r in split.retired],
                    [('id-P', 'ambiguous', 'split')],
                )

                old_merge = parse_headings(split_new_text)
                new_merge = parse_headings(split_old_text)
                old_merge_ids = [
                    f'id-{h.title}' for h in old_merge.headings
                ]
                merged = reconcile_lineage(
                    old_merge, anchors_for(old_merge, old_merge_ids), new_merge,
                )
                merged_by_title = {
                    new_merge.headings[m.heading_index].title: m.anchor_id
                    for m in merged.new_headings
                }
                for name in wrappers:
                    self.assertEqual(merged_by_title[name], f'id-{name}')
                self.assertEqual(merged_by_title['X'], 'id-X')
                self.assertEqual(merged_by_title['Y'], 'id-Y')
                self.assertIsNone(merged_by_title['P'])
                retired = {
                    (r.anchor_id, r.state, r.reason) for r in merged.retired
                }
                self.assertEqual(retired, {
                    ('id-P', 'ambiguous', 'merge'),
                    ('id-Q', 'ambiguous', 'merge'),
                })

    def test_pure_parent_rename_preserves_all_ids_at_top_and_nested(self):
        top_old = parse_headings(
            '# P\n## X\nalpha\n## Y\nbeta\n'
        )
        top_new = parse_headings(
            '# Renamed\n## X\nalpha\n## Y\nbeta\n'
        )
        top_decision = reconcile_lineage(
            top_old, anchors_for(top_old, ['p', 'x', 'y']), top_new,
        )
        self.assertEqual(
            [m.anchor_id for m in top_decision.new_headings],
            ['p', 'x', 'y'],
        )
        self.assertEqual(top_decision.retired, ())

        nested_old = parse_headings(
            '# Book\nbook\n## P\n### X\nalpha\n### Y\nbeta\n'
        )
        nested_new = parse_headings(
            '# Book\nbook\n## Renamed\n### X\nalpha\n### Y\nbeta\n'
        )
        nested_decision = reconcile_lineage(
            nested_old,
            anchors_for(nested_old, ['book', 'p', 'x', 'y']),
            nested_new,
        )
        self.assertEqual(
            [m.anchor_id for m in nested_decision.new_headings],
            ['book', 'p', 'x', 'y'],
        )
        self.assertEqual(nested_decision.retired, ())

    def test_reparented_rewritten_child_retires_while_in_place_parent_edit_survives(self):
        old = parse_headings('# Left\nleft\n## Child\nold\n')
        new = parse_headings(
            '# Left\nleft\n# Right\nright\n## Child\nunrelated\n'
        )
        decision = reconcile_lineage(
            old, anchors_for(old, ['left', 'child']), new,
        )
        by_title = {
            new.headings[m.heading_index].title: m.anchor_id
            for m in decision.new_headings
        }
        self.assertEqual(by_title['Left'], 'left')
        self.assertIsNone(by_title['Right'])
        self.assertIsNone(by_title['Child'])
        self.assertIn(
            ('child', 'ambiguous'),
            [(r.anchor_id, r.state) for r in decision.retired],
        )

    def test_prose_plus_child_split_merge_and_renamed_child_transfer(self):
        wrappers = '# Book\nbook\n## Root\nroot\n'
        old_split_text = (
            wrappers + '### P\nprose\n#### Y\nbeta\n'
        )
        new_split_text = (
            wrappers + '### P\nprose\n### Q\nqbody\n#### Y\nbeta\n'
        )
        old_split = parse_headings(old_split_text)
        new_split = parse_headings(new_split_text)
        split = reconcile_lineage(
            old_split,
            anchors_for(old_split, ['book', 'root', 'p', 'y']),
            new_split,
        )
        split_by_title = {
            new_split.headings[m.heading_index].title: m.anchor_id
            for m in split.new_headings
        }
        self.assertEqual(split_by_title['Book'], 'book')
        self.assertEqual(split_by_title['Root'], 'root')
        self.assertIsNone(split_by_title['P'])
        self.assertIsNone(split_by_title['Q'])
        self.assertEqual(split_by_title['Y'], 'y')
        self.assertIn(
            ('p', 'ambiguous', 'split'),
            [(r.anchor_id, r.state, r.reason) for r in split.retired],
        )

        old_merge = parse_headings(new_split_text)
        new_merge = parse_headings(old_split_text)
        merged = reconcile_lineage(
            old_merge,
            anchors_for(old_merge, ['book', 'root', 'p', 'q', 'y']),
            new_merge,
        )
        merged_by_title = {
            new_merge.headings[m.heading_index].title: m.anchor_id
            for m in merged.new_headings
        }
        self.assertEqual(merged_by_title['Book'], 'book')
        self.assertEqual(merged_by_title['Root'], 'root')
        self.assertIsNone(merged_by_title['P'])
        self.assertEqual(merged_by_title['Y'], 'y')
        self.assertEqual(
            {(r.anchor_id, r.state, r.reason) for r in merged.retired},
            {('p', 'ambiguous', 'merge'), ('q', 'ambiguous', 'merge')},
        )

        rename_old = parse_headings(
            '# P\n## X\nalpha\n## Y\nbeta\n'
        )
        rename_new = parse_headings(
            '# P\n## X\nalpha\n# Q\n## New Y\nbeta\n'
        )
        rename_transfer = reconcile_lineage(
            rename_old,
            anchors_for(rename_old, ['p', 'x', 'y']),
            rename_new,
        )
        rename_by_title = {
            rename_new.headings[m.heading_index].title: m.anchor_id
            for m in rename_transfer.new_headings
        }
        self.assertIsNone(rename_by_title['P'])
        self.assertIsNone(rename_by_title['Q'])
        self.assertEqual(rename_by_title['X'], 'x')
        self.assertEqual(rename_by_title['New Y'], 'y')
        self.assertEqual(
            [(r.anchor_id, r.state, r.reason) for r in rename_transfer.retired],
            [('p', 'ambiguous', 'split')],
        )

    def test_sibling_crossing_retires_siblings_but_preserves_enclosing_root(self):
        old = parse_headings('# Root\n## A\nold\n## B\nold2\n')
        new = parse_headings('# Root\n## B\nedited2\n## A\nedited\n')
        decision = reconcile_lineage(
            old, anchors_for(old, ['root', 'a', 'b']), new,
        )
        by_title = {
            new.headings[m.heading_index].title: m.anchor_id
            for m in decision.new_headings
        }
        self.assertEqual(by_title['Root'], 'root')
        self.assertIsNone(by_title['A'])
        self.assertIsNone(by_title['B'])
        self.assertEqual(
            {(r.anchor_id, r.state) for r in decision.retired},
            {('a', 'ambiguous'), ('b', 'ambiguous')},
        )

    def test_edited_retained_child_reveals_split_and_reverse_merge(self):
        for wrappers in ([], ['Root'], ['Book', 'Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                p_heading = f'{"#" * p_level} P\npbody\n'
                x_old = f'{"#" * child_level} X\nalpha\n'
                x_edited = f'{"#" * child_level} X\nalpha edited\n'
                y_heading = f'{"#" * child_level} Y\nbeta\n'
                q_heading = f'{"#" * p_level} Q\nqbody\n'
                split_old_text = prefix + p_heading + x_old + y_heading
                split_new_text = (
                    prefix + p_heading + x_edited + q_heading + y_heading
                )
                merge_old_text = (
                    prefix + p_heading + x_edited + q_heading + y_heading
                )
                merge_new_text = (
                    prefix + p_heading + x_edited + y_heading
                )

                old_split = parse_headings(split_old_text)
                new_split = parse_headings(split_new_text)
                old_ids = [f'id-{h.title}' for h in old_split.headings]
                split = reconcile_lineage(
                    old_split, anchors_for(old_split, old_ids), new_split,
                )
                split_by_title = {
                    new_split.headings[match.heading_index].title: match.anchor_id
                    for match in split.new_headings
                }
                for name in wrappers:
                    self.assertEqual(split_by_title[name], f'id-{name}')
                self.assertEqual(split_by_title['X'], 'id-X')
                self.assertEqual(split_by_title['Y'], 'id-Y')
                self.assertIsNone(split_by_title['P'])
                self.assertIsNone(split_by_title['Q'])
                self.assertEqual(
                    {(r.anchor_id, r.state) for r in split.retired},
                    {('id-P', 'ambiguous')},
                )

                old_merge = parse_headings(merge_old_text)
                new_merge = parse_headings(merge_new_text)
                merge_ids = [f'id-{h.title}' for h in old_merge.headings]
                merged = reconcile_lineage(
                    old_merge, anchors_for(old_merge, merge_ids), new_merge,
                )
                merged_by_title = {
                    new_merge.headings[match.heading_index].title: match.anchor_id
                    for match in merged.new_headings
                }
                for name in wrappers:
                    self.assertEqual(merged_by_title[name], f'id-{name}')
                self.assertEqual(merged_by_title['X'], 'id-X')
                self.assertEqual(merged_by_title['Y'], 'id-Y')
                self.assertIsNone(merged_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state, r.reason) for r in merged.retired},
                    {
                        ('id-P', 'ambiguous', 'merge'),
                        ('id-Q', 'ambiguous', 'merge'),
                    },
                )

    def test_promotion_and_demotion_all_wrapper_depths_preserve_ancestors(self):
        for wrappers in ([], ['Root'], ['Book', 'Root'], ['Library', 'Book', 'Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                p_heading = f'{"#" * p_level} P\npbody\n'
                x_heading = f'{"#" * child_level} X\nalpha\n'
                y_child = f'{"#" * child_level} Y\nbeta\n'
                y_promoted = f'{"#" * p_level} Y\nbeta\n'
                promote_old_text = prefix + p_heading + x_heading + y_child
                promote_new_text = prefix + p_heading + x_heading + y_promoted
                old_ids = [
                    f'id-{heading.title}'
                    for heading in parse_headings(promote_old_text).headings
                ]
                old_promote = parse_headings(promote_old_text)
                new_promote = parse_headings(promote_new_text)
                promoted = reconcile_lineage(
                    old_promote, anchors_for(old_promote, old_ids), new_promote,
                )
                promote_by_title = {
                    new_promote.headings[match.heading_index].title: match.anchor_id
                    for match in promoted.new_headings
                }
                for name in wrappers:
                    self.assertEqual(promote_by_title[name], f'id-{name}')
                self.assertEqual(promote_by_title['X'], 'id-X')
                self.assertEqual(promote_by_title['Y'], 'id-Y')
                self.assertIsNone(promote_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state) for r in promoted.retired},
                    {('id-P', 'ambiguous')},
                )

                old_demote = parse_headings(promote_new_text)
                new_demote = parse_headings(promote_old_text)
                demoted = reconcile_lineage(
                    old_demote, anchors_for(old_demote, old_ids), new_demote,
                )
                demote_by_title = {
                    new_demote.headings[match.heading_index].title: match.anchor_id
                    for match in demoted.new_headings
                }
                for name in wrappers:
                    self.assertEqual(demote_by_title[name], f'id-{name}')
                self.assertEqual(demote_by_title['X'], 'id-X')
                self.assertEqual(demote_by_title['Y'], 'id-Y')
                self.assertIsNone(demote_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state) for r in demoted.retired},
                    {('id-P', 'ambiguous')},
                )

    def test_intact_sibling_swap_preserves_enclosing_root_with_or_without_prose(self):
        for prose in ('', 'rootprose\n'):
            with self.subTest(prose=bool(prose)):
                old = parse_headings(
                    f'# Root\n{prose}## A\nold\n## B\nold2\n'
                )
                new = parse_headings(
                    f'# Root\n{prose}## B\nold2\n## A\nold\n'
                )
                decision = reconcile_lineage(
                    old, anchors_for(old, ['root', 'a', 'b']), new,
                )
                by_title = {
                    new.headings[match.heading_index].title: match.anchor_id
                    for match in decision.new_headings
                }
                self.assertEqual(by_title['Root'], 'root')
                self.assertEqual(by_title['A'], 'a')
                self.assertEqual(by_title['B'], 'b')
                self.assertEqual(decision.retired, ())

    def test_nested_split_and_merge_below_shared_root(self):
        old_split = parse_headings(
            '# Root\nroot\n## P\np\n### X\nx\n### Y\ny\n'
        )
        new_split = parse_headings(
            '# Root\nroot\n## P\np\n### X\nx\n## Q\nq\n### Y\ny\n'
        )
        split = reconcile_lineage(
            old_split, anchors_for(old_split, ['root', 'p', 'x', 'y']),
            new_split,
        )
        by_title = {
            new_split.headings[m.heading_index].title: m.anchor_id
            for m in split.new_headings
        }
        self.assertEqual(by_title['Root'], 'root')
        self.assertIsNone(by_title['P'])
        self.assertIsNone(by_title['Q'])
        self.assertEqual(by_title['X'], 'x')
        self.assertEqual(by_title['Y'], 'y')
        self.assertIn(
            ('p', 'ambiguous', 'split'),
            [(r.anchor_id, r.state, r.reason) for r in split.retired],
        )

        old_merge = parse_headings(
            '# Root\nroot\n## P\np\n### X\nx\n## Q\nq\n### Y\ny\n'
        )
        new_merge = parse_headings(
            '# Root\nroot\n## P\np\n### X\nx\n### Y\ny\n'
        )
        merged = reconcile_lineage(
            old_merge,
            anchors_for(old_merge, ['root', 'p', 'x', 'q', 'y']),
            new_merge,
        )
        merged_by_title = {
            new_merge.headings[m.heading_index].title: m.anchor_id
            for m in merged.new_headings
        }
        self.assertEqual(merged_by_title['Root'], 'root')
        self.assertIsNone(merged_by_title['P'])
        self.assertEqual(merged_by_title['X'], 'x')
        self.assertEqual(merged_by_title['Y'], 'y')
        retired = {
            (r.anchor_id, r.state, r.reason) for r in merged.retired
        }
        self.assertIn(('p', 'ambiguous', 'merge'), retired)
        self.assertIn(('q', 'ambiguous', 'merge'), retired)

    def test_child_only_split_and_merge_retire_parents_and_keep_children(self):
        old_split = parse_headings(
            '# P\npbody\n## X\nxbody\n## Y\nybody\n'
        )
        ids = anchors_for(old_split, ['p', 'x', 'y'])
        new_split = parse_headings(
            '# P\npbody\n## X\nxbody\n# Q\nqbody\n## Y\nybody\n'
        )
        decision = reconcile_lineage(old_split, ids, new_split)
        by_index = {m.heading_index: m for m in decision.new_headings}
        self.assertIsNone(by_index[0].anchor_id)  # parent P fresh
        self.assertEqual(by_index[1].anchor_id, 'x')  # child X retained
        self.assertIsNone(by_index[2].anchor_id)  # peer Q fresh
        self.assertEqual(by_index[3].anchor_id, 'y')  # child Y retained
        self.assertEqual(
            [(r.anchor_id, r.state, r.reason) for r in decision.retired],
            [('p', 'ambiguous', 'split')],
        )

        old_merge = parse_headings(
            '# P\npbody\n## X\nxbody\n# Q\nqbody\n## Y\nybody\n'
        )
        merge_ids = anchors_for(old_merge, ['p', 'x', 'q', 'y'])
        new_merge = parse_headings(
            '# P\npbody\n## X\nxbody\n## Y\nybody\n'
        )
        merged = reconcile_lineage(old_merge, merge_ids, new_merge)
        merged_by_title = {
            new_merge.headings[m.heading_index].title: m
            for m in merged.new_headings
        }
        self.assertIsNone(merged_by_title['P'].anchor_id)  # merged parent fresh
        self.assertEqual(merged_by_title['X'].anchor_id, 'x')
        self.assertEqual(merged_by_title['Y'].anchor_id, 'y')
        self.assertEqual(
            {(r.anchor_id, r.state, r.reason) for r in merged.retired},
            {('p', 'ambiguous', 'merge'), ('q', 'ambiguous', 'merge')},
        )

    def test_unrelated_repeated_body_hides_split_and_merge(self):
        old = parse_headings(
            '# P\n## X\nalpha\n## Y\nbeta\n# Other\nbeta\n'
        )
        split = parse_headings(
            '# P\n## X\nalpha\n# Q\nqbody\n'
            '## Y\nbeta\n# Other\nbeta\n'
        )
        split_decision = reconcile_lineage(
            old, anchors_for(old, ['p', 'x', 'y', 'other']), split,
        )
        split_by_title = {
            split.headings[m.heading_index].title: m
            for m in split_decision.new_headings
        }
        self.assertEqual(split_by_title['X'].anchor_id, 'x')
        self.assertEqual(split_by_title['Other'].anchor_id, 'other')
        self.assertIsNone(split_by_title['P'].anchor_id)
        self.assertIsNone(split_by_title['Q'].anchor_id)
        self.assertIsNone(split_by_title['Y'].anchor_id)
        self.assertEqual(
            {(r.anchor_id, r.state, r.reason) for r in split_decision.retired},
            {('p', 'ambiguous', 'split'), ('y', 'ambiguous', 'duplicate')},
        )

        merge_decision = reconcile_lineage(
            split, anchors_for(split, ['p', 'x', 'q', 'y', 'other']), old,
        )
        merge_by_title = {
            old.headings[m.heading_index].title: m
            for m in merge_decision.new_headings
        }
        self.assertEqual(merge_by_title['X'].anchor_id, 'x')
        self.assertEqual(merge_by_title['Other'].anchor_id, 'other')
        self.assertIsNone(merge_by_title['P'].anchor_id)
        self.assertIsNone(merge_by_title['Y'].anchor_id)
        self.assertEqual(
            {(r.anchor_id, r.state, r.reason) for r in merge_decision.retired},
            {
                ('p', 'ambiguous', 'merge'),
                ('q', 'ambiguous', 'merge'),
                ('y', 'ambiguous', 'duplicate'),
            },
        )

    def test_promoting_both_children_retires_parent_at_top_and_root(self):
        for wrappers in ([], ['Root'], ['Book', 'Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                old_text = (
                    prefix + f'{"#" * p_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * child_level} Y\nbeta\n'
                )
                promoted_text = (
                    prefix + f'{"#" * p_level} P\nunrelated\n'
                    + f'{"#" * p_level} X\nalpha\n'
                    + f'{"#" * p_level} Y\nbeta\n'
                )
                old_doc = parse_headings(old_text)
                promoted_doc = parse_headings(promoted_text)
                ids = [f'id-{heading.title}' for heading in old_doc.headings]
                promoted = reconcile_lineage(
                    old_doc, anchors_for(old_doc, ids), promoted_doc,
                )
                promoted_by_title = {
                    promoted_doc.headings[m.heading_index].title: m.anchor_id
                    for m in promoted.new_headings
                }
                for name in wrappers:
                    self.assertEqual(promoted_by_title[name], f'id-{name}')
                self.assertEqual(promoted_by_title['X'], 'id-X')
                self.assertEqual(promoted_by_title['Y'], 'id-Y')
                self.assertIsNone(promoted_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state, r.reason) for r in promoted.retired},
                    {('id-P', 'ambiguous', 'split')},
                )

                demoted = reconcile_lineage(
                    promoted_doc,
                    anchors_for(promoted_doc, ids),
                    old_doc,
                )
                demoted_by_title = {
                    old_doc.headings[m.heading_index].title: m.anchor_id
                    for m in demoted.new_headings
                }
                for name in wrappers:
                    self.assertEqual(demoted_by_title[name], f'id-{name}')
                self.assertEqual(demoted_by_title['X'], 'id-X')
                self.assertEqual(demoted_by_title['Y'], 'id-Y')
                self.assertIsNone(demoted_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state, r.reason) for r in demoted.retired},
                    {('id-P', 'ambiguous', 'merge')},
                )

    def test_direct_prose_split_into_child_retires_both_directions(self):
        for wrappers in ([], ['Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                old_text = prefix + f'{"#" * p_level} P\nalpha\nbeta\n'
                split_text = (
                    prefix + f'{"#" * p_level} P\nalpha\n'
                    + f'{"#" * child_level} New\nbeta\n'
                )
                old_doc = parse_headings(old_text)
                split_doc = parse_headings(split_text)
                ids = [f'id-{heading.title}' for heading in old_doc.headings]
                split = reconcile_lineage(
                    old_doc, anchors_for(old_doc, ids), split_doc,
                )
                split_by_title = {
                    split_doc.headings[m.heading_index].title: m.anchor_id
                    for m in split.new_headings
                }
                for name in wrappers:
                    self.assertEqual(split_by_title[name], f'id-{name}')
                self.assertIsNone(split_by_title['P'])
                self.assertIsNone(split_by_title['New'])
                self.assertEqual(
                    {(r.anchor_id, r.state, r.reason) for r in split.retired},
                    {('id-P', 'ambiguous', 'split')},
                )

                split_ids = [
                    f'id-{heading.title}' for heading in split_doc.headings
                ]
                merged = reconcile_lineage(
                    split_doc,
                    anchors_for(split_doc, split_ids),
                    old_doc,
                )
                merged_by_title = {
                    old_doc.headings[m.heading_index].title: m.anchor_id
                    for m in merged.new_headings
                }
                for name in wrappers:
                    self.assertEqual(merged_by_title[name], f'id-{name}')
                self.assertIsNone(merged_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state, r.reason) for r in merged.retired},
                    {
                        ('id-P', 'ambiguous', 'merge'),
                        ('id-New', 'ambiguous', 'merge'),
                    },
                )

    def test_duplicate_title_outside_matched_parent_and_same_scope_tie(self):
        old = parse_headings(
            '# Left\n## A\nfirst\n## Notes\none\n## B\nsecond\n'
            '# Right\n## Notes\ntwo\n'
        )
        new = parse_headings(
            '# Left\n## A\nfirst\n## Notes\none edited\n## B\nsecond\n'
            '# Right\n## Notes\ntwo\n'
        )
        decision = reconcile_lineage(
            old,
            anchors_for(
                old,
                ['left', 'a', 'left-notes', 'b', 'right', 'right-notes'],
            ),
            new,
        )
        self.assertEqual(
            [m.anchor_id for m in decision.new_headings],
            ['left', 'a', 'left-notes', 'b', 'right', 'right-notes'],
        )
        self.assertEqual(decision.retired, ())

        tie_old = parse_headings(
            '# Left\n## A\nfirst\n## Notes\none\n## Notes\ntwo\n'
            '## B\nsecond\n'
        )
        tie_new = parse_headings(
            '# Left\n## A\nfirst\n## Notes\none edited\n'
            '## Notes\ntwo edited\n## B\nsecond\n'
        )
        tie_decision = reconcile_lineage(
            tie_old,
            anchors_for(tie_old, ['left', 'a', 'note-one', 'note-two', 'b']),
            tie_new,
        )
        self.assertEqual(
            [m.anchor_id for m in tie_decision.new_headings],
            ['left', 'a', None, None, 'b'],
        )
        self.assertEqual(
            {
                (r.anchor_id, r.state, r.reason)
                for r in tie_decision.retired
            },
            {
                ('note-one', 'ambiguous', 'duplicate'),
                ('note-two', 'ambiguous', 'duplicate'),
            },
        )

    def test_no_prose_edited_child_exact_reversal_uses_parent_scope_range(self):
        old_doc = parse_headings('# P\n## X\nalpha\n## Y\nbeta\n')
        split_doc = parse_headings(
            '# P\n## X\nalpha edited\n# Q\n## Y\nbeta\n'
        )
        split = reconcile_lineage(
            old_doc, anchors_for(old_doc, ['p', 'x', 'y']), split_doc,
        )
        split_by_title = {
            split_doc.headings[m.heading_index].title: m
            for m in split.new_headings
        }
        self.assertEqual(split_by_title['X'].anchor_id, 'x')
        self.assertEqual(split_by_title['Y'].anchor_id, 'y')
        self.assertIsNone(split_by_title['P'].anchor_id)
        self.assertIsNone(split_by_title['Q'].anchor_id)
        self.assertEqual(
            {(r.anchor_id, r.state, r.reason) for r in split.retired},
            {('p', 'ambiguous', 'split')},
        )

        reversal = reconcile_lineage(
            split_doc,
            anchors_for(split_doc, ['p', 'x', 'q', 'y']),
            old_doc,
        )
        reversal_by_title = {
            old_doc.headings[m.heading_index].title: m
            for m in reversal.new_headings
        }
        self.assertEqual(reversal_by_title['X'].anchor_id, 'x')
        self.assertEqual(reversal_by_title['Y'].anchor_id, 'y')
        self.assertIsNone(reversal_by_title['P'].anchor_id)
        self.assertEqual(
            {(r.anchor_id, r.state, r.reason) for r in reversal.retired},
            {
                ('p', 'ambiguous', 'merge'),
                ('q', 'ambiguous', 'merge'),
            },
        )

    def test_three_way_body_rotation_conflicts_all_at_top_and_root(self):
        for wrappers in ([], ['Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                level = len(wrappers) + 1
                old_doc = parse_headings(
                    prefix
                    + f'{"#" * level} A\none\n'
                    + f'{"#" * level} B\ntwo\n'
                    + f'{"#" * level} C\nthree\n'
                )
                rotations = [
                    prefix
                    + f'{"#" * level} A\nthree\n'
                    + f'{"#" * level} B\none\n'
                    + f'{"#" * level} C\ntwo\n',
                    prefix
                    + f'{"#" * level} A\ntwo\n'
                    + f'{"#" * level} B\nthree\n'
                    + f'{"#" * level} C\none\n',
                ]
                ids = [f'id-{heading.title}' for heading in old_doc.headings]
                for rotated_text in rotations:
                    with self.subTest(wrappers=wrappers, rotation=rotated_text):
                        rotated_doc = parse_headings(rotated_text)
                        decision = reconcile_lineage(
                            old_doc,
                            anchors_for(old_doc, ids),
                            rotated_doc,
                        )
                        by_title = {
                            rotated_doc.headings[m.heading_index].title: m
                            for m in decision.new_headings
                        }
                        for name in wrappers:
                            self.assertEqual(
                                by_title[name].anchor_id, f'id-{name}',
                            )
                        for name in ('A', 'B', 'C'):
                            self.assertIsNone(by_title[name].anchor_id)
                        self.assertEqual(
                            {
                                (r.anchor_id, r.state, r.reason)
                                for r in decision.retired
                            },
                            {
                                (f'id-{name}', 'ambiguous', 'conflict')
                                for name in ('A', 'B', 'C')
                            },
                        )

    def test_merge_prose_into_retained_child_parent_and_reverse_split(self):
        for wrappers in ([], ['Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                parent_level = len(wrappers) + 1
                child_level = parent_level + 1
                split_doc = parse_headings(
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * parent_level} Q\nbeta\n'
                )
                merged_doc = parse_headings(
                    prefix
                    + f'{"#" * parent_level} P\nbeta\n'
                    + f'{"#" * child_level} X\nalpha\n'
                )
                ids = [f'id-{h.title}' for h in split_doc.headings]
                merged = reconcile_lineage(
                    split_doc, anchors_for(split_doc, ids), merged_doc,
                )
                merged_by_title = {
                    merged_doc.headings[m.heading_index].title: m.anchor_id
                    for m in merged.new_headings
                }
                for name in wrappers:
                    self.assertEqual(merged_by_title[name], f'id-{name}')
                self.assertEqual(merged_by_title['X'], 'id-X')
                self.assertIsNone(merged_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state, r.reason) for r in merged.retired},
                    {
                        ('id-P', 'ambiguous', 'merge'),
                        ('id-Q', 'ambiguous', 'merge'),
                    },
                )

                merged_ids = [f'id-{h.title}' for h in merged_doc.headings]
                split = reconcile_lineage(
                    merged_doc, anchors_for(merged_doc, merged_ids), split_doc,
                )
                split_by_title = {
                    split_doc.headings[m.heading_index].title: m.anchor_id
                    for m in split.new_headings
                }
                for name in wrappers:
                    self.assertEqual(split_by_title[name], f'id-{name}')
                self.assertEqual(split_by_title['X'], 'id-X')
                self.assertIsNone(split_by_title['P'])
                self.assertIsNone(split_by_title['Q'])
                self.assertEqual(
                    {(r.anchor_id, r.state, r.reason) for r in split.retired},
                    {('id-P', 'ambiguous', 'split')},
                )

    def test_inserted_container_and_renamed_promotion_keep_enclosing_root(self):
        for wrappers in (['Root'], ['Book', 'Root']):
            for root_prose in ('', 'rootbody\n'):
                with self.subTest(
                    wrappers=wrappers, root_prose=bool(root_prose),
                ):
                    prefix = ''
                    for index, name in enumerate(wrappers[:-1]):
                        level = index + 1
                        prefix += f'{"#" * level} {name}\n{name}body\n'
                    root_level = len(wrappers)
                    root_name = wrappers[-1]
                    prefix += f'{"#" * root_level} {root_name}\n'
                    if root_prose:
                        prefix += root_prose
                    child_level = root_level + 1
                    old_doc = parse_headings(
                        prefix
                        + f'{"#" * child_level} A\nfoo\n'
                        + f'{"#" * child_level} B\nbar\n'
                    )
                    grouped_doc = parse_headings(
                        prefix
                        + f'{"#" * child_level} Group\ngbody\n'
                        + f'{"#" * (child_level + 1)} A\nfoo\n'
                        + f'{"#" * (child_level + 1)} B\nbar\n'
                    )
                    ids = [f'id-{h.title}' for h in old_doc.headings]
                    grouped = reconcile_lineage(
                        old_doc, anchors_for(old_doc, ids), grouped_doc,
                    )
                    grouped_by_title = {
                        grouped_doc.headings[m.heading_index].title: m.anchor_id
                        for m in grouped.new_headings
                    }
                    self.assertEqual(
                        grouped_by_title[root_name], f'id-{root_name}',
                    )
                    self.assertEqual(grouped_by_title['A'], 'id-A')
                    self.assertEqual(grouped_by_title['B'], 'id-B')
                    self.assertIsNone(grouped_by_title['Group'])
                    self.assertEqual(grouped.retired, ())

                    grouped_ids = [
                        f'id-{h.title}' for h in grouped_doc.headings
                    ]
                    ungrouped = reconcile_lineage(
                        grouped_doc,
                        anchors_for(grouped_doc, grouped_ids),
                        old_doc,
                    )
                    ungrouped_by_title = {
                        old_doc.headings[m.heading_index].title: m.anchor_id
                        for m in ungrouped.new_headings
                    }
                    self.assertEqual(
                        ungrouped_by_title[root_name], f'id-{root_name}',
                    )
                    self.assertEqual(ungrouped_by_title['A'], 'id-A')
                    self.assertEqual(ungrouped_by_title['B'], 'id-B')
                    self.assertNotIn(
                        f'id-{root_name}',
                        {r.anchor_id for r in ungrouped.retired},
                    )

        for p_prose in ('', 'pbody\n'):
            with self.subTest(rename_promotion=bool(p_prose)):
                old_doc = parse_headings(
                    '# Root\nrootbody\n## P\n'
                    + p_prose
                    + '### X\nalpha\n### Y\nbeta\n'
                )
                promoted_doc = parse_headings(
                    '# Root\nrootbody\n## Renamed\n'
                    + p_prose
                    + '### X\nalpha\n## Y\nbeta\n'
                )
                ids = [f'id-{h.title}' for h in old_doc.headings]
                promoted = reconcile_lineage(
                    old_doc, anchors_for(old_doc, ids), promoted_doc,
                )
                promoted_by_title = {
                    promoted_doc.headings[m.heading_index].title: m.anchor_id
                    for m in promoted.new_headings
                }
                self.assertEqual(promoted_by_title['Root'], 'id-Root')
                self.assertEqual(promoted_by_title['X'], 'id-X')
                self.assertEqual(promoted_by_title['Y'], 'id-Y')
                self.assertIsNone(promoted_by_title['Renamed'])
                self.assertIn(
                    ('id-P', 'ambiguous', 'split'),
                    [
                        (r.anchor_id, r.state, r.reason)
                        for r in promoted.retired
                    ],
                )
                self.assertNotIn(
                    'id-Root', {r.anchor_id for r in promoted.retired},
                )

                promoted_ids = [
                    f'id-{h.title}' for h in promoted_doc.headings
                ]
                reversed_decision = reconcile_lineage(
                    promoted_doc,
                    anchors_for(promoted_doc, promoted_ids),
                    old_doc,
                )
                reversed_by_title = {
                    old_doc.headings[m.heading_index].title: m.anchor_id
                    for m in reversed_decision.new_headings
                }
                self.assertEqual(reversed_by_title['Root'], 'id-Root')
                self.assertEqual(reversed_by_title['X'], 'id-X')
                self.assertEqual(reversed_by_title['Y'], 'id-Y')
                self.assertIsNone(reversed_by_title['P'])
                self.assertIn(
                    ('id-Renamed', 'ambiguous', 'merge'),
                    [
                        (r.anchor_id, r.state, r.reason)
                        for r in reversed_decision.retired
                    ],
                )
                self.assertNotIn(
                    'id-Root',
                    {r.anchor_id for r in reversed_decision.retired},
                )

    def test_duplicate_titles_in_distinct_intervals_and_same_interval_tie(self):
        old_doc = parse_headings(
            '# Root\n## A\nfirst\n## Notes\none\n## B\nsecond\n'
            '## Notes\ntwo\n## C\nthird\n'
        )
        ids = ['root', 'a', 'note-first', 'b', 'note-second', 'c']
        edited_first = parse_headings(
            '# Root\n## A\nfirst\n## Notes\none edited\n## B\nsecond\n'
            '## Notes\ntwo\n## C\nthird\n'
        )
        decision = reconcile_lineage(
            old_doc, anchors_for(old_doc, ids), edited_first,
        )
        self.assertEqual(
            [m.anchor_id for m in decision.new_headings],
            ids,
        )
        self.assertEqual(decision.retired, ())

        edited_both = parse_headings(
            '# Root\n## A\nfirst\n## Notes\none edited\n## B\nsecond\n'
            '## Notes\ntwo edited\n## C\nthird\n'
        )
        both_decision = reconcile_lineage(
            old_doc, anchors_for(old_doc, ids), edited_both,
        )
        self.assertEqual(
            [m.anchor_id for m in both_decision.new_headings],
            ids,
        )
        self.assertEqual(both_decision.retired, ())

        tie_old = parse_headings(
            '# Root\n## A\nfirst\n## Notes\none\n## Notes\ntwo\n'
            '## B\nsecond\n'
        )
        tie_new = parse_headings(
            '# Root\n## A\nfirst\n## Notes\none edited\n'
            '## Notes\ntwo edited\n## B\nsecond\n'
        )
        tie_decision = reconcile_lineage(
            tie_old,
            anchors_for(tie_old, ['root', 'a', 'tie-one', 'tie-two', 'b']),
            tie_new,
        )
        self.assertEqual(
            [m.anchor_id for m in tie_decision.new_headings],
            ['root', 'a', None, None, 'b'],
        )
        self.assertEqual(
            {
                (r.anchor_id, r.state, r.reason)
                for r in tie_decision.retired
            },
            {
                ('tie-one', 'ambiguous', 'duplicate'),
                ('tie-two', 'ambiguous', 'duplicate'),
            },
        )

    def test_enclosing_parent_direct_prose_merge_retires_both_parents(self):
        for wrappers in ([], ['Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                parent_level = len(wrappers) + 1
                child_level = parent_level + 1
                old_doc = parse_headings(
                    prefix
                    + f'{"#" * parent_level} P\nalpha\n'
                    + f'{"#" * parent_level} Q\nbeta\n'
                )
                new_doc = parse_headings(
                    prefix
                    + f'{"#" * parent_level} P\nunrelated\n'
                    + f'{"#" * child_level} New\nalpha\nbeta\n'
                )
                ids = [f'id-{h.title}' for h in old_doc.headings]
                decision = reconcile_lineage(
                    old_doc, anchors_for(old_doc, ids), new_doc,
                )
                by_title = {
                    new_doc.headings[m.heading_index].title: m.anchor_id
                    for m in decision.new_headings
                }
                for name in wrappers:
                    self.assertEqual(by_title[name], f'id-{name}')
                self.assertIsNone(by_title['P'])
                self.assertIsNone(by_title['New'])
                self.assertEqual(
                    {(r.anchor_id, r.state, r.reason) for r in decision.retired},
                    {
                        ('id-P', 'ambiguous', 'merge'),
                        ('id-Q', 'ambiguous', 'merge'),
                    },
                )

    def test_edited_transferred_branch_still_crosses_parent_boundary(self):
        for wrappers in ([], ['Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                parent_level = len(wrappers) + 1
                child_level = parent_level + 1
                grandchild_level = child_level + 1
                old_doc = parse_headings(
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * child_level} Y\nbeta\n'
                    + f'{"#" * grandchild_level} Z\nstable\n'
                )
                edited_doc = parse_headings(
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * parent_level} Q\n'
                    + f'{"#" * child_level} Y\nbeta\nedited\n'
                    + f'{"#" * grandchild_level} Z\nstable\n'
                )
                ids = [f'id-{h.title}' for h in old_doc.headings]
                split = reconcile_lineage(
                    old_doc, anchors_for(old_doc, ids), edited_doc,
                )
                split_by_title = {
                    edited_doc.headings[m.heading_index].title: m.anchor_id
                    for m in split.new_headings
                }
                for name in wrappers:
                    self.assertEqual(split_by_title[name], f'id-{name}')
                self.assertEqual(split_by_title['X'], 'id-X')
                self.assertEqual(split_by_title['Z'], 'id-Z')
                self.assertIsNone(split_by_title['P'])
                self.assertIsNone(split_by_title['Q'])
                self.assertIsNone(split_by_title['Y'])
                self.assertEqual(
                    {(r.anchor_id, r.state) for r in split.retired},
                    {
                        ('id-P', 'ambiguous'),
                        ('id-Y', 'ambiguous'),
                    },
                )

                edited_ids = [
                    f'id-{h.title}' for h in edited_doc.headings
                ]
                merged = reconcile_lineage(
                    edited_doc,
                    anchors_for(edited_doc, edited_ids),
                    old_doc,
                )
                merged_by_title = {
                    old_doc.headings[m.heading_index].title: m.anchor_id
                    for m in merged.new_headings
                }
                for name in wrappers:
                    self.assertEqual(merged_by_title[name], f'id-{name}')
                self.assertEqual(merged_by_title['X'], 'id-X')
                self.assertEqual(merged_by_title['Z'], 'id-Z')
                self.assertIsNone(merged_by_title['P'])
                self.assertIsNone(merged_by_title['Y'])
                self.assertEqual(
                    {(r.anchor_id, r.state) for r in merged.retired},
                    {
                        ('id-P', 'ambiguous'),
                        ('id-Q', 'ambiguous'),
                        ('id-Y', 'ambiguous'),
                    },
                )

    def test_isolated_common_token_does_not_transfer_direct_prose(self):
        old_doc = parse_headings(
            '# Plan\nthe cat sleeps\n# Next\nbirds fly\n'
        )
        new_doc = parse_headings(
            '# Plan\nfish swim\n# Next\nthe sky clears\n'
        )
        decision = reconcile_lineage(
            old_doc, anchors_for(old_doc, ['plan', 'next']), new_doc,
        )
        self.assertEqual(
            [m.anchor_id for m in decision.new_headings],
            ['plan', 'next'],
        )
        self.assertEqual(decision.retired, ())

    def test_subline_free_text_split_is_out_of_scope_and_keeps_parent(self):
        # Owner decision on Orca item 2211 (e29617): only deterministic
        # whole-line and section/subtree moves are tracked. Breaking one edited
        # prose line into new partial lines without an exact trimmed whole-line
        # transfer must not guess a split/merge through token, connective,
        # emphasis, bigram or fragment heuristics; the matched parent stays live.
        cases = (
            (
                '# P\nred maple and blue cedar\n',
                '# P\nred maple details\n# Q\nblue cedar notes\n',
            ),
            (
                '# P\nAlpha and Beta\n',
                '# P\nAlpha\n# Q\nBeta\n',
            ),
            (
                '# P\nON OFF\n',
                '# P\nON\n# Q\nOFF\n',
            ),
            (
                '# P\nX Y\n',
                '# P\nX\n# Q\nY\n',
            ),
            (
                '# P\nPhase 1 Phase 2\n',
                '# P\nPhase 1\n# Q\nPhase 2\n',
            ),
            (
                '# P\nNew York New Jersey\n',
                '# P\nNew York\n# Q\nNew Jersey\n',
            ),
            (
                '# P\n빨간 단풍\n',
                '# P\n빨간 edited\n# Q\n단풍 notes\n',
            ),
            (
                '# P\n가 나\n',
                '# P\n가 x\n# Q\n나 y\n',
            ),
        )
        for old_text, split_text in cases:
            with self.subTest(old_text=old_text):
                old_doc = parse_headings(old_text)
                split_doc = parse_headings(split_text)
                split = reconcile_lineage(
                    old_doc, anchors_for(old_doc, ['p']), split_doc,
                )
                self.assertEqual(
                    [m.anchor_id for m in split.new_headings], ['p', None],
                )
                self.assertEqual(
                    [m.match_reason for m in split.new_headings],
                    ['unchanged', 'fresh'],
                )
                self.assertEqual(split.retired, ())

                merged = reconcile_lineage(
                    split_doc,
                    anchors_for(split_doc, ['p', 'q']),
                    old_doc,
                )
                self.assertEqual(
                    [m.anchor_id for m in merged.new_headings], ['p'],
                )
                self.assertEqual(
                    [(r.anchor_id, r.state, r.reason) for r in merged.retired],
                    [('q', 'deleted', 'deleted')],
                )

    def test_whole_line_boundary_false_positives_keep_anchors_live(self):
        # Deterministic whole-line comparison keeps exact false-positive
        # protections: shared connectives/stopwords, repeated words, Korean
        # words, Markdown emphasis markers and partial overlaps never trigger
        # transfer/split/merge when whole lines differ.
        cases = (
            (
                '# Plan\nin the garden\n# Next\nbirds fly\n',
                '# Plan\nfish swim\n# Next\nin the sky\n',
            ),
            (
                '# Plan\nvery very sleepy\n# Next\nbirds fly\n',
                '# Plan\nvery windy\n# Next\nbirds fly\n',
            ),
            (
                '# Plan\n오늘 고양이가 잔다\n# Next\n새가 난다\n',
                '# Plan\n물고기가 헤엄친다\n# Next\n오늘 하늘이 맑다\n',
            ),
            (
                '# Plan\n**the** cat sleeps\n# Next\nbirds fly\n',
                '# Plan\nfish swim\n# Next\n**the** sky clears\n',
            ),
            (
                '# Plan\nthe cat sleeps\n# Next\nin the garden\n',
                '# Plan\nfish swim\n# Next\nin spring the sky clears\n',
            ),
        )
        for old_text, new_text in cases:
            with self.subTest(old_text=old_text):
                old_doc = parse_headings(old_text)
                new_doc = parse_headings(new_text)
                decision = reconcile_lineage(
                    old_doc,
                    anchors_for(old_doc, ['plan', 'next']),
                    new_doc,
                )
                self.assertEqual(
                    [m.anchor_id for m in decision.new_headings],
                    ['plan', 'next'],
                )
                self.assertEqual(decision.retired, ())

    def test_last_cat_to_dog_keeps_summary_first_second_live(self):
        old_doc = parse_headings(
            '# Summary\nsummary body\n# First\ncat\n'
            '# Second\nsecond body\n# Last\ncat\n'
        )
        new_doc = parse_headings(
            '# Summary\nsummary body\n# First\ncat\n'
            '# Second\nsecond body\n# Last\ndog\n'
        )
        decision = reconcile_lineage(
            old_doc,
            anchors_for(old_doc, ['summary', 'first', 'second', 'last']),
            new_doc,
        )
        self.assertEqual(
            [m.anchor_id for m in decision.new_headings],
            ['summary', 'first', 'second', 'last'],
        )
        self.assertEqual(decision.retired, ())

    def test_whole_line_split_not_hidden_by_unchanged_sibling_line(self):
        old_doc = parse_headings(
            '# P\nPhase 1\nPhase 2\n# Other\nPhase 2\n'
        )
        split_doc = parse_headings(
            '# P\nPhase 1\n# Q\nPhase 2\n# Other\nPhase 2\n'
        )
        split = reconcile_lineage(
            old_doc, anchors_for(old_doc, ['p', 'other']), split_doc,
        )
        self.assertEqual(
            [m.anchor_id for m in split.new_headings],
            [None, None, 'other'],
        )
        self.assertEqual(
            [(r.anchor_id, r.state, r.reason) for r in split.retired],
            [('p', 'ambiguous', 'split')],
        )

        merged = reconcile_lineage(
            split_doc,
            anchors_for(split_doc, ['p', 'q', 'other']),
            old_doc,
        )
        self.assertEqual(
            [m.anchor_id for m in merged.new_headings],
            [None, 'other'],
        )
        self.assertEqual(
            {(r.anchor_id, r.state, r.reason) for r in merged.retired},
            {('p', 'ambiguous', 'merge'), ('q', 'ambiguous', 'merge')},
        )

    def test_descendant_edit_does_not_hide_stationary_sibling_whole_line(self):
        for wrappers in ([], ['Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                last_level = p_level + 1
                old_doc = parse_headings(
                    prefix
                    + f'{"#" * p_level} P\nPhase 1\nPhase 2\n'
                    + f'{"#" * p_level} Other\nPhase 2\n'
                    + f'{"#" * last_level} Last\ncat\n'
                )
                split_doc = parse_headings(
                    prefix
                    + f'{"#" * p_level} P\nPhase 1\n'
                    + f'{"#" * p_level} Q\nPhase 2\n'
                    + f'{"#" * p_level} Other\nPhase 2\n'
                    + f'{"#" * last_level} Last\ndog\n'
                )
                old_ids = [f'id-{h.title}' for h in old_doc.headings]
                split = reconcile_lineage(
                    old_doc, anchors_for(old_doc, old_ids), split_doc,
                )
                split_by_title = {
                    split_doc.headings[m.heading_index].title: m.anchor_id
                    for m in split.new_headings
                }
                for name in wrappers:
                    self.assertEqual(split_by_title[name], f'id-{name}')
                self.assertEqual(split_by_title['Other'], 'id-Other')
                self.assertEqual(split_by_title['Last'], 'id-Last')
                self.assertIsNone(split_by_title['P'])
                self.assertIsNone(split_by_title['Q'])
                self.assertEqual(
                    [(r.anchor_id, r.state, r.reason) for r in split.retired],
                    [('id-P', 'ambiguous', 'split')],
                )

                split_ids = [f'id-{h.title}' for h in split_doc.headings]
                merged = reconcile_lineage(
                    split_doc, anchors_for(split_doc, split_ids), old_doc,
                )
                merged_by_title = {
                    old_doc.headings[m.heading_index].title: m.anchor_id
                    for m in merged.new_headings
                }
                for name in wrappers:
                    self.assertEqual(merged_by_title[name], f'id-{name}')
                self.assertEqual(merged_by_title['Other'], 'id-Other')
                self.assertEqual(merged_by_title['Last'], 'id-Last')
                self.assertIsNone(merged_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state, r.reason) for r in merged.retired},
                    {
                        ('id-P', 'ambiguous', 'merge'),
                        ('id-Q', 'ambiguous', 'merge'),
                    },
                )

    def test_edited_retained_prose_reveals_whole_line_split_into_child(self):
        for wrappers in ([], ['Root'], ['Book', 'Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                p_level = len(wrappers) + 1
                child_level = p_level + 1
                old_doc = parse_headings(
                    prefix + f'{"#" * p_level} P\nalpha\nbeta\n'
                )
                split_doc = parse_headings(
                    prefix
                    + f'{"#" * p_level} P\nalpha edited\n'
                    + f'{"#" * child_level} New\nbeta\n'
                )
                old_ids = [f'id-{h.title}' for h in old_doc.headings]
                split = reconcile_lineage(
                    old_doc, anchors_for(old_doc, old_ids), split_doc,
                )
                split_by_title = {
                    split_doc.headings[m.heading_index].title: m.anchor_id
                    for m in split.new_headings
                }
                for name in wrappers:
                    self.assertEqual(split_by_title[name], f'id-{name}')
                self.assertIsNone(split_by_title['P'])
                self.assertIsNone(split_by_title['New'])
                self.assertEqual(
                    [(r.anchor_id, r.state, r.reason) for r in split.retired],
                    [('id-P', 'ambiguous', 'split')],
                )

                split_ids = [f'id-{h.title}' for h in split_doc.headings]
                merged = reconcile_lineage(
                    split_doc, anchors_for(split_doc, split_ids), old_doc,
                )
                merged_by_title = {
                    old_doc.headings[m.heading_index].title: m.anchor_id
                    for m in merged.new_headings
                }
                for name in wrappers:
                    self.assertEqual(merged_by_title[name], f'id-{name}')
                self.assertIsNone(merged_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state, r.reason) for r in merged.retired},
                    {
                        ('id-P', 'ambiguous', 'merge'),
                        ('id-New', 'ambiguous', 'merge'),
                    },
                )

    def test_isolated_article_with_retained_text_does_not_transfer_prose(self):
        old_doc = parse_headings(
            '# Plan\nthe cat sleeps\n# Next\nbirds fly\n'
        )
        new_doc = parse_headings(
            '# Plan\ncat sleeps\n# Next\nthe sky clears\n'
        )
        decision = reconcile_lineage(
            old_doc, anchors_for(old_doc, ['plan', 'next']), new_doc,
        )
        self.assertEqual(
            [m.anchor_id for m in decision.new_headings],
            ['plan', 'next'],
        )
        self.assertEqual(decision.retired, ())

    def test_promoted_grandchild_past_removed_heading_retires_parent(self):
        for wrappers in ([], ['Root']):
            with self.subTest(wrappers=wrappers):
                prefix = ''
                for index, name in enumerate(wrappers):
                    level = index + 1
                    prefix += f'{"#" * level} {name}\n{name}body\n'
                parent_level = len(wrappers) + 1
                child_level = parent_level + 1
                grandchild_level = child_level + 1
                old_doc = parse_headings(
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * child_level} Y\nbeta\n'
                    + f'{"#" * grandchild_level} Z\nstable\n'
                )
                promoted_doc = parse_headings(
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * parent_level} Z\nstable\n'
                )
                ids = [f'id-{h.title}' for h in old_doc.headings]
                split = reconcile_lineage(
                    old_doc, anchors_for(old_doc, ids), promoted_doc,
                )
                split_by_title = {
                    promoted_doc.headings[m.heading_index].title: m.anchor_id
                    for m in split.new_headings
                }
                for name in wrappers:
                    self.assertEqual(split_by_title[name], f'id-{name}')
                self.assertEqual(split_by_title['X'], 'id-X')
                self.assertEqual(split_by_title['Z'], 'id-Z')
                self.assertIsNone(split_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state) for r in split.retired},
                    {
                        ('id-P', 'ambiguous'),
                        ('id-Y', 'ambiguous'),
                    },
                )

                promoted_ids = [
                    f'id-{h.title}' for h in promoted_doc.headings
                ]
                merged = reconcile_lineage(
                    promoted_doc,
                    anchors_for(promoted_doc, promoted_ids),
                    old_doc,
                )
                merged_by_title = {
                    old_doc.headings[m.heading_index].title: m.anchor_id
                    for m in merged.new_headings
                }
                for name in wrappers:
                    self.assertEqual(merged_by_title[name], f'id-{name}')
                self.assertEqual(merged_by_title['X'], 'id-X')
                self.assertEqual(merged_by_title['Z'], 'id-Z')
                self.assertIsNone(merged_by_title['P'])
                self.assertEqual(
                    {(r.anchor_id, r.state) for r in merged.retired},
                    {('id-P', 'ambiguous')},
                )

    def test_incidental_korean_and_emphasized_tokens_do_not_transfer(self):
        cases = (
            (
                '# Plan\n오늘 고양이가 잔다\n# Next\n새가 난다\n',
                '# Plan\n물고기가 헤엄친다\n# Next\n오늘 하늘이 맑다\n',
            ),
            (
                '# Plan\n**the** cat sleeps\n# Next\nbirds fly\n',
                '# Plan\nfish swim\n# Next\n**the** sky clears\n',
            ),
        )
        for old_text, new_text in cases:
            with self.subTest(old_text=old_text):
                old_doc = parse_headings(old_text)
                new_doc = parse_headings(new_text)
                decision = reconcile_lineage(
                    old_doc,
                    anchors_for(old_doc, ['plan', 'next']),
                    new_doc,
                )
                self.assertEqual(
                    [m.anchor_id for m in decision.new_headings],
                    ['plan', 'next'],
                )
                self.assertEqual(decision.retired, ())

    def test_trailing_blank_or_appended_line_on_moved_leaf_retires_parent(self):
        for wrappers in ([], ['Root']):
            prefix = ''
            for index, name in enumerate(wrappers):
                level = index + 1
                prefix += f'{"#" * level} {name}\n{name}body\n'
            parent_level = len(wrappers) + 1
            child_level = parent_level + 1
            old_doc = parse_headings(
                prefix
                + f'{"#" * parent_level} P\n'
                + f'{"#" * child_level} X\nalpha\n'
                + f'{"#" * child_level} Y\nbeta\n'
            )
            split_docs = (
                parse_headings(
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * parent_level} Q\n'
                    + f'{"#" * child_level} Y\nbeta\n\n'
                ),
                parse_headings(
                    prefix
                    + f'{"#" * parent_level} P\n'
                    + f'{"#" * child_level} X\nalpha\n'
                    + f'{"#" * parent_level} Q\n'
                    + f'{"#" * child_level} Y\nbeta\nedited\n'
                ),
            )
            for split_doc in split_docs:
                with self.subTest(
                    wrappers=wrappers, split_source=split_doc.source,
                ):
                    old_ids = [f'id-{h.title}' for h in old_doc.headings]
                    split = reconcile_lineage(
                        old_doc, anchors_for(old_doc, old_ids), split_doc,
                    )
                    split_by_title = {
                        split_doc.headings[m.heading_index].title: m.anchor_id
                        for m in split.new_headings
                    }
                    for name in wrappers:
                        self.assertEqual(split_by_title[name], f'id-{name}')
                    self.assertEqual(split_by_title['X'], 'id-X')
                    self.assertIsNone(split_by_title['P'])
                    self.assertIsNone(split_by_title['Q'])
                    self.assertIsNone(split_by_title['Y'])
                    self.assertEqual(
                        {(r.anchor_id, r.state) for r in split.retired},
                        {
                            ('id-P', 'ambiguous'),
                            ('id-Y', 'ambiguous'),
                        },
                    )

                    split_ids = [
                        f'id-{h.title}' for h in split_doc.headings
                    ]
                    merged = reconcile_lineage(
                        split_doc,
                        anchors_for(split_doc, split_ids),
                        old_doc,
                    )
                    merged_by_title = {
                        old_doc.headings[m.heading_index].title: m.anchor_id
                        for m in merged.new_headings
                    }
                    for name in wrappers:
                        self.assertEqual(merged_by_title[name], f'id-{name}')
                    self.assertEqual(merged_by_title['X'], 'id-X')
                    self.assertIsNone(merged_by_title['P'])
                    self.assertIsNone(merged_by_title['Y'])
                    self.assertEqual(
                        {(r.anchor_id, r.state) for r in merged.retired},
                        {
                            ('id-P', 'ambiguous'),
                            ('id-Q', 'ambiguous'),
                            ('id-Y', 'ambiguous'),
                        },
                    )

    def test_reordered_prepositions_and_repeated_intensifiers_do_not_transfer(self):
        cases = (
            (
                '# Plan\nthe cat sleeps in bed\n# Next\nbirds fly\n',
                '# Plan\nfish swim\n# Next\nin spring the sky clears\n',
            ),
            (
                '# Plan\nthe cat sleeps in bed\n# Next\nbirds fly\n',
                '# Plan\nfish swim\n# Next\nin spring\nthe sky clears\n',
            ),
            (
                '# Plan\nvery very sleepy\n# Next\nbirds fly\n',
                '# Plan\nvery windy\n# Next\nbirds fly\n',
            ),
        )
        for old_text, new_text in cases:
            for direction, first, second in (
                ('forward', old_text, new_text),
                ('reverse', new_text, old_text),
            ):
                with self.subTest(direction=direction, old=old_text):
                    old_doc = parse_headings(first)
                    new_doc = parse_headings(second)
                    decision = reconcile_lineage(
                        old_doc,
                        anchors_for(old_doc, ['plan', 'next']),
                        new_doc,
                    )
                    self.assertEqual(
                        [m.anchor_id for m in decision.new_headings],
                        ['plan', 'next'],
                    )
                    self.assertEqual(decision.retired, ())

    def test_subline_word_split_boundary_and_whole_line_split_scale_linearly(self):
        import time

        word_count = 200
        words = [f'w{index}' for index in range(word_count)]
        old_doc = parse_headings('# P\n' + ' '.join(words) + '\n')
        split_parts = [f'# P\n{words[0]}\n']
        for index in range(1, word_count):
            split_parts.append(f'# Q{index}\n{words[index]}\n')
        new_doc = parse_headings(''.join(split_parts))
        started = time.perf_counter()
        decision = reconcile_lineage(
            old_doc, anchors_for(old_doc, ['p']), new_doc,
        )
        elapsed = time.perf_counter() - started
        self.assertLess(elapsed, 0.10)
        # Single-line token redistribution stays out of scope: P keeps its ID.
        self.assertEqual(
            [m.anchor_id for m in decision.new_headings],
            ['p'] + [None] * (word_count - 1),
        )
        self.assertEqual(decision.retired, ())

        # Exact whole-line transfers still scale linearly: old P's 200 distinct
        # lines move to separate headings, so deterministic split retirement and
        # fresh headings still resolve without quadratic searching.
        lines = [f'Phase {index}' for index in range(word_count)]
        whole_old = parse_headings('# P\n' + '\n'.join(lines) + '\n')
        whole_parts = [f'# P\n{lines[0]}\n']
        for index in range(1, word_count):
            whole_parts.append(f'# Q{index}\n{lines[index]}\n')
        whole_new = parse_headings(''.join(whole_parts))
        started = time.perf_counter()
        whole = reconcile_lineage(
            whole_old, anchors_for(whole_old, ['p']), whole_new,
        )
        elapsed = time.perf_counter() - started
        self.assertLess(elapsed, 0.10)
        self.assertEqual(
            [(r.anchor_id, r.state, r.reason) for r in whole.retired],
            [('p', 'ambiguous', 'split')],
        )
        self.assertEqual(len(whole.new_headings), word_count)
        self.assertTrue(
            all(match.anchor_id is None for match in whole.new_headings)
        )

    def test_shared_boilerplate_does_not_trigger_false_transfer(self):
        old = parse_headings('# A\ncommon\none\n# B\ncommon\ntwo\n')
        new = parse_headings('# A\ncommon\nedited\n# B\ncommon\ntwo\n')
        decision = reconcile_lineage(
            old, anchors_for(old, ['a', 'b']), new,
        )
        self.assertEqual([m.anchor_id for m in decision.new_headings], ['a', 'b'])
        self.assertEqual(decision.retired, ())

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
        # Owner decision item 2211 (e29617): a free-text single-line edit is
        # not guessed into a split; only the exact whole-line split above is a
        # deterministic split path. This partial-line edit keeps One live.
        word_old = parse_headings('# One\nAlpha Beta')
        word_new = parse_headings('# One\nAlpha\n# Two\nBeta')
        d_words = reconcile_lineage(
            word_old, anchors_for(word_old, ['w1']), word_new,
        )
        self.assertEqual(
            [m.anchor_id for m in d_words.new_headings], ['w1', None],
        )
        self.assertEqual(d_words.retired, ())
        d_words_reverse = reconcile_lineage(
            word_new, anchors_for(word_new, ['w1', 'w2']), word_old,
        )
        self.assertEqual(
            [m.anchor_id for m in d_words_reverse.new_headings], ['w1'],
        )
        self.assertEqual(
            [(r.anchor_id, r.state, r.reason) for r in d_words_reverse.retired],
            [('w2', 'deleted', 'deleted')],
        )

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
