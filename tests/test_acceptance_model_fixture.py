"""Model-free A1 harness option tests; never launch Docker or fetch assets."""
import argparse
import ast
import hashlib
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch
from scripts import acceptance_model_fixture as fixture


class ModelFixtureOption(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix='graphstead-a1-model--', dir='/tmp')
        self.root = Path(self.temp.name); self.root.chmod(0o700)
        self.cache = self.root/'multilingual-snapshot'; self.cache.mkdir()
        self.stage = self.root/'staging'; self.stage.mkdir()
        self.manifest = {}
        # Only unit hashes are injected; no fake model is ever passed to runtime
        # inference or labeled as real model/acceptance evidence.
        for name in fixture.FILES:
            value = ('synthetic fixture '+name).encode()
            (self.cache/name).write_bytes(value)
            self.manifest[name] = (len(value), hashlib.sha256(value).hexdigest())
        self.override = patch.object(fixture, 'FILES', self.manifest)
        self.override.start()

    def tearDown(self):
        self.override.stop(); self.temp.cleanup()

    def rejected(self, source=None):
        with self.assertRaisesRegex(fixture.InvalidModelFixture, '^Invalid approved model fixture$'):
            fixture.stage_fixture(source or self.cache, self.stage)
        self.assertFalse((self.stage/'test-results/model-fixture').exists())

    def test_verified_copy_is_private_build_excluded_and_read_only_mounted(self):
        target = fixture.stage_fixture(self.cache, self.stage)
        self.assertEqual(target, self.stage/'test-results/model-fixture')
        self.assertEqual({p.name for p in target.iterdir()}, set(self.manifest))
        for name in self.manifest:
            self.assertEqual((target/name).read_bytes(), (self.cache/name).read_bytes())
            self.assertEqual((target/name).stat().st_mode & 0o777, 0o444)
            self.assertNotEqual((target/name).stat().st_ino, (self.cache/name).stat().st_ino)
        source = Path('compose.yml').read_text()
        mounted = fixture.mount_fixture(source, target)
        self.assertEqual(mounted.count('read_only: true'), 2)
        self.assertEqual(mounted.count('create_host_path: false'), 2)
        self.assertNotIn(str(self.cache), mounted)
        self.assertIn('test-results', Path('.dockerignore').read_text().splitlines())
        shutil.rmtree(self.stage)
        self.assertTrue(self.cache.exists())

    def test_missing_unexpected_size_and_hash_fail_before_mount(self):
        name = 'config.json'; original = (self.cache/name).read_bytes()
        (self.cache/name).unlink(); self.rejected()
        (self.cache/name).write_bytes(original+b'!'); self.rejected()
        (self.cache/name).write_bytes(b'x'*len(original)); self.rejected()
        (self.cache/name).write_bytes(original)
        (self.cache/'unexpected').write_text('not a model asset'); self.rejected()

    def test_symlink_file_directory_and_hardlink_are_rejected(self):
        name = 'config.json'; saved = self.root/'saved'; (self.cache/name).rename(saved)
        (self.cache/name).symlink_to(saved); self.rejected(); (self.cache/name).unlink()
        os.link(saved, self.cache/name); self.rejected(); (self.cache/name).unlink()
        saved.rename(self.cache/name)
        alias = self.root/'alias'; self.cache.rename(alias)
        self.cache.symlink_to(alias, target_is_directory=True); self.rejected()
        self.cache.unlink(); alias.rename(self.cache)

    def test_unsafe_host_paths_and_nonprivate_owner_root_are_rejected(self):
        for source in (Path('/'), Path('/models'), Path('relative/cache'), self.cache/'..'/'multilingual-snapshot'):
            self.rejected(source)
        self.root.chmod(0o755)
        self.rejected()
        self.root.chmod(0o700)

    def test_existing_copy_is_not_deleted_and_mount_shape_fails_closed(self):
        target = fixture.stage_fixture(self.cache, self.stage)
        with self.assertRaises(fixture.InvalidModelFixture): fixture.stage_fixture(self.cache, self.stage)
        self.assertTrue(target.exists())
        with self.assertRaises(fixture.InvalidModelFixture): fixture.mount_fixture('unexpected compose shape', target)

    def test_no_option_defaults_preserve_existing_harness_behavior(self):
        tree = ast.parse(Path('scripts/acceptance.py').read_text())
        statements = []
        for node in tree.body:
            if isinstance(node, ast.Assign) and any(isinstance(target, ast.Name) and target.id == 'parser' for target in node.targets):
                statements.append(node)
            elif isinstance(node, ast.Expr) and isinstance(node.value, ast.Call) and isinstance(node.value.func, ast.Attribute) and isinstance(node.value.func.value, ast.Name) and node.value.func.value.id == 'parser':
                statements.append(node)
        namespace = {'argparse': argparse, 'pathlib': __import__('pathlib')}
        exec(compile(ast.Module(body=statements, type_ignores=[]), '<harness parser>', 'exec'), namespace)
        defaults = namespace['parser'].parse_args([])
        self.assertIsNone(defaults.model_fixture)
        self.assertFalse(defaults.keep or defaults.collaboration or defaults.workspace_access or defaults.owner_setup)
        self.assertEqual(defaults.port, 18436)
        self.assertEqual(Path('compose.yml').read_text().count('    volumes: ["models:/models"]'), 2)


if __name__ == '__main__': unittest.main()
