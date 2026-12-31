"""Pure rules coverage for workspace note templates (Batch 1)."""
from datetime import datetime, timezone
import json
from pathlib import Path
import unicodedata
import unittest
import uuid

from app.domain import note_template_rules as rules
from app.domain.note_template_rules import NoteTemplateError


def instant_of(text):
    return datetime.fromisoformat(text.replace('Z', '+00:00')).astimezone(timezone.utc)


def definitions():
    return [
        {
            'id': 'status',
            'name': 'Status',
            'type': 'select',
            'options': [
                {'value': 'Open', 'color': 'blue'},
                {'value': 'Closed', 'color': 'green'},
            ],
            'rev': 1,
        },
        {
            'id': 'tags',
            'name': 'Tags',
            'type': 'multi_select',
            'options': [
                {'value': 'A', 'color': 'gray'},
                {'value': 'B', 'color': 'red'},
            ],
            'rev': 1,
        },
        {'id': 'done', 'name': 'Done', 'type': 'checkbox', 'options': [], 'rev': 1},
        {'id': 'count', 'name': 'Count', 'type': 'number', 'options': [], 'rev': 1},
        {'id': 'note', 'name': 'Note', 'type': 'text', 'options': [], 'rev': 1},
        {'id': 'link', 'name': 'Link', 'type': 'url', 'options': [], 'rev': 1},
        {'id': 'when', 'name': 'When', 'type': 'date', 'options': [], 'rev': 1},
    ]


def base_fields(**overrides):
    data = {
        'name': 'Standup',
        'description': 'Team sync',
        'title_pattern': '{{date}} {{title}}',
        'body': '## Agenda\r\n',
        'icon': 'i:pen',
        'cover': 'gradient-mist',
        'properties': {'status': 'Open', 'done': False, 'count': 0},
        'collection_ids': [],
    }
    data.update(overrides)
    return data


