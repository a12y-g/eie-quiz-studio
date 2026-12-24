import unittest

from question_normalizer import normalize_judgment_question


class JudgmentNormalizerTests(unittest.TestCase):
    def check(self, item, qtype, options, answer):
        normalize_judgment_question(item)
        self.assertEqual(item["qtype"], qtype)
        self.assertEqual(item["options"], options)
        self.assertEqual(item["answer"], answer)

    def test_missing_options_and_truth_symbol(self):
        self.check(
            {"qtype": "single", "options": [], "answer": "√"},
            "single",
            ["A. 对", "B. 错"],
            "A",
        )
        self.check(
            {"qtype": "single", "options": [], "answer": "$\\times$"},
            "single",
            ["A. 对", "B. 错"],
            "B",
        )

    def test_existing_true_false_options_answer_text(self):
        self.check(
            {"qtype": "single", "options": ["A. 正确", "B. 错误"], "answer": "错误"},
            "single",
            ["A. 正确", "B. 错误"],
            "B",
        )
        self.check(
            {"qtype": "single", "options": ["A. 错", "B. 对"], "answer": "√"},
            "single",
            ["A. 错", "B. 对"],
            "B",
        )

    def test_ordinary_single_choice_untouched(self):
        item = {"qtype": "single", "options": ["A. 1", "B. 2"], "answer": "A"}
        self.assertFalse(normalize_judgment_question(item))
        self.assertEqual(item["options"], ["A. 1", "B. 2"])

    def test_variable_answers_are_not_treated_as_true_false(self):
        for answer in ("x", "t", "f"):
            item = {"qtype": "fill", "options": [], "answer": answer}
            self.assertFalse(normalize_judgment_question(item))
            self.assertEqual(item["qtype"], "fill")
            self.assertEqual(item["options"], [])
            self.assertEqual(item["answer"], answer)

    def test_idempotent(self):
        item = {"qtype": "single", "options": [], "answer": "√"}
        self.assertTrue(normalize_judgment_question(item))
        self.assertFalse(normalize_judgment_question(item))


if __name__ == "__main__":
    unittest.main()
