import ast
import pathlib
import unittest
from app.application.notes import NoteService
from app.domain.titles import title_ok
from app.domain.preview import render_preview

class DocumentBoundaryTests(unittest.TestCase):
    def test_core_has_no_platform_or_framework_imports(self):
        root = pathlib.Path(__file__).resolve().parent.parent
        for directory in ('app/domain', 'app/application'):
            for path in (root/directory).glob('*.py'):
                if path.name.startswith('._'): continue
                for node in ast.walk(ast.parse(path.read_text())):
                    imports = [alias.name for alias in node.names] if isinstance(node, ast.Import) else [node.module or ''] if isinstance(node, ast.ImportFrom) else []
                    for name in imports:
                        self.assertFalse(set(name.split('.')) & {'os', 'pathlib', 'fastapi', 'store', 'infra', 'psycopg', 'boto3', 'neo4j', 'httpx'}, (path.name, name))

    def test_commands_preserve_source_and_revision(self):
        calls = []
        body = '\ufeff# Cafe\u0301\r\n\r\nUnchanged  \r\n'
        def write(*args, **kwargs):
            calls.append((args, kwargs))
            return 'synthetic-note'
        service = NoteService(write, lambda _: {'title': 'Synthetic', 'body': body})
        self.assertEqual(service.create({'title': 'Synthetic', 'body': body}), {'id': 'synthetic-note'})
        self.assertEqual(calls[-1][0], ('Synthetic', body))
        service.update('synthetic-note', {'title': 'Renamed', 'body': body, 'rev': 7})
        self.assertEqual(calls[-1][0], ('Renamed', body, 'synthetic-note', 7))
        self.assertEqual(service.delete('synthetic-note', {'rev': 7}), {'ok': True})
        self.assertEqual(calls[-1], (('Synthetic', body, 'synthetic-note', 7), {'deleted': True}))

    def test_conflict_propagates_without_retry_or_reconstruction(self):
        def conflict(*args): raise RuntimeError('Revision conflict; reload before saving')
        with self.assertRaisesRegex(RuntimeError, 'Revision conflict'):
            NoteService(conflict, None).update('synthetic', {'body': 'raw', 'rev': 1})

    def test_titles_validate_without_normalizing_document_body(self):
        self.assertEqual(title_ok(' Cafe\u0301 '), 'Café')
        for title in ('../private', 'path/name', '[[link]]', 'bad\x00title'):
            with self.assertRaises(ValueError): title_ok(title)

    def test_preview_keeps_metadata_literal_and_active_content_inert(self):
        result = render_preview({'body': '\ufeff---\r\nlabel: synthetic\r\n---\r\n\n<script>alert(1)</script>\n\n```js\nwindow.secret=1\n```'})['html']
        self.assertTrue(result.startswith('<pre>'))
        self.assertNotIn('<script>', result)
        self.assertIn('<pre><code>', result)
        with self.assertRaises(ValueError): render_preview({'body': 'x' * 262145})

if __name__ == '__main__': unittest.main()
