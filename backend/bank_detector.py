"""
Zero-token question-bank detection for local folders.

Scans a folder of PDF / Word / JSON files and classifies each file as a
question bank, notes, answer key, or unknown, using only:
  - the file name (strongest signal, e.g. 题库 / 复习题 / 答案 / 重点笔记), and
  - local text-layer statistics (no OCR, no network, no LLM calls).

The classification is intentionally conservative: only files classified as
``question_bank`` are pre-selected in the UI.  Notes and answer books are
never sent to the vision model unless the user explicitly ticks them.
"""
from __future__ import annotations

import json
import re
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

import fitz  # PyMuPDF
from docx import Document as DocxDocument

SUPPORTED_EXTS = {".pdf", ".docx", ".doc", ".json"}
MAX_FILES = 400
SAMPLE_PAGES = 24
MAX_SAMPLE_CHARS = 30000

try:  # Keep malformed PDFs from spamming the server log during folder scans.
    fitz.TOOLS.mupdf_display_errors(False)
except Exception:
    pass


# ---------------------------------------------------------------------------
# Labels and keyword tables
# ---------------------------------------------------------------------------

CATEGORY_LABELS = {
    "question_bank": "题库",
    "notes": "笔记 / 知识点",
    "answers": "答案 / 解析",
    "unknown": "待确认",
}

# Strong question-bank signals in the file name.
NAME_QBANK_STRONG = [
    "题库", "试题库", "试卷", "复习题", "模拟题", "习题集",
    "练习题", "真题集", "试题集", "考试题", "自测题", "刷题",
]
# Weak signals: an "习题" file may actually be an answer book, so answers win.
NAME_QBANK_WEAK = [
    "习题", "试题", "真题", "例题", "练习", "选择题", "填空题",
    "判断题", "计算题", "简答题", "解答题", "问答",
]
NAME_NOTES = [
    "重点", "知识点", "公式归纳", "归纳", "总结", "提纲", "讲义",
    "课件", "笔记", "复习资料", "速记", "思维导图", "考点", "复习要点",
    "知识梳理", "公式大全", "公式总结", "复习笔记",
]
NAME_ANSWERS = [
    "答案", "解析", "详解", "题解", "参考解", "课后答案", "习题解答",
    "答案集", "解答集",
]

# Content markers.  We deliberately avoid the bare word "解析" because in
# 复变函数 it usually means "analytic function", not an answer explanation.
QBANK_HEADERS = [
    "题库", "试卷", "试题", "选择题", "填空题", "判断题", "简答题",
    "计算题", "解答题", "证明题", "分析计算题", "下列", "求下列",
]
ANSWER_MARKERS = [
    "参考答案", "答案：", "答案】", "【答案】", "解：", "【解】",
    "证明：", "详解", "题解", "参考解",
]
NOTES_MARKERS = [
    "复习重点", "重点公式", "公式归纳", "知识点", "复习笔记",
    "本章重点", "定义", "定理", "性质", "总结", "提纲", "讲义",
]

SUBJECT_KEYWORDS: list[tuple[str, str]] = [
    ("复变", "复变函数"),
    ("积分变换", "复变函数"),
    ("模电", "模电"),
    ("模拟电子", "模电"),
    ("数电", "数电"),
    ("数字电子", "数电"),
    ("数字逻辑", "数电"),
    ("数据结构", "数据结构"),
    ("算法", "数据结构"),
    ("信号与系统", "信号与系统"),
    ("通信原理", "通信原理"),
    ("电路分析", "电路"),
    ("电路", "电路"),
]


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def _count_hits(text: str, words: list[str]) -> int:
    return sum(text.count(w) for w in words)


def infer_subject(text: str) -> Optional[str]:
    """Infer a subject from a relative folder path or file name."""
    lowered = (text or "").lower()
    for needle, subject in SUBJECT_KEYWORDS:
        if needle.lower() in lowered:
            return subject
    return None


