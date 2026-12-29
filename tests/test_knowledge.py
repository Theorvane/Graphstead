"""Local contracts only; no provider/model or persistent service is contacted."""
import hashlib
import unittest
from contextlib import nullcontext
from unittest.mock import patch
from fastapi import HTTPException
from app.domain.knowledge import identity, embedding_key, retry_delay, state
from app.chunking import classify_lines, has_prose, headings, prose_lines, sections, tasks, VERSION
from app import worker, read_service, knowledge_service

NOTE = {'id': '00000000-0000-0000-0000-000000000001',
        'workspace_id': '00000000-0000-0000-0000-000000000002',
        'title': 'Synthetic', 'body': '\ufeff---\r\na: b\r\n---\r\n# Cafe\u0301\r\n[[Other]]',
        'rev': 3, 'indexed': 2, 'deleted': False}


class Rows(list):
    def fetchall(self): return list(self)
    def fetchone(self): return self[0] if self else None


class ChunkStore:
    def __init__(self):
        self.retrieval = []
        self.legacy = {}
        self.inputs = {}

    def execute(self, sql, args=()):
        if sql.startswith('SELECT input_sha256'):
            return Rows([dict(input_sha256=r[-1], embedding=r[-2]) for r in self.retrieval if r[-3] == args[1]])
        if sql.startswith('SELECT k.input_sha256'):
            return Rows([dict(input_sha256=key, embedding=self.legacy[part]) for part, key in self.inputs.items()])
        if sql.startswith('WITH RECURSIVE affected'):
            return Rows()
        if sql.startswith('DELETE FROM chunks'):
            self.legacy.clear(); self.inputs.clear()
        elif sql.startswith('DELETE FROM retrieval_chunks'):
            self.retrieval.clear()
        elif sql.startswith('INSERT INTO chunks'):
            self.legacy[args[1]] = args[2]
        elif sql.startswith('INSERT INTO knowledge_legacy_inputs'):
            self.inputs[args[1]] = args[2]
        elif sql.startswith('INSERT INTO retrieval_chunks'):
            self.retrieval.append(args)
        else:
            raise AssertionError(sql)
        return Rows()


