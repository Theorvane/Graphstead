import unittest

from app.domain import cover_rules as rules
from app.domain import collection_rules as collection_rules
from scripts import verify_cover_gallery as gallery_verify


class CoverRulesTests(unittest.TestCase):
    def test_presets_exact_and_parity(self):
        expected = (
            'gradient-slate', 'gradient-dawn', 'gradient-ocean', 'gradient-forest',
            'gradient-lavender', 'gradient-mist', 'gradient-aurora',
            'solid-sand', 'solid-blue', 'solid-moss', 'solid-plum',
        )
        self.assertEqual(tuple(rules.COVER_PRESETS), expected)
        self.assertEqual(len(rules.COVER_PRESETS), 11)
        for preset in expected:
            self.assertEqual(rules.strict_cover(preset), preset)
            self.assertTrue(rules.is_preset(preset))
        self.assertEqual(collection_rules.strict_cover('gradient-ocean'), 'gradient-ocean')

    def test_handles_exact_length_and_rules(self):
        hex32 = '9b109ace983c4e8b8bb57aff89529dac'
        handle = 'cover:' + hex32
        self.assertEqual(len(handle), 38)
        self.assertEqual(rules.strict_cover(handle), handle)
        self.assertTrue(rules.is_cover_handle(handle))
        self.assertEqual(rules.asset_hex_from_handle(handle), hex32)
        self.assertEqual(rules.handle_from_asset_id(rules.asset_uuid_from_handle(handle)), handle)
        self.assertEqual(rules.strict_cover(None), '')
        self.assertEqual(rules.strict_cover(''), '')

    def test_new_writes_reject_urls_css_controls_whitespace_and_malformed(self):
        bad_values = [
            'https://example.com/a.jpg', 'http://example.com/a', '//example.com/a',
            'data:image/png;base64,abc', 'javascript:alert(1)', 'url(https://x)',
            'background: red', 'gradient-ocean ', ' gradient-ocean', 'gradient-ocean\n',
            'gradient-ocean\x00', 'cover:' + 'A' * 32, 'cover:' + 'g' * 32,
            'cover:' + 'a' * 31, 'cover:' + 'a' * 33, 'cover:9b109ace-983c-4e8b-8bb5-7aff89529dac',
            'blue', '!important', 'x' * 65, 'cover:' + 'a' * 32 + '\n',
            7, True, ['gradient-ocean'], {'cover': 'x'}, b'gradient-ocean',
        ]
        for bad in bad_values:
            with self.subTest(value=bad):
                with self.assertRaises(ValueError):
                    rules.strict_cover(bad)
                self.assertFalse(rules.is_valid_new_cover(bad))

    def test_legacy_compare_and_round_trip_only(self):
        for legacy in ('blue', 'legacy value', 'x' * 64, 'gradient-OLD', 'blue\n'):
            with self.subTest(legacy=legacy):
                self.assertEqual(rules.normalize_note_cover(legacy), legacy)
                self.assertEqual(collection_rules.normalize_note_cover(legacy), legacy)
                self.assertTrue(rules.compare_cover(legacy, legacy))
                self.assertEqual(rules.legacy_cover_value(legacy), legacy)
                with self.assertRaises(ValueError):
                    rules.strict_cover(legacy)
        # 64/65 boundary and NUL/type rejection on legacy comparison
        self.assertEqual(rules.legacy_cover_value('x' * 64), 'x' * 64)
        with self.assertRaises(ValueError):
            rules.legacy_cover_value('x' * 65)
        with self.assertRaises(ValueError):
            rules.legacy_cover_value('blue\x00')
        with self.assertRaises(ValueError):
            rules.legacy_cover_value(None)
        self.assertFalse(rules.compare_cover('blue', 'green'))
        self.assertEqual(collection_rules.expected_cover_value('blue'), 'blue')
        with self.assertRaises(ValueError):
            collection_rules.strict_cover('blue')

    def test_packaged_gallery_verifies_and_detects_tampering(self):
        self.assertEqual(gallery_verify.verify_gallery(), [])
        import json
        import shutil
        import tempfile
        from pathlib import Path
        src = Path(gallery_verify.GALLERY)
        with tempfile.TemporaryDirectory() as tmp:
            dst = Path(tmp) / 'cover_gallery'
            shutil.copytree(src, dst)
            self.assertEqual(gallery_verify.verify_gallery(dst), [])
            manifest = json.loads((dst / 'manifest.json').read_text(encoding='utf-8'))
            # Missing file fails verification.
            first = manifest['entries'][0]['variants']['card']['path']
            (dst / first).unlink()
            self.assertTrue(any('missing' in e for e in gallery_verify.verify_gallery(dst)))
        with tempfile.TemporaryDirectory() as tmp:
            dst = Path(tmp) / 'cover_gallery'
            shutil.copytree(src, dst)
            manifest = json.loads((dst / 'manifest.json').read_text(encoding='utf-8'))
            manifest['entries'][0]['variants']['card']['sha256'] = '0' * 64
            (dst / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
            self.assertTrue(any('sha256' in e for e in gallery_verify.verify_gallery(dst)))
        # All five categories and bilingual search metadata exist.
        manifest = json.loads((src / 'manifest.json').read_text(encoding='utf-8'))
        self.assertGreaterEqual(len(manifest['entries']), 9)
        self.assertEqual({e['category'] for e in manifest['entries']},
                         {'nature', 'architecture', 'minimal', 'abstract', 'space'})
        for entry in manifest['entries']:
            self.assertTrue(entry['title']['ko'] and entry['title']['en'])
            self.assertTrue(entry['tags']['ko'] and entry['tags']['en'])


if __name__ == '__main__':
    unittest.main()