def _name_scores(stem: str) -> tuple[dict[str, int], list[str]]:
    scores = {"question_bank": 0, "notes": 0, "answers": 0}
    hits: list[str] = []
    for w in NAME_QBANK_STRONG:
        if w in stem:
            scores["question_bank"] += 7
            hits.append(w)
    for w in NAME_QBANK_WEAK:
        if w in stem:
            scores["question_bank"] += 2
            hits.append(w)
    for w in NAME_NOTES:
        if w in stem:
            scores["notes"] += 6
            hits.append(w)
    for w in NAME_ANSWERS:
        if w in stem:
            scores["answers"] += 6
            hits.append(w)
    return scores, hits


def _pick_category(scores: dict[str, int]) -> tuple[str, int]:
    """Pick the highest score; ties prefer notes, then answers, then qbank."""
    # A strong question-bank name (e.g. "题库…答案") must beat the answer word.
    if scores["question_bank"] >= 7:
        return "question_bank", scores["question_bank"]
    best = max(scores.values())
    if best <= 0:
        return "unknown", 0
    # The only realistic tie is "笔记和课后习题…详解": treat it as notes.
    for cat in ("notes", "answers", "question_bank"):
        if scores[cat] == best:
            return cat, best
    return "unknown", 0


def _analyze_text(text: str) -> dict[str, Any]:
    numbered = len(
        re.findall(r"(?m)^\s*(?:\d{1,3}|[一二三四五六七八九十]+)\s*[.、．)）]", text)
    )
    qparen = text.count("（ ）") + text.count("( )") + text.count("（）") + text.count("(  )")
    qmark = text.count("?") + text.count("？")
    headers = _count_hits(text, QBANK_HEADERS)
    answers = _count_hits(text, ANSWER_MARKERS)
    notes = _count_hits(text, NOTES_MARKERS)

    q_score = headers * 2.0 + qparen * 0.7 + qmark * 0.4 + min(numbered, 80) * 0.1
    a_score = answers * 1.4
    n_score = notes * 0.8
    if q_score >= max(a_score, n_score) and q_score >= 4:
        content_cat = "question_bank"
    elif a_score >= n_score and a_score >= 3:
        content_cat = "answers"
    elif n_score >= 3:
        content_cat = "notes"
    else:
        content_cat = "unknown"
    return {
        "category": content_cat,
        "q_score": round(q_score, 1),
        "a_score": round(a_score, 1),
        "n_score": round(n_score, 1),
        "headers": headers,
        "answers": answers,
        "notes": notes,
        "numbered": numbered,
        "qparen": qparen,
        "qmark": qmark,
    }


# ---------------------------------------------------------------------------
# Text sampling (no OCR / no network)
# ---------------------------------------------------------------------------

def _sample_indices(page_count: int, limit: int = SAMPLE_PAGES) -> list[int]:
    if page_count <= 0:
        return []
    if page_count <= limit:
        return list(range(page_count))
    # Always include the first few pages (title / TOC / first questions) and
    # spread the rest over the document instead of only reading the preface.
    first = list(range(min(4, page_count)))
    rest = limit - len(first)
    if rest <= 0:
        return first[:limit]
    candidates = list(range(4, page_count))
    step = max(1, len(candidates) / float(rest))
    picked = [candidates[min(len(candidates) - 1, int(i * step))] for i in range(rest)]
    return sorted(set(first + picked))


def _read_pdf(path: Path) -> dict[str, Any]:
    info: dict[str, Any] = {
        "page_count": 0,
        "sampled_pages": 0,
        "text_pages": 0,
        "image_pages": 0,
        "text": "",
        "is_scanned": False,
    }
    with fitz.open(str(path)) as doc:
        info["page_count"] = len(doc)
        indices = _sample_indices(len(doc))
        chunks: list[str] = []
        text_pages = 0
        image_pages = 0
        for idx in indices:
            try:
                page = doc.load_page(idx)
                t = page.get_text("text") or ""
                if page.get_images(full=False):
                    image_pages += 1
            except Exception:
                t = ""
            if len(t.strip()) >= 30:
                text_pages += 1
            if t:
                chunks.append(t)
        info["sampled_pages"] = len(indices)
        info["text_pages"] = text_pages
        info["image_pages"] = image_pages
        info["text"] = "\n".join(chunks)[:MAX_SAMPLE_CHARS]
        info["is_scanned"] = len(indices) > 0 and text_pages == 0
    return info


