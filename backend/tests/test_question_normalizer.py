import unittest

from question_normalizer import (
    choice_letters,
    normalize_judgment_question,
    normalize_multi_select_question,
)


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


class MultiSelectNormalizerTests(unittest.TestCase):
    def test_single_with_multiple_answer_letters_becomes_multi(self):
        item = {
            "qtype": "single",
            "options": ["A. 甲", "B. 乙", "C. 丙", "D. 丁"],
            "answer": "ABCD",
        }
        self.assertTrue(normalize_multi_select_question(item))
        self.assertEqual(item["qtype"], "multi")
        self.assertEqual(item["answer"], "ABCD")

    def test_multi_answer_is_canonicalized(self):
        item = {"qtype": "multi", "options": ["A. 甲", "B. 乙", "C. 丙"], "answer": "C、A"}
        self.assertTrue(normalize_multi_select_question(item))
        self.assertEqual(item["answer"], "AC")
        self.assertFalse(normalize_multi_select_question(item))

    def test_single_choice_untouched(self):
        item = {"qtype": "single", "options": ["A. 1", "B. 2"], "answer": "A"}
        self.assertFalse(normalize_multi_select_question(item))
        self.assertEqual(item["qtype"], "single")

    def test_true_false_pair_is_not_promoted(self):
        item = {
            "qtype": "single",
            "options": ["A. 对", "B. 错"],
            "answer": "AB",
        }
        self.assertFalse(normalize_multi_select_question(item))
        self.assertEqual(item["qtype"], "single")

    def test_choice_letters_accepts_common_separators(self):
        self.assertEqual(choice_letters("B, D、A"), "ABD")
        self.assertEqual(choice_letters("A.B.C"), "ABC")
        self.assertEqual(choice_letters("A. 对"), "")


if __name__ == "__main__":
    unittest.main()
