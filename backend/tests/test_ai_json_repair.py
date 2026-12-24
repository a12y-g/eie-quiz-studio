import unittest

from ai_service import _extract_json_block


class AIJsonRepairTests(unittest.TestCase):
    def test_unescaped_latex_underset_and_dots(self):
        raw = (
            '```json\n'
            '{"questions": [{"prompt": "$\\dots$ $\\underset{z=a}{\\text{Res }}$"}]}\n'
            '```'
        )
        parsed = _extract_json_block(raw)
        self.assertEqual(
            parsed["questions"][0]["prompt"],
            r"$\dots$ $\underset{z=a}{\text{Res }}$",
        )

    def test_valid_unicode_escape_is_not_double_escaped(self):
        parsed = _extract_json_block('{"value": "\\u4e2d"}')
        self.assertEqual(parsed["value"], "中")

    def test_code_fence_with_json_language(self):
        parsed = _extract_json_block('```json\n{"questions": []}\n```')
        self.assertEqual(parsed["questions"], [])


if __name__ == "__main__":
    unittest.main()
