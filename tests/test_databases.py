import json
import math
import unittest
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import patch

from app import databases_api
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

    def test_tasks_templates_include_multi_select_tags(self):
        for lang, catalog, tag_name in (("ko", STARTER_TEMPLATES, "태그"), ("en", STARTER_TEMPLATES_EN, "Tags")):
            tpl = catalog["tasks"]
            props = validate_properties(tpl["properties"])
            by_id = {p["id"]: p for p in props}
            self.assertTrue({"status", "priority", "due", "tags", "owner", "done"} <= set(by_id), msg=lang)
            tags = by_id["tags"]
            self.assertEqual(tags["name"], tag_name)
            self.assertEqual(tags["type"], "multi_select")
            self.assertGreaterEqual(len(tags["options"]), 2)
            for row in tpl["sample_rows"]:
                vals = validate_row_values(row["values"], props)
                if "tags" in row["values"]:
                    self.assertEqual(vals["tags"], row["values"]["tags"])
                    self.assertLessEqual(len(vals["tags"]), 20)

    def test_tasks_seed_tags_scope_and_wiki_hub_strict_validation(self):
        def run_create(body):
            routes = {}

            class FakeApp:
                def _route(self, method, path):
                    def register(fn):
                        routes[(method, path)] = fn
                        return fn

                    return register

                def get(self, path):
                    return self._route("GET", path)

                def post(self, path):
                    return self._route("POST", path)

                def put(self, path):
                    return self._route("PUT", path)

                def delete(self, path):
                    return self._route("DELETE", path)

            databases_api.register_databases_api(FakeApp(), current=None, write_guard=None)
            inserted = []

            class FakeConnection:
                def execute(self, sql, params=None):
                    inserted.append((sql, params))
                    rec = None
                    if "INSERT INTO workspace_databases" in sql:
                        (
                            did,
                            wid,
                            name,
                            icon,
                            description,
                            props,
                            default_view,
                            views,
                            default_view_id,
                            user_id,
                        ) = params
                        rec = {
                            "id": did,
                            "workspace_id": wid,
                            "name": name,
                            "icon": icon,
                            "description": description,
                            "properties": json.loads(props),
                            "default_view": default_view,
                            "views": json.loads(views),
                            "default_view_id": default_view_id,
                            "rev": 1,
                            "content_rev": 1,
                            "created": "2026-01-01T00:00:00Z",
                            "updated": "2026-01-01T00:00:00Z",
                        }
                    return SimpleNamespace(fetchone=lambda: rec)

            @contextmanager
            def fake_mutation(scope, flag):
                yield FakeConnection()

            scope = SimpleNamespace(
                principal=SimpleNamespace(workspace_id="workspace", user_id="user"),
                can_create=lambda c: None,
            )
            with patch.object(databases_api, "mutation", fake_mutation):
                result = routes[("POST", "/api/databases")](
                    {"name": "Seeded", **body}, {"scope": scope}
                )
            return result, inserted

        for lang, catalog in (("ko", STARTER_TEMPLATES), ("en", STARTER_TEMPLATES_EN)):
            old_tasks_props = [
                prop for prop in catalog["tasks"]["properties"] if prop["id"] != "tags"
            ]
            result, inserted = run_create(
                {
                    "template": "tasks",
                    "lang": lang,
                    "properties": old_tasks_props,
                    "seed_samples": True,
                }
            )
            self.assertEqual(result["row_count"], 3)
            task_rows = [params for sql, params in inserted if "INSERT INTO database_rows" in sql]
            self.assertEqual(len(task_rows), 3)
            for params in task_rows:
                self.assertNotIn("tags", json.loads(params[6]))
            with self.assertRaisesRegex(ValueError, "Unknown property id: tags"):
                validate_row_values({"tags": ["RAG"]}, validate_properties(old_tasks_props))
            new_result, new_inserted = run_create(
                {
                    "template": "tasks",
                    "lang": lang,
                    "properties": catalog["tasks"]["properties"],
                    "seed_samples": True,
                }
            )
            self.assertEqual(new_result["row_count"], 3)
            new_rows = [
                params for sql, params in new_inserted if "INSERT INTO database_rows" in sql
            ]
            self.assertTrue(any("tags" in json.loads(params[6]) for params in new_rows))
            narrow_props = [
                {**prop, "options": [{"value": "Only", "color": "gray"}]}
                if prop["id"] == "tags"
                else prop
                for prop in catalog["tasks"]["properties"]
            ]
            _, narrow_inserted = run_create(
                {
                    "template": "tasks",
                    "lang": lang,
                    "properties": narrow_props,
                    "seed_samples": True,
                }
            )
            narrow_rows = [
                params for sql, params in narrow_inserted if "INSERT INTO database_rows" in sql
            ]
            for params in narrow_rows:
                self.assertNotIn("tags", json.loads(params[6]))
            old_wiki_props = [
                prop for prop in catalog["wiki_hub"]["properties"] if prop["id"] != "tags"
            ]
            with self.assertRaisesRegex(ValueError, "Unknown property id: tags"):
                run_create(
                    {
                        "template": "wiki_hub",
                        "lang": lang,
                        "properties": old_wiki_props,
                        "seed_samples": True,
                    }
                )

    def test_multi_select_lossless_bounds_and_option_validation(self):
        props = validate_properties(
            [
                {
                    "id": "tags",
                    "name": "Tags",
                    "type": "multi_select",
                    "options": [
                        {"value": "In progress, review", "color": "blue"},
                        {"value": "RAG", "color": "purple"},
                    ],
                },
                {"id": "labels", "name": "Labels", "type": "multi_select", "options": []},
            ]
        )
        self.assertEqual(
            validate_row_values({"tags": ["In progress, review", "RAG"]}, props),
            {"tags": ["In progress, review", "RAG"]},
        )
        self.assertEqual(validate_row_values({"tags": []}, props), {"tags": []})
        twenty = [f"t{i}" for i in range(20)]
        self.assertEqual(validate_row_values({"labels": twenty}, props), {"labels": twenty})
        bad_values = [
            {"labels": twenty + ["t20"]},
            {"labels": ["a\x00b"]},
            {"labels": ["x" * 61]},
            {"labels": ["line\nbreak"]},
            {"labels": ["dup", "dup"]},
            {"labels": "not-a-list"},
            {"tags": ["In progress"]},
            {"tags": ["In progress, review", "In progress, review"]},
        ]
        for patch in bad_values:
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                validate_row_values(patch, props)
        for options in (
            [{"value": "a\x00b", "color": "gray"}],
            [{"value": "x" * 61, "color": "gray"}],
            [{"value": "bad\nvalue", "color": "gray"}],
        ):
            with self.subTest(options=options), self.assertRaises(ValueError):
                validate_properties(
                    [{"id": "t", "name": "T", "type": "multi_select", "options": options}]
                )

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
