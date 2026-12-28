"""Local contracts only; no provider/model or persistent service is contacted."""
import hashlib
import unittest
from contextlib import nullcontext
from unittest.mock import patch
from fastapi import HTTPException
from app.domain.knowledge import identity, embedding_key, retry_delay, state
from app.chunking import sections, VERSION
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
