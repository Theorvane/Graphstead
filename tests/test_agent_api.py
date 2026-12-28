import unittest
from app.agent_api import (
    detect_action,
    extract_tasks_from_markdown,
    summarize_markdown_local,
    validate_agent_settings,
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

    def test_validate_agent_settings_bounds_and_schemes(self):
        self.assertEqual(
            validate_agent_settings(
                {"enabled": True, "base_url": "http://localhost:11434/v1/", "model": "qwen2.5", "api_key": ""}
            ),
            (True, "http://localhost:11434/v1", "qwen2.5", ""),
        )
        with self.assertRaises(ValueError):
            validate_agent_settings({"enabled": True, "base_url": "", "model": "gpt"})
        with self.assertRaises(ValueError):
            validate_agent_settings({"enabled": True, "base_url": "file:///etc/passwd", "model": "x"})


if __name__ == "__main__":
    unittest.main()
