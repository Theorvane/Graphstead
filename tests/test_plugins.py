import unittest
from app.plugins_api import (
    CATALOG_BY_ID,
    MARKETPLACE_CATALOG,
    validate_custom_manifest,
    validate_plugin_id,
    validate_plugin_settings,
)


class PluginSystemTests(unittest.TestCase):
    def test_plugin_data_rejects_nul(self):
        with self.assertRaises(ValueError):
            validate_custom_manifest({"id":"custom.test", "name":"Bad\x00name"})
        with self.assertRaises(ValueError):
            validate_plugin_settings({"items":["bad\x00text"]})

    def test_marketplace_catalog_has_unique_valid_ids_and_bilingual_copy(self):
        ids = [p["id"] for p in MARKETPLACE_CATALOG]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertGreaterEqual(len(ids), 6)
        for p in MARKETPLACE_CATALOG:
            self.assertEqual(validate_plugin_id(p["id"]), p["id"])
            self.assertTrue(p["name"]["ko"] and p["name"]["en"])
            self.assertTrue(p["description"]["ko"] and p["description"]["en"])

    def test_valid_custom_manifest_accepts_commands_and_safe_theme_vars(self):
        clean = validate_custom_manifest(
            {
                "id": "my-team-snippets",
                "name": "Team Snippets",
                "description": "Quick RFC snippet & Obsidian purple accent",
                "author": "Alice",
                "version": "1.0.0",
                "icon": "⚡",
                "category": "writing",
                "commands": [
                    {
                        "id": "insert-rfc",
                        "label": "Insert RFC Header",
                        "action": "insert_snippet",
                        "content": "## RFC: {{title}}\n- Date: {{date}}\n",
                    }
                ],
                "themeVars": {"--out": "#7c3aed"},
            }
        )
        self.assertEqual(clean["id"], "my-team-snippets")
        self.assertEqual(len(clean["commands"]), 1)
        self.assertEqual(clean["themeVars"]["--out"], "#7c3aed")

    def test_custom_manifest_rejects_builtin_collision_and_unsafe_css_or_actions(self):
        first_builtin = next(iter(CATALOG_BY_ID))
        with self.assertRaises(ValueError):
            validate_custom_manifest({"id": first_builtin, "name": "Spoof"})
        with self.assertRaises(ValueError):
            validate_custom_manifest({"id": "obsidian-daily-notes", "name": "Retired Spoof"})
        with self.assertRaises(ValueError):
            validate_custom_manifest(
                {"id": "bad-css", "name": "Bad CSS", "themeVars": {"--evil": "url(javascript:alert(1))"}}
            )
        with self.assertRaises(ValueError):
            validate_custom_manifest(
                {
                    "id": "bad-action",
                    "name": "Bad Action",
                    "commands": [{"id": "x1", "label": "Run", "action": "eval_js", "content": "alert(1)"}],
                }
            )

    def test_retired_daily_notes_removed_from_marketplace_catalog(self):
        ids = {p["id"] for p in MARKETPLACE_CATALOG}
        self.assertNotIn("obsidian-daily-notes", ids)
        self.assertNotIn("obsidian-daily-notes", CATALOG_BY_ID)
        self.assertIn("obsidian-templates", ids)
        self.assertGreaterEqual(len(MARKETPLACE_CATALOG), 6)
        # No retired settings leak into another catalog item's defaults.
        for item in MARKETPLACE_CATALOG:
            self.assertNotIn("dateFormat", item.get("default_settings", {}))
            self.assertNotIn("prefix", item.get("default_settings", {}))

    def test_settings_size_bounded(self):
        self.assertEqual(validate_plugin_settings({"wpm": 250}), {"wpm": 250})
        with self.assertRaises(ValueError):
            validate_plugin_settings({"blob": "a" * 20000})


if __name__ == "__main__":
    unittest.main()
