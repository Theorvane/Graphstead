import unittest
from app.databases_api import STARTER_TEMPLATES, validate_properties, validate_row_values


class DatabaseValidationTests(unittest.TestCase):
    def test_starter_templates_validate_cleanly(self):
        for key, tpl in STARTER_TEMPLATES.items():
            props = validate_properties(tpl["properties"])
            self.assertGreaterEqual(len(props), 2, msg=f"template {key} should have properties")
            for row in tpl["sample_rows"]:
                vals = validate_row_values(row["values"], props)
                self.assertIsInstance(vals, dict)

    def test_validate_properties_rejects_duplicates_and_bad_types(self):
        with self.assertRaises(ValueError):
            validate_properties(
                [{"id": "status", "name": "Status", "type": "text"}, {"id": "status", "name": "Dup", "type": "text"}]
            )
        with self.assertRaises(ValueError):
            validate_properties([{"id": "x", "name": "Bad", "type": "script"}])

    def test_validate_row_values_coerces_checkbox_number_and_multi_select(self):
        props = validate_properties(
            [
                {"id": "done", "name": "Done", "type": "checkbox"},
                {"id": "pts", "name": "Points", "type": "number"},
                {"id": "tags", "name": "Tags", "type": "multi_select", "options": []},
            ]
        )
        vals = validate_row_values(
            {"done": 1, "pts": "42", "tags": ["RAG", "Wiki"], "unknown": "ignored"},
            props,
        )
        self.assertEqual(vals, {"done": True, "pts": 42, "tags": ["RAG", "Wiki"]})


if __name__ == "__main__":
    unittest.main()
