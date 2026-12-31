import json
import math
import unittest
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, patch

from fastapi import FastAPI

from app import collection_writes, collections_api
from app.domain import collection_rules as rules
from app.domain.collection_rules import (
    STARTER_TEMPLATES,
    STARTER_TEMPLATES_EN,
    reject_nul,
    validate_item_values,
    validate_properties,
)


class CollectionValidationTests(unittest.TestCase):
    def test_starter_templates_validate_cleanly(self):
        for catalog in (STARTER_TEMPLATES, STARTER_TEMPLATES_EN):
            for key, tpl in catalog.items():
                if key == "blank":
                    self.assertEqual(tpl["properties"], [])
                    self.assertEqual(tpl["sample_items"], [])
                    self.assertEqual(validate_properties(tpl["properties"]), [])
                    continue
                props = validate_properties(tpl["properties"])
                self.assertGreaterEqual(len(props), 2, msg=f"template {key} should have properties")
                for item in tpl["sample_items"]:
                    vals = validate_item_values(item["values"], props)
                    self.assertIsInstance(vals, dict)
                    self.assertNotEqual(item.get("cover"), "gradient-aurora")

    def test_template_defaults_and_strict_create_flags(self):
        app = FastAPI()
        scope = Mock()
        scope.principal = SimpleNamespace(workspace_id="workspace", user_id="user")
        collections_api.register_collections_api(app, current=lambda: None, write_guard=lambda: None)
        routes = {route.name: route.endpoint for route in app.routes if hasattr(route, "endpoint")}
        create = routes["create_collection"]
        create_item = routes["create_item"]
        duplicate_item = routes["duplicate_item"]

        class FakeCursor:
            def __init__(self, rec=None, content_rev=1):
                self.rec = rec
                self.content_rev = content_rev

            def fetchone(self):
                return self.rec

            def fetchall(self):
                return []

        def fake_connection(rec):
            conn = MagicMock()
            conn.execute.return_value = FakeCursor(rec)
            return conn

        def run_create(body, rec=None):
            conn = fake_connection(rec or {})
            fake_mutation = MagicMock()
            fake_mutation.return_value.__enter__.return_value = conn
            with (
                patch.object(collection_writes, "mutation", fake_mutation),
                patch.object(collection_writes.property_store, "validate_catalog_option_order_color"),
                patch.object(collection_writes.property_store, "property_definition_compat"),
                patch.object(collection_writes.property_store, "definition_exists", return_value=True),
                patch.object(collection_writes.property_store, "assert_fresh_property_allowed"),
                patch.object(collection_writes.property_store, "sync_property_definitions"),
                patch.object(collection_writes, "_collection_response", return_value={"id": "c"}),
                patch.object(collection_writes.store, "upload_note_object") as upload,
            ):
                result = create({"name": "Created", **body}, {"scope": scope})
                return result, conn.execute.call_args_list, upload

        result, calls, upload = run_create({})
        self.assertEqual(result, {"id": "c"})
        insert = next(call.args[1] for call in calls if "INSERT INTO collections" in call.args[0])
        self.assertEqual(json.loads(insert[5]), [])
        self.assertEqual(insert[6], "table")
        self.assertFalse(upload.called)

        # Explicit tasks template keeps task fallback preset; sample seeding is opt-in.
        result, calls, upload = run_create({"template": "tasks"})
        insert = next(call.args[1] for call in calls if "INSERT INTO collections" in call.args[0])
        props = json.loads(insert[5])
        self.assertEqual([p["id"] for p in props], ["status", "priority", "due", "tags", "owner"])
        self.assertEqual(insert[6], "board")
        self.assertFalse(any("INSERT INTO collection_items" in call.args[0] for call in calls))
        for bad in ("unknown", "", None, 7, ["tasks"]):
            with self.subTest(template=bad), patch.object(collection_writes, "mutation") as mutation:
                with self.assertRaisesRegex(ValueError, "Unknown template|Invalid|template"):
                    create({"name": "Bad", "template": bad}, {"scope": scope})
                self.assertFalse(mutation.called)
        for bad in ("yes", 1, 0, None):
            with self.subTest(create_documents=bad):
                with self.assertRaisesRegex(ValueError, "create_documents"):
                    create({"name": "Bad", "create_documents": bad}, {"scope": scope})
        for bad in ("yes", 1, 0, None):
            with self.subTest(create_document=bad):
                with self.assertRaisesRegex(ValueError, "create_document"):
                    create_item(
                        "00000000-0000-4000-8000-000000000001",
                        {"title": "Item", "expected_collection_rev": 1, "create_document": bad},
                        {"scope": scope},
                    )
                with self.assertRaisesRegex(ValueError, "create_document"):
                    duplicate_item(
                        "00000000-0000-4000-8000-000000000001",
                        "00000000-0000-4000-8000-000000000002",
                        {"expected_collection_rev": 1, "expected_item_rev": 1, "create_document": bad},
                        {"scope": scope},
                    )
        for bad_title in ("x" * 181, "", "   ", ".hidden", "bad/title", None, True, 5, {"x": 1}):
            with self.subTest(bad_title=bad_title), patch.object(collection_writes, "db") as db:
                with self.assertRaises((ValueError, Exception)):
                    create_item(
                        "00000000-0000-4000-8000-000000000001",
                        {"title": bad_title, "expected_collection_rev": 1, "create_document": True},
                        {"scope": scope},
                    )
                self.assertFalse(db.called)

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
            self.assertTrue({"status", "priority", "due", "tags", "owner"} <= set(by_id), msg=lang)
            self.assertNotIn("done", by_id, msg=lang)
            tags = by_id["tags"]
            self.assertEqual(tags["name"], tag_name)
            self.assertEqual(tags["type"], "multi_select")
            self.assertGreaterEqual(len(tags["options"]), 2)
            for item in tpl["sample_items"]:
                vals = validate_item_values(item["values"], props)
                if "tags" in item["values"]:
                    self.assertEqual(vals["tags"], item["values"]["tags"])
                    self.assertLessEqual(len(vals["tags"]), 20)

    def test_tasks_seed_tags_scope_and_wiki_hub_strict_validation(self):
        app = FastAPI()
        scope = Mock()
        scope.principal = SimpleNamespace(workspace_id="workspace", user_id="user")
        collections_api.register_collections_api(app, current=lambda: None, write_guard=lambda: None)
        create = next(route.endpoint for route in app.routes if route.name == "create_collection")

        def run_create(body):
            conn = MagicMock()
            conn.execute.return_value.fetchone.return_value = {}
            fake_mutation = MagicMock()
            fake_mutation.return_value.__enter__.return_value = conn
            with (
                patch.object(collection_writes, "mutation", fake_mutation),
                patch.object(collection_writes.property_store, "validate_catalog_option_order_color"),
                patch.object(collection_writes.property_store, "property_definition_compat"),
                patch.object(collection_writes.property_store, "definition_exists", return_value=True),
                patch.object(collection_writes.property_store, "assert_fresh_property_allowed"),
                patch.object(collection_writes.property_store, "sync_property_definitions"),
                patch.object(collection_writes, "_collection_response", return_value={}),
            ):
                create({"name": "Seeded", "create_documents": False, **body}, {"scope": scope})
                return [call.args for call in conn.execute.call_args_list]

        for lang, catalog in (("ko", STARTER_TEMPLATES), ("en", STARTER_TEMPLATES_EN)):
            old_tasks_props = [prop for prop in catalog["tasks"]["properties"] if prop["id"] != "tags"]
            inserted = run_create({
                "template": "tasks", "lang": lang, "properties": old_tasks_props, "seed_samples": True,
            })
            task_items = [params for sql, params in inserted if "INSERT INTO collection_items" in sql]
            self.assertEqual(len(task_items), 3)
            for params in task_items:
                self.assertNotIn("tags", json.loads(params[6]))
            with self.assertRaisesRegex(ValueError, "Unknown property id: tags"):
                validate_item_values({"tags": ["RAG"]}, validate_properties(old_tasks_props))
            new_inserted = run_create({
                "template": "tasks", "lang": lang, "properties": catalog["tasks"]["properties"],
                "seed_samples": True,
            })
            new_rows = [params for sql, params in new_inserted if "INSERT INTO collection_items" in sql]
            self.assertTrue(any("tags" in json.loads(params[6]) for params in new_rows))
            narrow_props = [
                {**prop, "options": [{"value": "Only", "color": "gray"}]} if prop["id"] == "tags" else prop
                for prop in catalog["tasks"]["properties"]
            ]
            narrow_inserted = run_create({
                "template": "tasks", "lang": lang, "properties": narrow_props, "seed_samples": True,
            })
            narrow_rows = [params for sql, params in narrow_inserted if "INSERT INTO collection_items" in sql]
            for params in narrow_rows:
                self.assertNotIn("tags", json.loads(params[6]))
            old_wiki_props = [prop for prop in catalog["wiki_hub"]["properties"] if prop["id"] != "tags"]
            with self.assertRaisesRegex(ValueError, "Unknown property id: tags"):
                run_create({
                    "template": "wiki_hub", "lang": lang, "properties": old_wiki_props, "seed_samples": True,
                })

    def test_multi_select_lossless_bounds_and_option_validation(self):
        props = validate_properties([
            {
                "id": "tags", "name": "Tags", "type": "multi_select",
                "options": [
                    {"value": "In progress, review", "color": "blue"},
                    {"value": "RAG", "color": "purple"},
                ],
            },
            {"id": "labels", "name": "Labels", "type": "multi_select", "options": []},
        ])
        self.assertEqual(
            validate_item_values({"tags": ["In progress, review", "RAG"]}, props),
            {"tags": ["In progress, review", "RAG"]},
        )
        self.assertEqual(validate_item_values({"tags": []}, props), {"tags": []})
        twenty = [f"t{i}" for i in range(20)]
        self.assertEqual(validate_item_values({"labels": twenty}, props), {"labels": twenty})
        bad_values = [
            {"labels": twenty + ["t20"]}, {"labels": ["a\x00b"]}, {"labels": ["x" * 61]},
            {"labels": ["line\nbreak"]}, {"labels": ["dup", "dup"]}, {"labels": "not-a-list"},
            {"tags": ["In progress"]}, {"tags": ["In progress, review", "In progress, review"]},
        ]
        for patch_value in bad_values:
            with self.subTest(patch=patch_value), self.assertRaises(ValueError):
                validate_item_values(patch_value, props)
        for options in (
            [{"value": "a\x00b", "color": "gray"}],
            [{"value": "x" * 61, "color": "gray"}],
            [{"value": "bad\nvalue", "color": "gray"}],
        ):
            with self.subTest(options=options), self.assertRaises(ValueError):
                validate_properties([{"id": "t", "name": "T", "type": "multi_select", "options": options}])

    def test_validate_item_values_is_strict_and_lossless(self):
        props = validate_properties([
            {"id": "done", "name": "Done", "type": "checkbox"},
            {"id": "pts", "name": "Points", "type": "number"},
            {"id": "due", "name": "Due", "type": "date"},
            {"id": "status", "name": "Status", "type": "select",
             "options": [{"value": "One", "color": "gray"}, {"value": "Two", "color": "blue"}]},
            {"id": "tags", "name": "Tags", "type": "multi_select",
             "options": [{"value": "RAG", "color": "blue"}, {"value": "Wiki", "color": "purple"}]},
            {"id": "url", "name": "URL", "type": "url"},
            {"id": "note", "name": "Note", "type": "text"},
        ])
        vals = validate_item_values({
            "done": False, "pts": 0, "due": "2024-02-29", "status": "One",
            "tags": ["RAG", "Wiki"], "url": "https://example.invalid/x?a=1", "note": "안녕 Cafe\u0301",
        }, props)
        self.assertEqual(vals, {
            "done": False, "pts": 0, "due": "2024-02-29", "status": "One",
            "tags": ["RAG", "Wiki"], "url": "https://example.invalid/x?a=1", "note": "안녕 Cafe\u0301",
        })
        self.assertEqual(validate_item_values({"tags": []}, props), {"tags": []})
        self.assertEqual(validate_item_values({"done": None}, props), {})
        self.assertEqual(validate_item_values({}, props), {})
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
        for patch_value in bad_values:
            with self.subTest(patch=patch_value), self.assertRaises(ValueError):
                validate_item_values(patch_value, props)
        for non_object in ([], "x", 1, True):
            with self.subTest(non_object=non_object), self.assertRaises(ValueError):
                validate_item_values(non_object, props)
        with self.assertRaises(ValueError):
            reject_nul({"x": ["a\x00b"]})

    def test_legacy_unfamiliar_values_are_preserved_or_removed_only(self):
        props = validate_properties([
            {"id": "status", "name": "Status", "type": "select",
             "options": [{"value": "A", "color": "gray"}]},
            {"id": "tags", "name": "Tags", "type": "multi_select",
             "options": [{"value": "Wiki", "color": "purple"}]},
        ])
        existing = {"status": "Old", "tags": ["OldTag", "Wiki"]}
        self.assertEqual(
            rules.validate_item_patch({"status": "Old", "tags": ["OldTag", "Wiki"]}, props, existing_values=existing),
            {"status": "Old", "tags": ["OldTag", "Wiki"]},
        )
        self.assertEqual(
            rules.validate_item_patch({"status": None, "tags": ["Wiki"]}, props, existing_values=existing),
            {"status": None, "tags": ["Wiki"]},
        )
        self.assertEqual(validate_item_values(existing, props, existing_values=existing), existing)
        for bad in ({"status": "NewBad"}, {"tags": ["OldTag", "NewBad"]}, {"tags": ["NewBad"]}):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                rules.validate_item_patch(bad, props, existing_values=existing)
            with self.subTest(no_existing=bad), self.assertRaises(ValueError):
                validate_item_values(bad, props)
        with self.assertRaises(ValueError):
            rules.validate_item_patch(existing, props)
        with self.assertRaises(ValueError):
            validate_item_values(existing, props)

    def test_builtin_emptiness_filters_rejected_for_unsupported_fields(self):
        props = validate_properties([
            {"id": "status", "name": "Status", "type": "select",
             "options": [{"value": "A", "color": "gray"}]},
        ])
        prop_map = {p["id"]: p for p in props}
        for name in ("created", "updated", "position"):
            for op in ("is_empty", "is_not_empty"):
                with self.subTest(name=name, op=op):
                    with self.assertRaises(ValueError):
                        rules.validate_filter_clause(
                            {"field": {"kind": "builtin", "name": name}, "op": op},
                            prop_map,
                        )
                    views = [{
                        "id": "v-bad", "name": "Bad", "kind": "table",
                        "visible_properties": [],
                        "widths": {},
                        "filters": [
                            {"field": {"kind": "builtin", "name": name}, "op": op}
                        ],
                        "sorts": [],
                        "filter_match": "and",
                        "group_by": None,
                        "date_property_id": None,
                    }]
                    with self.assertRaises(ValueError):
                        rules.validate_views(views, props)
        # Title emptiness remains supported and validated.
        self.assertEqual(
            rules.validate_filter_clause(
                {"field": {"kind": "builtin", "name": "title"}, "op": "is_empty"},
                prop_map,
            ),
            {"field": {"kind": "builtin", "name": "title"}, "op": "is_empty", "value": None},
        )

    def test_default_views_are_virtual_and_materialize_stable_ids(self):
        row = {
            'id': 'x', 'workspace_id': 'w', 'name': 'C', 'icon': 'i:table', 'description': '',
            'properties': [{'id': 'status', 'name': 'Status', 'type': 'select'}],
            'views': [], 'default_view_id': None, 'fallback_view_kind': 'board',
            'rev': 1, 'content_rev': 1, 'created': None, 'updated': None,
        }
        views, default_id, default_kind = rules.effective_views(row, 'en')
        self.assertEqual([v['id'] for v in views], ['view-table', 'view-board', 'view-gallery', 'view-list'])
        self.assertEqual([v['name'] for v in views], ['Table', 'Board', 'Gallery', 'List'])
        self.assertEqual((default_id, default_kind), ('view-board', 'board'))
        stored, stored_default, stored_kind = rules.resolve_views_for_write(
            row, {'default_view_id': 'view-gallery'}, row['properties'], [], 'en')
        self.assertEqual([v['id'] for v in stored], ['view-table', 'view-board', 'view-gallery', 'view-list'])
        self.assertEqual((stored_default, stored_kind), ('view-gallery', 'gallery'))
        calendar = {
            'id': 'cal', 'name': 'Cal', 'kind': 'calendar', 'visible_properties': [],
            'widths': {}, 'filters': [], 'filter_match': 'and', 'sorts': [],
            'group_by': None, 'date_property_id': 'due',
        }
        props = [{'id': 'due', 'name': 'Due', 'type': 'date'}]
        row2 = dict(row, properties=props, views=[calendar], default_view_id='cal')
        self.assertEqual(rules.effective_views(row2)[1:], ('cal', 'calendar'))
        stored, stored_default, stored_kind = rules.resolve_views_for_write(
            row2, {'views': [calendar], 'default_view_id': 'cal'}, props, None, 'en')
        self.assertEqual((stored_default, stored_kind), ('cal', 'table'))
        with self.assertRaises(ValueError):
            rules.validate_views([dict(calendar, id='legacy-cal')], props)


if __name__ == "__main__":
    unittest.main()
