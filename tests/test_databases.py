import math
import unittest

from app.databases_api import (
    STARTER_TEMPLATES,
    STARTER_TEMPLATES_EN,
    reject_nul,
    validate_properties,
    validate_row_values,
)


class DatabaseValidationTests(unittest.TestCase):
    def test_starter_templates_validate_cleanly(self):
        for catalog in (STARTER_TEMPLATES, STARTER_TEMPLATES_EN):
            for key, tpl in catalog.items():
                props = validate_properties(tpl["properties"])
                self.assertGreaterEqual(len(props), 2, msg=f"template {key} should have properties")
                for row in tpl["sample_rows"]:
                    vals = validate_row_values(row["values"], props)
                    self.assertIsInstance(vals, dict)
                    self.assertNotEqual(row.get("cover"), "gradient-aurora")

    def test_validate_properties_rejects_duplicates_bad_types_and_bounds(self):
        with self.assertRaises(ValueError):
            validate_properties(
                [{"id": "status", "name": "Status", "type": "text"}, {"id": "status", "name": "Dup", "type": "text"}]
            )
        with self.assertRaises(ValueError):
            validate_properties([{"id": "x", "name": "Bad", "type": "script"}])
        with self.assertRaises(ValueError):
            validate_properties([{"id": "x", "name": "X", "type": "text"}] * 31)
        with self.assertRaises(ValueError):
            validate_properties(
                [{"id": "s", "name": "S", "type": "select", "options": [{"value": f"o{i}", "color": "gray"} for i in range(41)]}]
            )
        with self.assertRaises(ValueError):
            validate_properties(
                [{"id": "s", "name": "S", "type": "select", "options": [
                    {"value": "A", "color": "gray"}, {"value": "A", "color": "blue"}]}]
            )
        with self.assertRaises(ValueError):
            validate_properties(
                [{"id": "s", "name": "S", "type": "select", "options": [{"value": "A", "color": "chartreuse"}]}]
            )
        with self.assertRaises(ValueError):
            validate_properties([{"id": "x", "name": "N" * 61, "type": "text"}])
        # Commas are valid label characters; configurable options are preserved.
        props = validate_properties(
            [{"id": "s", "name": "Status", "type": "select",
              "options": [{"value": "In progress, review", "color": "blue"}]}]
        )
        self.assertEqual(props[0]["options"][0]["value"], "In progress, review")

    def test_validate_row_values_is_strict_and_lossless(self):
        props = validate_properties(
            [
                {"id": "done", "name": "Done", "type": "checkbox"},
                {"id": "pts", "name": "Points", "type": "number"},
                {"id": "due", "name": "Due", "type": "date"},
                {"id": "status", "name": "Status", "type": "select",
                 "options": [{"value": "One", "color": "gray"}, {"value": "Two", "color": "blue"}]},
                {"id": "tags", "name": "Tags", "type": "multi_select",
                 "options": [{"value": "RAG", "color": "blue"}, {"value": "Wiki", "color": "purple"}]},
                {"id": "url", "name": "URL", "type": "url"},
                {"id": "note", "name": "Note", "type": "text"},
            ]
        )
        vals = validate_row_values(
            {
                "done": False,
                "pts": 0,
                "due": "2024-02-29",
                "status": "One",
                "tags": ["RAG", "Wiki"],
                "url": "https://example.invalid/x?a=1",
                "note": "안녕 Cafe\u0301",
            },
            props,
        )
        self.assertEqual(vals, {
            "done": False, "pts": 0, "due": "2024-02-29", "status": "One",
            "tags": ["RAG", "Wiki"], "url": "https://example.invalid/x?a=1", "note": "안녕 Cafe\u0301",
        })
        self.assertEqual(validate_row_values({"tags": []}, props), {"tags": []})
        self.assertEqual(validate_row_values({"done": None}, props), {})
        self.assertEqual(validate_row_values({}, props), {})

        bad_values = [
            {"done": 1}, {"done": "false"}, {"done": 0},
            {"pts": True}, {"pts": "42"}, {"pts": float("nan")}, {"pts": math.inf},
            {"due": "2026-02-31"}, {"due": "2026-1-2"}, {"due": "2024-02-30"},
            {"status": "Other"}, {"status": ""}, {"status": "One\nTwo"},
            {"tags": ["RAG", "RAG"]}, {"tags": ["Other"]}, {"tags": "RAG"},
            {"tags": ["x" * 61]}, {"tags": [f"t{i}" for i in range(21)]},
            {"url": "javascript:alert(1)"}, {"url": "ftp://example.invalid"},
            {"url": "https://user:pass@example.invalid"}, {"url": "https://example.invalid/a b"},
            {"url": "https://example.invalid/" + "x" * 281},
            {"note": "x" * 301}, {"note": " padded "}, {"note": "a\x00b"},
            {"note": 5}, {"unknown": "ignored"}, {1: "x"},
        ]
        for patch in bad_values:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                validate_row_values(patch, props)
        for non_object in ([], "x", 1, True):
            with self.subTest(non_object=non_object), self.assertRaises(ValueError):
                validate_row_values(non_object, props)
        with self.assertRaises(ValueError):
            reject_nul({"x": ["a\x00b"]})


if __name__ == "__main__":
    unittest.main()
