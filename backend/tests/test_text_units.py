import unittest

import ai_service


class TextUnitTests(unittest.TestCase):
    def test_exam_sets_are_paired_units(self):
        text = (
            "试题（一）\n"
            + "题目一 " * 20
            + "\n试题（二）\n"
            + "题目二 " * 20
            + "\n试题（一）参考答案\n"
            + "答案一 " * 20
            + "\n试题（二）参考答案\n"
            + "答案二 " * 20
        )
        units = ai_service.prepare_pdf_text_parse_units(text)
        self.assertEqual([u["kind"] for u in units], ["exam_pair", "exam_pair"])
        self.assertEqual([u["label"] for u in units], ["一", "二"])
        self.assertIn("答案一", units[0]["answer_text"])

    def test_plain_text_is_split_into_pausable_chunks(self):
        text = "\n".join(f"{i}. question " + "x" * 220 for i in range(1, 80))
        units = ai_service.prepare_pdf_text_parse_units(text)
        self.assertGreater(len(units), 1)
        self.assertTrue(all(u["kind"] == "text_chunk" for u in units))


if __name__ == "__main__":
    unittest.main()