class NoteTemplateRulesTests(unittest.TestCase):
    def setUp(self):
        self.cases = json.loads(
            Path(__file__).with_name('note-template-cases.json').read_text(encoding='utf-8')
        )

    def test_shared_render_vectors(self):
        for case in self.cases['render_cases']:
            with self.subTest(case=case['name']):
                if 'expected_error' in case:
                    with self.assertRaises(NoteTemplateError) as err:
                        rules.render_title(
                            case['pattern'], case['title'],
                            instant=instant_of(case['instant']),
                            timezone=case['timezone'],
                        )
                    self.assertEqual(err.exception.code, case['expected_error'])
                else:
                    rendered = rules.render_title(
                        case['pattern'], case['title'],
                        instant=instant_of(case['instant']),
                        timezone=case['timezone'],
                    )
                    self.assertEqual(rendered, case['expected'])

    def test_escape_literal_and_roundtrip(self):
        instant = instant_of('2026-12-30T15:05:00Z')
        for case in self.cases['escape_cases']:
            with self.subTest(title=case['title']):
                escaped = rules.escape_title_literal(case['title'])
                self.assertEqual(escaped, case['escaped'])
                rendered = rules.render_title(
                    escaped, 'ignored', instant=instant, timezone='UTC',
                )
                self.assertEqual(rendered, case['title'])

    def test_pattern_validation_static_parts_and_controls(self):
        self.assertEqual(rules.validate_title_pattern('{{date}} {{title}}'), '{{date}} {{title}}')
        for bad in ('{{unknown}}', '{{date', 'date}}', 'x' * 181, 'a/b', '{{date}}\n'):
            with self.subTest(bad=bad[:16]), self.assertRaises(NoteTemplateError):
                rules.validate_title_pattern(bad)

    def test_fields_valid_bom_crlf_nfd_and_property_preservation(self):
        body = '\ufeff# Title\r\nCafe\u0301\r\n\tbody\x00'[:-1]
        data = base_fields(
            name='  Stand\u0065\u0301  ',
            description='line1\nline2\ttab',
            body=body,
            properties={'status': 'Open', 'tags': ['A', 'B'], 'done': False, 'count': 0},
            collection_ids=[str(uuid.UUID(int=2)), str(uuid.UUID(int=1))],
        )
        clean = rules.validate_fields(data, definitions())
        self.assertEqual(clean['name'], unicodedata.normalize('NFC', 'Stand\u0065\u0301').strip())
        self.assertEqual(clean['body'], body)
        self.assertFalse(clean['properties']['done'])
        self.assertEqual(clean['properties']['count'], 0)
        self.assertEqual(clean['properties']['tags'], ['A', 'B'])
        self.assertEqual(clean['collection_ids'], sorted(clean['collection_ids']))

    def test_strict_types_and_unknown_fields(self):
        defs = definitions()
        bad_cases = [
            base_fields(name=''),
            base_fields(name='a' * 101),
            base_fields(name='a\nb'),
            base_fields(name='bad\x00'),
            base_fields(name='bad\ud800'),
            base_fields(description='a' * 501),
            base_fields(description='bad\x01'),
            base_fields(title_pattern='{{date}}\r'),
            base_fields(icon='i' * 17),
            base_fields(icon='i\x01'),
            base_fields(cover='not-a-cover'),
            base_fields(properties={str(i): 'x' for i in range(31)}),
            base_fields(properties={'done': 1}),
            base_fields(properties={'count': True}),
            base_fields(properties={'count': float('inf')}),
            base_fields(properties={'status': None}),
            base_fields(properties={'status': 'Missing'}),
            base_fields(properties={'missing': 'x'}),
            base_fields(properties={'when': '2026-99-99'}),
            base_fields(properties={'link': 'javascript:alert(1)'}),
            base_fields(collection_ids=[str(uuid.UUID(int=1)), str(uuid.UUID(int=1))]),
            base_fields(collection_ids=[str(uuid.UUID(int=i)) for i in range(21)]),
            base_fields(collection_ids=['not-a-uuid']),
            {**base_fields(), 'extra': 'x'},
        ]
        for index, case in enumerate(bad_cases):
            with self.subTest(index=index), self.assertRaises(NoteTemplateError):
                rules.validate_fields(case, defs)

    def test_property_limit_false_zero_and_stale_assessment(self):
        defs = definitions()
        thirty = {f'p{i}': 'x' for i in range(30)}
        defs.extend(
            {'id': f'p{i}', 'name': f'P{i}', 'type': 'text', 'options': [], 'rev': 1}
            for i in range(30)
        )
        clean = rules.validate_fields(base_fields(properties=thirty), defs)
        self.assertEqual(len(clean['properties']), 30)
        thirty_one = dict(thirty)
        thirty_one['p30'] = 'x'
        with self.assertRaises(NoteTemplateError):
            rules.validate_fields(base_fields(properties=thirty_one), defs)
        self.assertTrue(rules.property_values_valid({'done': False, 'count': 0}, defs))
        self.assertFalse(rules.property_values_valid({'status': 'Stale'}, definitions()))
        self.assertFalse(rules.property_values_valid({'missing': 'x'}, defs))
        self.assertFalse(rules.property_values_valid({'done': 0}, defs))

    def test_body_byte_limit_and_control_rejection(self):
        defs = definitions()
        max_body = 'a' * rules.MAX_BODY_BYTES
        self.assertEqual(rules.validate_fields(base_fields(body=max_body), defs)['body'], max_body)
        with self.assertRaises(NoteTemplateError) as err:
            rules.validate_fields(base_fields(body='a' * (rules.MAX_BODY_BYTES + 1)), defs)
        self.assertEqual(err.exception.code, 'template_too_large')
        with self.assertRaises(NoteTemplateError):
            rules.validate_fields(base_fields(body='bad\x01body'), defs)
        with self.assertRaises(NoteTemplateError):
            rules.validate_fields(base_fields(body='bad\x00body'), defs)

    def test_all_presets_and_photo_handles_rejected(self):
        defs = definitions()
        for preset in (
            'gradient-slate', 'gradient-dawn', 'gradient-ocean', 'gradient-forest',
            'gradient-lavender', 'gradient-mist', 'gradient-aurora', 'solid-sand',
            'solid-blue', 'solid-moss', 'solid-plum',
        ):
            self.assertEqual(rules.validate_fields(base_fields(cover=preset), defs)['cover'], preset)
        self.assertEqual(rules.validate_fields(base_fields(cover=''), defs)['cover'], '')
        for handle in ('cover:' + 'a' * 32, 'cover:' + 'A' * 32, 'cover:abc', 'https://example.invalid/x'):
            with self.subTest(handle=handle):
                with self.assertRaises(NoteTemplateError):
                    rules.validate_fields(base_fields(cover=handle), defs)
        with self.assertRaises(NoteTemplateError) as err:
            rules.validate_fields(base_fields(cover='cover:' + 'a' * 32), defs)
        self.assertEqual(err.exception.code, 'template_photo_unsupported')

    def test_timezone_and_181_literal(self):
        instant = instant_of('2026-12-30T15:05:00Z')
        for bad in ('', 'x' * 65, 'Mars/Olympus', 'UTC\n'):
            with self.subTest(bad=bad), self.assertRaises(NoteTemplateError) as err:
                rules.render_title('{{date}}', '', instant=instant, timezone=bad)
            self.assertEqual(err.exception.code, 'template_timezone_invalid')
        self.assertEqual(
            rules.render_title('{{date}}', '', instant=instant, timezone='UTC'),
            '2026-12-30',
        )


if __name__ == '__main__':
    unittest.main()