def _read_docx(path: Path) -> dict[str, Any]:
    try:
        doc = DocxDocument(str(path))
        parts: list[str] = []
        for p in doc.paragraphs:
            if p.text.strip():
                parts.append(p.text.strip())
        for table in doc.tables:
            for row in table.rows:
                cells = [c.text.strip().replace("\n", " ") for c in row.cells]
                if any(cells):
                    parts.append(" | ".join(cells))
        text = "\n".join(parts)
        return {
            "page_count": 1,
            "sampled_pages": 1,
            "text_pages": 1 if len(text.strip()) >= 30 else 0,
            "text": text[:MAX_SAMPLE_CHARS],
            "is_scanned": False,
        }
    except Exception:
        return {"page_count": 1, "sampled_pages": 0, "text_pages": 0, "text": "", "is_scanned": False}


def _read_json_questions(path: Path) -> Optional[list[Any]]:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        items = data.get("questions", data) if isinstance(data, dict) else data
        return items if isinstance(items, list) else None
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Per-file classification
# ---------------------------------------------------------------------------

def classify_file(path: Path, scan_root: Optional[Path] = None) -> dict[str, Any]:
    path = path.resolve()
    ext = path.suffix.lower()
    rel = path.relative_to(scan_root) if scan_root else Path(path.name)
    rel_dir = str(rel.parent) if str(rel.parent) != "." else ""
    name = path.name
    stem = path.stem

    name_scores, name_hits = _name_scores(stem.lower())
    name_cat, name_score = _pick_category(name_scores)

    page_count = 0
    text_info: dict[str, Any] = {
        "sampled_pages": 0, "text_pages": 0, "text": "", "is_scanned": False,
    }
    json_items: Optional[list[Any]] = None
    error: Optional[str] = None

    try:
        if ext == ".pdf":
            text_info = _read_pdf(path)
            page_count = text_info["page_count"]
        elif ext == ".docx":
            text_info = _read_docx(path)
            page_count = 1
        elif ext == ".doc":
            page_count = 1
        elif ext == ".json":
            json_items = _read_json_questions(path)
            page_count = 1
    except Exception as e:
        error = str(e)

    is_scanned = bool(text_info["is_scanned"])
    text = text_info["text"]
    content = _analyze_text(text) if text else None

    # Category decision -----------------------------------------------------
    category = name_cat
    confidence = "medium"
    reason_parts: list[str] = []

    if ext == ".json":
        if json_items is not None:
            category = "question_bank"
            confidence = "high"
            reason_parts.append("JSON 题库文件")
        else:
            category = "unknown"
            confidence = "low"
            reason_parts.append("文件名/内容不像题目数组")
    else:
        if name_cat != "unknown":
            if is_scanned:
                confidence = "medium"
                reason_parts.append(
                    "扫描版 PDF（无文本层），按文件名"
                    + ("「" + "、".join(dict.fromkeys(name_hits)) + "」" if name_hits else "")
                    + "判断，建议先解析 1 页确认"
                )
            else:
                reason_parts.append(
                    "文件名命中「" + "、".join(dict.fromkeys(name_hits)) + "」"
                )
                content_agrees = bool(
                    content
                    and (
                        content["category"] == name_cat
                        or (name_cat == "question_bank" and content["headers"] >= 2)
                        or (name_cat == "notes" and content["notes"] >= 1)
                        or (name_cat == "answers" and content["answers"] >= 1)
                    )
                )
                if content_agrees:
                    confidence = "high" if name_score >= 6 else "medium"
                    reason_parts.append(
                        "正文特征吻合"
                        + (f"（题目标记 {content['headers']} 处）" if name_cat == "question_bank" else "")
                    )
                else:
                    confidence = "medium"
                    reason_parts.append("正文特征较弱，建议抽查")
        else:
            # No useful name signals: fall back to local text features only.
            if content and content["category"] != "unknown":
                category = content["category"]
                confidence = "medium"
                reason_parts.append("文件名无明确特征，按正文特征判断")
            else:
                category = "unknown"
                confidence = "low"
                reason_parts.append(
                    "无法从文件名或文本层判断（可能是扫描件或资料）"
                )

        if content:
            reason_parts.append(
                f"正文抽样 {text_info['text_pages']}/{text_info['sampled_pages']} 页有文本"
            )

    if error:
        confidence = "low"
        reason_parts.append(f"读取失败：{error[:80]}")

    subject = infer_subject(rel_dir) or infer_subject(name)
    text_fast_available = False
    recommended_mode = "vision"
    if ext == ".pdf":
        sampled = int(text_info.get("sampled_pages") or 0)
        text_pages = int(text_info.get("text_pages") or 0)
        text_fast_available = sampled > 0 and text_pages > 0 and (text_pages / sampled) >= 0.5
        recommended_mode = (
            "text"
            if text_fast_available and int(text_info.get("image_pages") or 0) == 0
            else "vision"
        )
    elif ext in (".docx", ".json"):
        recommended_mode = "text"

    return {
        "path": str(path),
        "name": name,
        "rel_path": str(rel).replace("\\", "/"),
        "dir": rel_dir.replace("\\", "/"),
        "ext": ext,
        "size": path.stat().st_size if path.exists() else 0,
        "page_count": page_count,
        "text_pages": text_info["text_pages"],
        "image_pages": text_info.get("image_pages", 0),
        "sampled_pages": text_info["sampled_pages"],
        "is_scanned": is_scanned,
        "text_fast_available": text_fast_available,
        "recommended_mode": recommended_mode,
        "category": category,
        "category_label": CATEGORY_LABELS.get(category, "待确认"),
        "confidence": confidence,
        "reason": "；".join(p for p in reason_parts if p),
        "selected": category == "question_bank",
        "suggested_subject": subject,
    }


