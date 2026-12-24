"""
Small post-processing helpers for AI-extracted questions.

The app only stores four qtypes (single / fill / short / drawing), so a
true/false question must be represented as a single-choice question with
options ["A. 对", "B. 错"].  AI models sometimes keep the √/× answer but leave
options empty (or put √/× in the answer field while options already exist).
This module normalises those cases without inventing any question content.
"""
from __future__ import annotations

import re
from typing import Any, Optional

_TRUE_TOKENS = {
    "√", "✓", "✔", "对", "正确", "是", "true", "yes",
    "sqrt", "check", "checked", "checkmark",
}
_FALSE_TOKENS = {
    "×", "✗", "✘", "错", "错误", "否", "false", "no",
    "times", "cross",
}

_LABEL_PAREN_RE = re.compile(r"^\s*[（(]\s*([A-Fa-f])\s*[)）]\s*[.、．:：]?\s*")
_LABEL_PUNCT_RE = re.compile(r"^\s*([A-Fa-f])\s*[.、．)）:：]\s*")


def truth_value(value: Any) -> Optional[bool]:
    """Return True/False for a true/false answer token, else None."""
    text = str(value or "").strip()
    if not text:
        return None
    # Handle LaTeX-ish forms such as $\times$, \sqrt{}, （√） etc.
    text = re.sub(r"[\s$\\{}\[\]()（）]", "", text).lower()
    if text in _TRUE_TOKENS:
        return True
    if text in _FALSE_TOKENS:
        return False
    return None


def strip_choice_label(option: Any) -> str:
    text = str(option or "").strip()
    text = _LABEL_PAREN_RE.sub("", text)
    text = _LABEL_PUNCT_RE.sub("", text)
    return text.strip()


def option_letter(option: Any, index: int) -> str:
    """Existing option label (A/B/...) or an index-based fallback."""
    text = str(option or "").strip()
    m = re.match(r"^\s*[（(]\s*([A-Fa-f])\s*[)）]", text)
    if m:
        return m.group(1).upper()
    m = _LABEL_PUNCT_RE.match(text)
    if m:
        return m.group(1).upper()
    return chr(65 + index) if 0 <= index < 26 else str(index + 1)


def normalize_judgment_question(question: dict[str, Any]) -> bool:
    """
    Convert a true/false question into a usable single-choice question in place.

    Rules:
    * options are already "对/错" (or 正确/错误, True/False, √/×):
      keep the options, turn a truth-token answer into the matching letter.
    * options are empty and answer is a truth token:
      add ["A. 对", "B. 错"] and turn the answer into A/B.
    * Ordinary single-choice questions are never guessed at.

    Returns True when the question was changed.
    """
    if not isinstance(question, dict):
        return False

    qtype = str(question.get("qtype") or "").strip().lower()
    raw_options = question.get("options")
    options = [str(o).strip() for o in raw_options] if isinstance(raw_options, list) else []
    options = [o for o in options if o]
    answer_raw = str(question.get("answer") or "").strip()
    answer_truth = truth_value(answer_raw)

    changed = False

    # Case 1: options already look like a true/false pair.
    if len(options) >= 2:
        option_truths = [truth_value(strip_choice_label(o)) for o in options]
        if (
            all(v is not None for v in option_truths)
            and len(set(option_truths)) > 1
        ):
            if qtype in ("fill", "short"):
                question["qtype"] = "single"
                changed = True
            if answer_truth is not None:
                for idx, value in enumerate(option_truths):
                    if value is answer_truth:
                        letter = option_letter(options[idx], idx)
                        if answer_raw != letter:
                            question["answer"] = letter
                            changed = True
                        break
            return changed

    # Case 2: options missing but the answer is clearly a true/false token.
    if not options and answer_truth is not None and qtype in ("single", "fill", "short"):
        question["qtype"] = "single"
        question["options"] = ["A. 对", "B. 错"]
        question["answer"] = "A" if answer_truth else "B"
        return True

    return changed
