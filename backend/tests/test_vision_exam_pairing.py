import json
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import ai_service
from ai_service import (
    _canonical_section,
    _combine_answer_sources,
    _detect_missing_question_numbers,
    _merge_two_stage_answers,
    _parse_answer_text_layer,
    review_question_with_context,
    extract_exam_sets_with_pages,
)


class VisionExamPairingTests(unittest.TestCase):
    def test_extract_exam_sets_with_boundary_pages(self):
        page_texts = [
            (1, "《复变函数》考试试题（一）\n1. 求极限 " + "x" * 60),
            (2, "2. 解答题\n《复变函数》考试试题（二）\n1. 第二套题 " + "y" * 60),
            (3, "2. 第二套第二题 " + "z" * 60),
            (4, "《复变函数》考试试题（一）参考答案\n1. 答案A " + "a" * 60),
            (5, "《复变函数》考试试题（二）参考答案\n1. 答案B " + "b" * 60),
        ]
        res = extract_exam_sets_with_pages(page_texts)
        self.assertTrue(res["has_exam_pairs"])
        self.assertEqual(res["question_start"], 1)
        self.assertEqual(res["question_end"], 3)
        self.assertEqual(res["answer_start"], 4)
        self.assertEqual(res["answer_end"], 5)
        self.assertEqual(len(res["sets"]), 2)
        self.assertEqual(res["sets"][0]["question_pages"], [1, 2])
        self.assertEqual(res["sets"][0]["answer_pages"], [4])
        self.assertEqual(res["sets"][1]["question_pages"], [2, 3])
        self.assertEqual(res["sets"][1]["answer_pages"], [5])
        self.assertTrue(all(s["matched"] for s in res["sets"]))

    def test_extract_exam_sets_respects_filters(self):
        page_texts = [
            (1, "考试试题（一）\n" + "a" * 60),
            (2, "考试试题（二）\n" + "b" * 60),
            (3, "考试试题（三）\n" + "c" * 60),
            (10, "考试试题（一）参考答案\n" + "d" * 60),
            (11, "考试试题（二）参考答案\n" + "e" * 60),
            (12, "考试试题（三）参考答案\n" + "f" * 60),
        ]
        res = extract_exam_sets_with_pages(
            page_texts,
            question_pages_filter={1, 2},
            answer_pages_filter={10, 11},
        )
        self.assertTrue(res["has_exam_pairs"])
        self.assertEqual([s["label"] for s in res["sets"]], ["一", "二"])

    def test_extract_exam_sets_no_pairs_for_scanned_pdf(self):
        res = extract_exam_sets_with_pages([(1, ""), (2, "   ")])
        self.assertFalse(res["has_exam_pairs"])
        self.assertEqual(res["sets"], [])

    def test_answer_start_page_is_not_question_page(self):
        page_texts = [
            (1, "《复变函数》考试试题（一）\n" + "x" * 60),
            (2, "《复变函数》考试试题（一）参考答案\n" + "a" * 60),
        ]
        res = extract_exam_sets_with_pages(page_texts)
        self.assertTrue(res["has_exam_pairs"])
        self.assertEqual(res["sets"][0]["question_pages"], [1])
        self.assertEqual(res["sets"][0]["answer_pages"], [2])
        self.assertEqual(res["question_end"], 1)

    def test_merge_two_stage_answers_strict_match(self):
        questions = [
            {"section": "一、选择题", "question_number": "1", "prompt": "Q1", "answer": ""},
            {"section": "一、选择题", "question_number": "2", "prompt": "Q2", "answer": ""},
            {"section": "二、填空题", "question_number": "1", "prompt": "F1", "answer": ""},
            {"section": "三、计算题", "question_number": "9", "prompt": "C9", "answer": ""},
        ]
        answers = [
            {"section": "一、选择题", "question_number": "1", "answer": "A", "analysis": "解析1"},
            {"section": "一、选择题", "question_number": "2", "answer": "C", "analysis": ""},
            {"section": "二、填空题", "question_number": "1", "answer": "5", "analysis": "解析F1"},
        ]
        _merge_two_stage_answers(questions, answers)
        self.assertEqual(questions[0]["answer"], "A")
        self.assertTrue(questions[0]["answer_matched"])
        self.assertEqual(questions[1]["answer"], "C")
        self.assertEqual(questions[2]["answer"], "5")
        # Unmatched question must stay empty with explicit warning, never guessed by order
        self.assertEqual(questions[3]["answer"], "")
        self.assertFalse(questions[3]["answer_matched"])
        self.assertTrue(len(questions[3].get("warnings") or []) > 0)

    def test_merge_never_matches_across_sections(self):
        questions = [
            {"section": "一、判断题", "question_number": "5", "prompt": "J5", "answer": ""},
            {"section": "二、填空题", "question_number": "5", "prompt": "F5", "answer": ""},
        ]
        answers = [
            {"section": "二、填空题", "question_number": "5", "answer": "1", "analysis": ""},
        ]
        _merge_two_stage_answers(questions, answers)
        self.assertEqual(questions[0]["answer"], "")
        self.assertFalse(questions[0]["answer_matched"])
        self.assertEqual(questions[1]["answer"], "1")
        self.assertTrue(questions[1]["answer_matched"])

    def test_compact_judgment_answers_are_split_from_text_layer(self):
        answer_text = """一．
判断题
1．×2．√ ３．√ ４．√ ５．√  6．√ ７．×８．×９．×10．×
二．
填空题
1. 
；   2. 1；   3. 
"""
        answers = _parse_answer_text_layer([(27, answer_text)])
        self.assertEqual(len(answers), 10)
        self.assertTrue(all(_canonical_section(a["section"]) == "judge" for a in answers))
        self.assertEqual(
            [a["answer"] for a in answers],
            ["B", "A", "A", "A", "A", "A", "B", "B", "B", "B"],
        )
        self.assertEqual([a["question_number"] for a in answers], [str(i) for i in range(1, 11)])
        self.assertTrue(all(a["answer_source"] == "text_layer" for a in answers))

    def test_text_layer_answer_overrides_vision_answer_but_keeps_analysis(self):
        combined = _combine_answer_sources(
            [
                {
                    "section": "一、判断题",
                    "question_number": "5",
                    "answer": "1",
                    "analysis": "视觉解析",
                }
            ],
            [
                {
                    "section": "一、判断题",
                    "question_number": "5",
                    "answer": "A",
                    "analysis": "",
                    "answer_source": "text_layer",
                }
            ],
        )
        self.assertEqual(combined[0]["answer"], "A")
        self.assertEqual(combined[0]["analysis"], "视觉解析")

    def test_choice_answers_from_text_layer_are_split(self):
        answer_text = """一．
选择题
1．A 2．BD ３．C
二．
填空题
1. 1
"""
        answers = _parse_answer_text_layer([(27, answer_text)])
        self.assertEqual([a["answer"] for a in answers], ["A", "BD", "C"])
        self.assertTrue(all(_canonical_section(a["section"]) == "single" for a in answers))

    def test_question_without_section_does_not_steal_sectioned_answer(self):
        questions = [{"section": "", "question_number": "5", "prompt": "Q5", "answer": ""}]
        answers = [{"section": "二、填空题", "question_number": "5", "answer": "1"}]
        _merge_two_stage_answers(questions, answers)
        self.assertEqual(questions[0]["answer"], "")
        self.assertFalse(questions[0]["answer_matched"])

    def test_review_question_with_context_returns_suggestion(self):
        raw = json.dumps(
            {
                "question": {
                    "qtype": "single",
                    "paper_label": "复变函数考试试题（五）",
                    "section": "一、判断题",
                    "question_number": "9",
                    "prompt": "若 $z_0$ 是 $f(z)$ 的一级极点，则它是 $1/f(z)$ 的可去奇点。",
                    "options": ["A. 对", "B. 错"],
                    "source_quote": "若 z0 是 f(z) 的一级极点",
                    "warnings": [],
                    "complete": True,
                }
            },
            ensure_ascii=False,
        )
        fake_response = SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(content=raw),
                    finish_reason="stop",
                )
            ]
        )
        with (
            patch.object(
                ai_service,
                "_build_client",
                return_value=(
                    object(),
                    {
                        "import_model": "fake-vision",
                        "max_image_size": "1200",
                        "image_format": "jpeg",
                        "fast_mode": "1",
                    },
                ),
            ),
            patch.object(
                ai_service,
                "_bytes_to_data_url",
                return_value="data:image/png;base64,ZmFrZQ==",
            ),
            patch.object(
                ai_service,
                "_create_chat_completion",
                return_value=fake_response,
            ),
        ):
            result = review_question_with_context(
                target_id="draft-1",
                target_paper_label="复变函数考试试题（五）",
                target_section="一、判断题",
                target_question_number="9",
                target_prompt="若 $z_0$ 是 $f(z)$ 的一级极点，则",
                target_qtype="single",
                page_images=[(6, b"fake"), (7, b"fake"), (8, b"fake")],
                target_page=7,
            )
        self.assertEqual(result["target_id"], "draft-1")
        self.assertEqual(result["prompt"], "若 $z_0$ 是 $f(z)$ 的一级极点，则它是 $1/f(z)$ 的可去奇点。")
        self.assertEqual(result["warnings"], [])
        self.assertTrue(result["complete"])
        self.assertEqual(result["options"], ["A. 对", "B. 错"])
        self.assertEqual(result["answer"], "")
        self.assertEqual(result["analysis"], "")
        self.assertIsNone(result["answer_matched"])

    def test_review_question_with_context_uses_answer_pages(self):
        raw = json.dumps(
            {
                "question": {
                    "qtype": "single",
                    "paper_label": "复变函数考试试题（五）",
                    "section": "一、判断题",
                    "question_number": "9",
                    "prompt": "若 $z_0$ 是 $f(z)$ 的一级极点，则它是 $1/f(z)$ 的可去奇点。",
                    "options": ["A. 对", "B. 错"],
                    "answer": "B",
                    "analysis": "一级极点对应倒函数的可去奇点需要特判。",
                    "answer_matched": True,
                    "source_quote": "若 z0 是 f(z) 的一级极点",
                    "warnings": [],
                    "complete": True,
                }
            },
            ensure_ascii=False,
        )
        fake_response = SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(content=raw),
                    finish_reason="stop",
                )
            ]
        )
        with (
            patch.object(
                ai_service,
                "_build_client",
                return_value=(
                    object(),
                    {
                        "import_model": "fake-vision",
                        "max_image_size": "1200",
                        "image_format": "jpeg",
                        "fast_mode": "1",
                    },
                ),
            ),
            patch.object(
                ai_service,
                "_bytes_to_data_url",
                return_value="data:image/png;base64,ZmFrZQ==",
            ),
            patch.object(
                ai_service,
                "_create_chat_completion",
                return_value=fake_response,
            ),
        ):
            result = review_question_with_context(
                target_id="draft-1",
                target_paper_label="复变函数考试试题（五）",
                target_section="一、判断题",
                target_question_number="9",
                target_prompt="若 $z_0$ 是 $f(z)$ 的一级极点，则",
                target_qtype="single",
                target_answer="",
                page_images=[(7, b"fake")],
                answer_page_images=[(35, b"fake"), (36, b"fake")],
                target_page=7,
            )
        self.assertEqual(result["answer"], "B")
        self.assertEqual(result["analysis"], "一级极点对应倒函数的可去奇点需要特判。")
        self.assertTrue(result["answer_matched"])

    def test_section_canonicalization_and_cross_punctuation_merge(self):
        self.assertEqual(_canonical_section("一、判断题（20 分）："), "judge")
        self.assertEqual(_canonical_section("一. 判断题"), "judge")
        self.assertEqual(_canonical_section("二.填空题（20 分）"), "fill")
        self.assertEqual(_canonical_section("三、计算题（40 分）:"), "calc")
        self.assertEqual(_canonical_section("四. 证明题.(20 分)"), "proof")

        questions = [
            {"section": "二.填空题（20 分）", "question_number": "1", "prompt": "F1", "answer": ""},
        ]
        answers = [
            {"section": "二、填空题", "question_number": "1.", "answer": "2πi", "analysis": ""},
        ]
        _merge_two_stage_answers(questions, answers)
        self.assertEqual(questions[0]["answer"], "2πi")
        self.assertTrue(questions[0]["answer_matched"])

    def test_detect_missing_question_numbers(self):
        items = [
            {"section": "一、判断题", "question_number": str(i)} for i in range(1, 11)
        ] + [
            {"section": "二、填空题", "question_number": "8"},
            {"section": "二、填空题", "question_number": "9"},
            {"section": "二、填空题", "question_number": "10"},
        ]
        missing = _detect_missing_question_numbers(items)
        self.assertEqual(list(missing.keys()), ["二、填空题"])
        self.assertEqual(missing["二、填空题"], [1, 2, 3, 4, 5, 6, 7])


if __name__ == "__main__":
    unittest.main()