class KnowledgeContracts(unittest.TestCase):
    def test_identity_is_exact_utf8_and_metadata_sensitive(self):
        source = identity(NOTE, 7)
        self.assertEqual(source['content_sha256'], hashlib.sha256(NOTE['body'].encode()).hexdigest())
        for body in (NOTE['body'].lstrip('\ufeff'), NOTE['body'].replace('\r\n', '\n'), NOTE['body'].replace('e\u0301', 'é')):
            self.assertNotEqual(identity(dict(NOTE, body=body), 7)['content_sha256'], source['content_sha256'])
        renamed = identity(dict(NOTE, title='Renamed'), 7)
        self.assertEqual(renamed['content_sha256'], source['content_sha256'])
        self.assertNotEqual(renamed['projection_sha256'], source['projection_sha256'])
        self.assertEqual(identity(NOTE, 8)['revision'], 3)

    def test_every_embedding_input_affects_key(self):
        inputs = ['title', 'heading', 'content', 'model-tokenizer-dimension', VERSION]
        key = embedding_key(*inputs)
        for position in range(len(inputs)):
            changed = inputs.copy(); changed[position] += '!'
            self.assertNotEqual(embedding_key(*changed), key)
        self.assertNotEqual(embedding_key('a\nb', 'c', '', 'm', 'v'), embedding_key('a', 'b\nc', '', 'm', 'v'))

    def test_incremental_same_changed_section_title_model_and_delete(self):
        store = ChunkStore()
        note = dict(NOTE, body='# First\nalpha\n\n# Second\nbeta\n')
        with patch.object(worker, 'embed_many', side_effect=lambda texts, **kw: [[0.0]*384 for _ in texts]) as embed:
            embedded, reused = worker.project_chunks(store, note, 'model-v1')
            self.assertEqual((embedded, reused), (3, 0))
            self.assertEqual(worker.project_chunks(store, note, 'model-v1'), (0, 3))
            edited = dict(note, rev=4, body=note['body'].replace('beta', 'gamma'))
            self.assertEqual(worker.project_chunks(store, edited, 'model-v1'), (2, 1))
            self.assertTrue(all(row[2] == 4 for row in store.retrieval))
            self.assertEqual(worker.project_chunks(store, dict(edited, title='New'), 'model-v1'), (3, 0))
            self.assertEqual(worker.project_chunks(store, dict(edited, title='New'), 'model-v2'), (3, 0))
            before = embed.call_count
            self.assertEqual(worker.project_chunks(store, dict(edited, deleted=True), 'none'), (0, 0))
            self.assertEqual(embed.call_count, before)
            self.assertFalse(store.retrieval or store.legacy or store.inputs)

    def test_bounded_retry_and_truthful_states(self):
        self.assertEqual(retry_delay(100, 2), 301)
        self.assertEqual(retry_delay(1, -1), 2)
        projection = {'revision': 3}
        self.assertEqual(state(dict(NOTE, indexed=3), None, projection), 'ready')
        self.assertEqual(state(NOTE, None, projection), 'compiling')
        self.assertEqual(state(NOTE, {'attempts': 6}, projection), 'needs_attention')
        self.assertEqual(state(NOTE, {'attempts': 0, 'cancelled': True}, projection), 'needs_attention')

    def test_keyword_never_initializes_model_and_uses_canonical_unindexed(self):
        class DB:
            def execute(self, sql, args=()):
                self_args = args
                if 'SELECT id,title,body' in sql:
                    self_test.assertEqual(self_args[0], [NOTE['id']])
                    return Rows([NOTE])
                return Rows([NOTE])
        self_test = self
        with patch.object(read_service, 'db', side_effect=lambda: nullcontext(DB())), \
             patch.object(read_service, 'embed', side_effect=AssertionError('model called')), \
             patch.object(read_service, 'embedding_version', side_effect=AssertionError('model metadata called')), \
             patch.object(read_service, 'graph', side_effect=AssertionError('graph called')):
            hits = read_service.search_notes('Cafe', 'keyword', [NOTE['id']])
        self.assertEqual(hits[0]['revision'], 3)
        self.assertEqual(hits[0]['content_hash'], sections(NOTE['body'])[-1]['content_hash'])
        self.assertFalse(hits.semantic_available)

    def test_default_deny_status_and_controls_before_queries(self):
        class Deny:
            def require(self, *args, **kwargs): raise HTTPException(404)
        class DB:
            def execute(self, sql, *args):
                if sql.startswith('SELECT pg_advisory_xact_lock_shared'):return Rows()
                raise AssertionError('unauthorized query')
        with patch.object(knowledge_service, 'db', return_value=nullcontext(DB())):
            with self.assertRaises(HTTPException): knowledge_service.status(NOTE['id'], Deny())
        for action, revision in [('other', 3), ('retry', True), ('cancel', None)]:
            with self.assertRaises(ValueError): knowledge_service.control(NOTE['id'], action, revision, Deny())

    def test_wiki_resolution_does_not_cross_tenant_or_expose_ambiguity(self):
        notes = {NOTE['id']: NOTE, 'target': dict(NOTE, title='Other'),
                 'hidden': dict(NOTE, title='Other', workspace_id='another')}
        self.assertEqual(read_service.scoped_wikilinks(notes), [{'source': NOTE['id'], 'target': 'target', 'kind': 'wikilink'}, {'source': 'target', 'target': 'target', 'kind': 'wikilink'}, {'source': 'hidden', 'target': 'hidden', 'kind': 'wikilink'}])
        notes['duplicate'] = dict(NOTE, title='Other')
        self.assertFalse(any(edge['source'] == NOTE['id'] for edge in read_service.scoped_wikilinks(notes)))


if __name__ == '__main__': unittest.main()