# ---------------------------------------------------------------------------
# Folder scan
# ---------------------------------------------------------------------------

def scan_folder(
    folder: str | Path,
    recursive: bool = True,
    max_files: int = MAX_FILES,
) -> dict[str, Any]:
    root = Path(folder).expanduser().resolve()
    if not root.is_dir():
        raise ValueError(f"文件夹不存在或无法访问：{root}")

    candidates: list[Path] = []
    if recursive:
        iterator = root.rglob("*")
    else:
        iterator = root.glob("*")
    for p in iterator:
        try:
            if not p.is_file():
                continue
            if p.name.startswith(".") or p.name.startswith("~$"):
                continue
            if p.suffix.lower() not in SUPPORTED_EXTS:
                continue
        except OSError:
            continue
        candidates.append(p)

    skipped_count = 0
    if len(candidates) > max_files:
        skipped_count = len(candidates) - max_files
        candidates = candidates[:max_files]
    candidates.sort(key=lambda p: str(p).lower())

    entries = [classify_file(p, scan_root=root) for p in candidates]
    order = {"question_bank": 0, "unknown": 1, "answers": 2, "notes": 3}
    entries.sort(
        key=lambda e: (
            e["dir"].lower(),
            order.get(e["category"], 9),
            e["name"].lower(),
        )
    )
    summary = {
        "total": len(entries),
        "question_bank": sum(1 for e in entries if e["category"] == "question_bank"),
        "notes": sum(1 for e in entries if e["category"] == "notes"),
        "answers": sum(1 for e in entries if e["category"] == "answers"),
        "unknown": sum(1 for e in entries if e["category"] == "unknown"),
        "selected": sum(1 for e in entries if e["selected"]),
        "scanned_pdf": sum(1 for e in entries if e["is_scanned"]),
    }
    return {
        "root": str(root),
        "recursive": recursive,
        "scanned_at": datetime.now().isoformat(timespec="seconds"),
        "entries": entries,
        "summary": summary,
        "skipped_files": skipped_count,
        "max_files": max_files,
    }
