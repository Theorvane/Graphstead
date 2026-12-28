import unittest
from app.agent_api import (
    detect_action,
    extract_tasks_from_markdown,
    summarize_markdown_local,
    validate_provider_settings,
)


class AgentApiTests(unittest.TestCase):
    def test_detect_action_from_korean_and_english_prompts(self):
        self.assertEqual(detect_action("이 문서 요약해줘", None), "summarize")
        self.assertEqual(detect_action("관련 위키링크 추천해줘", None), "suggest_links")
        self.assertEqual(detect_action("Extract open todo items", None), "extract_tasks")
        self.assertEqual(detect_action("프로젝트 초안 작성해줘", None), "draft")
        self.assertEqual(detect_action("What is Graphstead?", None), "ask")
        self.assertEqual(detect_action("anything", "summarize"), "summarize")

    def test_extract_tasks_and_local_summary(self):
        md = "# Plan\nWe should ship the agentic wiki.\n- [ ] Build RAG composer\n- [x] Fix icons\n"
        tasks = extract_tasks_from_markdown(md)
        self.assertEqual(len(tasks), 2)
        self.assertFalse(tasks[0]["done"])
        self.assertTrue(tasks[1]["done"])
        answer, insertable = summarize_markdown_local("Plan", md, "en")
        self.assertIn("Plan", answer)
        self.assertIn("Build RAG composer", answer)
        self.assertIn("Summary", insertable)

    def test_validate_provider_settings_bounds_and_schemes(self):
        local = validate_provider_settings(
            {
                "kind": "ollama",
                "base_url": "http://localhost:11434/v1/",
                "api_key": "",
                "expected_config_id": None,
            }
        )
        self.assertEqual(local["kind"], "ollama")
        self.assertEqual(local["name"], "Ollama")
        self.assertEqual(local["base_url"], "http://localhost:11434/v1")
        self.assertEqual(local["api_key"], "")
        self.assertIsNone(local["provider_id"])
        fixed = validate_provider_settings(
            {"kind": "openai", "api_key": "fixture-key", "expected_config_id": None}
        )
        self.assertEqual(fixed["name"], "OpenAI")
        self.assertEqual(fixed["base_url"], "https://api.openai.com/v1")
        self.assertEqual(fixed["api_key"], "fixture-key")
        with self.assertRaises(ValueError):
            validate_provider_settings(
                {
                    "kind": "openai",
                    "api_key": "fixture-key",
                    "base_url": "https://api.openai.com/v1",
                    "expected_config_id": None,
                }
            )
        with self.assertRaises(ValueError):
            validate_provider_settings({"enabled": True, "base_url": "", "model": "gpt"})
        with self.assertRaises(ValueError):
            validate_provider_settings(
                {
                    "kind": "custom",
                    "name": "Team",
                    "base_url": "file:///etc/passwd",
                    "expected_config_id": None,
                }
            )
        with self.assertRaises(ValueError):
            validate_provider_settings(
                {
                    "kind": "custom",
                    "name": "OpenAI",
                    "base_url": "https://example.invalid/v1",
                    "expected_config_id": None,
                }
            )


if __name__ == "__main__":
    unittest.main()