class ChunkingClassifierTests(unittest.TestCase):
    def test_bom_frontmatter_fences_and_preserved_slices(self):
        body = '\ufeff---\r\na: b\r\n---\r\n# Cafe\u0301\r\n[[Other]]'
        parts = sections(body)
        self.assertEqual([p['anchor'] for p in parts], ['introduction', 'caf\u00e9'])
        self.assertEqual(''.join(p['content'] for p in parts), body)
        self.assertTrue(parts[0]['content'].startswith('\ufeff---'))
        # BOM on the first heading line is parsed without rewriting the slice.
        bom_heading = '\ufeff# First\r\nbody\r\n# Second\r\n'
        self.assertEqual(headings(bom_heading), ['First', 'Second'])
        self.assertEqual([p['anchor'] for p in sections(bom_heading)], ['first', 'second'])
        self.assertTrue(sections(bom_heading)[0]['content'].startswith('\ufeff# First'))
        # Only a closed leading frontmatter block is treated as metadata.
        closed = '---\ntitle: hidden\n- [ ] front task\n---\n# Real\n- [ ] real task\n'
        self.assertEqual(headings(closed), ['Real'])
        self.assertEqual(tasks(closed), [{'text': 'real task', 'done': False}])
        self.assertNotIn('front task', str(prose_lines(closed)))
        unclosed = '---\ntitle: kept\n# Later\nbody\n'
        self.assertEqual(headings(unclosed), ['Later'])
        self.assertIn('title: kept', prose_lines(unclosed))
        # Same-character sufficient-length closing fences only, trailing whitespace allowed.
        fenced = '# Code\n~~~py\n# not heading\n- [ ] not task\n~~~still code\n~~~   \n# Real\n- [ ] task\n'
        self.assertEqual(headings(fenced), ['Code', 'Real'])
        self.assertEqual(tasks(fenced), [{'text': 'task', 'done': False}])
        self.assertIn('# not heading', prose_lines(fenced) + ['# not heading'])
        self.assertNotIn('# not heading', prose_lines(fenced))
        mixed = '```\n# hidden\n~~~\n# still hidden\n```\n# Shown\n'
        self.assertEqual(headings(mixed), ['Shown'])
        shorter = '````\n# hidden\n```\n# still hidden\n````\n'
        self.assertEqual(headings(shorter), [])
        # Trailing ATX hashes only when separated by whitespace.
        self.assertEqual(headings('# C#\n# Title ###\n# Title#\n'), ['C#', 'Title', 'Title#'])
        # Korean headings, duplicate anchors, CRLF and empty sentinel.
        korean = '# 회고\r\n내용\r\n# 회고\r\n둘째\r\n'
        kparts = sections(korean)
        self.assertEqual([p['anchor'] for p in kparts], ['회고', '회고-1'])
        self.assertEqual(''.join(p['content'] for p in kparts), korean)
        empty = sections('')
        self.assertEqual(empty[0]['content'], '')
        self.assertEqual(empty[0]['heading'], 'Introduction')

    def test_blank_code_heading_and_prose_classification(self):
        self.assertFalse(has_prose(''))
        self.assertFalse(has_prose('   \n\n'))
        self.assertFalse(has_prose('# Only heading\n'))
        self.assertFalse(has_prose('```\ncode only\n```\n'))
        self.assertFalse(has_prose('---\na: b\n---\n'))
        self.assertTrue(has_prose('네'))
        self.assertTrue(has_prose('짧은 한국어 문장'))
        self.assertEqual(prose_lines('---\nmeta: value\n---\n# H\n한 줄\n```\ncode\n```\n'), ['한 줄'])
        self.assertEqual(tasks('# - [ ] heading not task\n- [x] real\n'), [{'text': 'real', 'done': True}])
        kinds = [entry['kind'] for entry in classify_lines('# H\n---\nfoo\n')]
        self.assertEqual(kinds, ['heading', 'prose', 'prose'])

    def test_markdown_heading_anchors_match_section_slugs(self):
        from app.markdown import md
        from app.chunking import slug
        source = '# 회고\n# 회고\n# C#\n'
        rendered = md.render(source)
        for name in ('회고', '회고-1', 'C#'):
            self.assertIn(slug(name), rendered)
        self.assertIn('id="회고"', rendered)
        self.assertIn('id="회고-1"', rendered)

    def test_title_only_snippet_prefers_body_section_over_frontmatter(self):
        note = {'id': '00000000-0000-0000-0000-000000000001',
                'workspace_id': '00000000-0000-0000-0000-000000000002',
                'title': 'Project', 'body': '---\nsecret: metadata\n---\n# Details\nBody evidence here', 'rev': 2}
        class Rows(list):
            def fetchall(self): return list(self)
            def fetchone(self): return self[0] if self else None
        class DB:
            def execute(self, sql, args=()):
                if 'SELECT id,rev' in sql:
                    return Rows([{'id': note['id'], 'rev': 2}])
                return Rows([note])
        with patch.object(read_service, 'db', side_effect=lambda: nullcontext(DB())):
            hits = read_service.search_notes('Project', 'keyword', [note['id']])
        self.assertTrue(hits)
        self.assertIn('Body evidence here', hits[0]['snippet'])
        self.assertNotIn('secret: metadata', hits[0]['snippet'])

    def test_heading_parser_scales_linearly_with_internal_spaces(self):
        import time
        for count in (2000, 4000, 8000, 16000):
            line = '# alpha' + (' ' * count) + 'beta'
            started = time.monotonic()
            parsed = headings(line)
            elapsed = time.monotonic() - started
            self.assertEqual(parsed, ['alpha' + (' ' * count) + 'beta'])
            self.assertLess(elapsed, 0.1, f'heading parse too slow for {count} spaces: {elapsed:.4f}s')
            classified = classify_lines(line + '\nbody')
            self.assertEqual(classified[0]['raw'], line + '\n')
            self.assertEqual(classified[0]['heading'], 'alpha' + (' ' * count) + 'beta')
