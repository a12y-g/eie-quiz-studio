import unittest

import ai_service


class TextFallbackTests(unittest.TestCase):
    def test_overlong_text_chunk_is_split_and_retried(self):
        calls = []

        def fake_request(client, model, settings, system_prompt, user_prompt, **kwargs):
            count = user_prompt.count("Question ")
            calls.append(count)
            if count > 20:
                raise ai_service.ModelOutputTooLong("simulated output limit")
            return [
                {
                    "qtype": "short",
                    "prompt": f"leaf-{count}",
                    "options": [],
                    "answer": "",
                    "analysis": "",
                    "tags": [],
                }
            ]

        old_build = ai_service._build_client
        old_request = ai_service._request_questions_json
        ai_service._build_client = lambda: (object(), {"text_model": "fake"})
        ai_service._request_questions_json = fake_request
        try:
            text = "\n".join(
                f"{i}. Question {i} " + "x" * 100 for i in range(1, 61)
            )
            items, chunks = ai_service._parse_text_chunks(text, "测试")
        finally:
            ai_service._build_client = old_build
            ai_service._request_questions_json = old_request

        self.assertEqual(chunks, 1)
        self.assertGreater(len(calls), 1)
        self.assertTrue(items)
        self.assertTrue(any(count <= 20 for count in calls))


if __name__ == "__main__":
    unittest.main()
