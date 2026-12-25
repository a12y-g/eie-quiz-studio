import base64
import hashlib
import io
import json
import math
import re
import threading
import time
import uuid
import zipfile
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, File, Form, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel

from bank_detector import SUPPORTED_EXTS as SCANNABLE_EXTS
from bank_detector import scan_folder as scan_question_folder
from ai_service import (
    ModelOutputTooLong,
    appeal_regrade_submission,
    extract_exam_sets_with_pages,
    generate_answer_for_question,
    grade_subjective_submission,
    list_available_models,
    parse_docx_text_to_questions,
    parse_exam_images_with_vision,
    parse_pdf_text_to_questions,
    parse_pdf_text_parse_unit,
    parse_page_image_to_questions,
    parse_page_with_context_to_questions,
    prepare_pdf_text_parse_units,
    review_question_with_context,
    test_connection,
    UNMATCHED_ANSWER_WARNING,
)
from db import (
    DRAWINGS_DIR,
    MEDIA_DIR,
    QUESTION_TYPES,
    UPLOADS_DIR,
    get_conn,
    get_settings,
    init_db,
    mask_api_key,
    now_iso,
    row_to_attempt,
    row_to_question,
    update_settings,
)
from doc_parser import (
    cleanup_stale_uploads,
    crop_normalized_bbox,
    extract_pdf_pages_text,
    extract_docx_blocks,
    get_pdf_text_layer_info,
    get_pdf_page_count,
    render_pdf_page,
    save_upload_file,
    try_convert_word_to_pdf_windows,
)
from question_normalizer import (
    choice_letters,
    normalize_judgment_question,
    normalize_multi_select_question,
)
from seed_data import seed_initial_data

FRONTEND_DIST = Path(__file__).resolve().parent.parent / "frontend" / "dist"
APP_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_LIBRARY_DIR = APP_ROOT.parent / "题库"
MAX_UPLOAD_BYTES = 50 * 1024 * 1024  # 50 MB upload guard

# Folders that the user has scanned in this process.  Local-file registration
# (used by the smart folder import) is only allowed inside one of these, so
# the local helper API cannot be pointed at arbitrary files on the machine.
_SCANNED_ROOTS: set[Path] = set()

REVIEW_TAG = "待核查"
KEY_TAG = "重点"
_WARNING_PLACEHOLDERS = {
    "严格模式下发现的疑点；没有则填 []",
    "严格模式下发现的疑点",
    "没有疑点",
    "没有则填 []",
    "无",
    "无。",
    "[]",
}
_SOURCE_QUOTE_PLACEHOLDERS = {
    "原文中对应题目的关键片段（逐字摘录）",
    "原文中对应题目的关键片段",
}


def _strict_import_meta(
    item: dict[str, Any], strict_mode: bool
) -> tuple[str, list[str], list[str]]:
    """Collect strict-mode provenance and auto-flag questions with warnings."""
    raw_warnings = item.get("warnings")
    if isinstance(raw_warnings, str):
        warnings = [raw_warnings.strip()] if raw_warnings.strip() else []
    elif isinstance(raw_warnings, list):
        warnings = [str(w).strip() for w in raw_warnings if str(w).strip()]
    else:
        warnings = []
    warnings = [w for w in warnings if w not in _WARNING_PLACEHOLDERS]
    source_quote = str(item.get("source_quote") or "").strip()
    if source_quote in _SOURCE_QUOTE_PLACEHOLDERS:
        source_quote = ""
    if strict_mode and not source_quote:
        warnings.append("严格模式未返回原文片段，请人工核对题干。")
    raw_tags = item.get("tags")
    tags = (
        [str(t).strip() for t in raw_tags if str(t).strip()]
        if isinstance(raw_tags, list)
        else []
    )
    if warnings and REVIEW_TAG not in tags:
        tags.append(REVIEW_TAG)
    return source_quote, warnings, tags


init_db()
seed_initial_data()
# Keep temporary source uploads long enough for 72-hour local drafts to be
# reviewed by AI.  Uploads referenced by imported questions are retained so
# the bank can still be reviewed later from the source PDF.
with get_conn() as _conn:
    _referenced_source_tokens = {
        row["source_token"]
        for row in _conn.execute(
            "SELECT DISTINCT source_token FROM questions WHERE source_token <> ''"
        ).fetchall()
    }
cleanup_stale_uploads(max_age_hours=168.0, keep_names=_referenced_source_tokens)

app = FastAPI(title="电子信息刷题工坊 API", version="1.0.0")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[
        "http://localhost:5173",
        "http://127.0.0.1:5173",
        "http://localhost:8000",
        "http://127.0.0.1:8000",
    ],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.mount("/media", StaticFiles(directory=str(MEDIA_DIR)), name="media")


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _normalize_text(s: str) -> str:
    s = (s or "").strip().lower()
    # Full-width punctuation/space normalization
    s = s.replace("　", " ").replace("（", "(").replace("）", ")")
    s = s.replace("、", ",").replace("，", ",").replace("；", ";")
    # Common electrical engineering unit/symbol normalization
    s = s.replace("ω", "Ω").replace("欧姆", "Ω").replace("欧", "Ω")
    s = s.replace("µ", "u").replace("μ", "u")
    s = re.sub(r"\s+", "", s)
    return s


def _prompt_fingerprint(prompt: str) -> str:
    norm = re.sub(r"[\s`*$\\，。！？、,.!?（）()【】\[\]{}:：；;\"']+", "", (prompt or "").lower())
    return hashlib.sha1(norm.encode("utf-8")).hexdigest()[:16]


_SI_PREFIXES = {
    "Y": 1e24, "Z": 1e21, "E": 1e18, "P": 1e15, "T": 1e12,
    "G": 1e9, "M": 1e6, "k": 1e3, "h": 1e2, "da": 1e1,
    "d": 1e-1, "c": 1e-2, "m": 1e-3, "u": 1e-6, "n": 1e-9,
    "p": 1e-12, "f": 1e-15,
}

# Unit aliases that are safe to normalise case-insensitively.  Note that
# "S" (siemens) and "s" (second), and "M" / "m" prefixes, stay distinct.
_BASE_UNIT_ALIASES = {
    "Ω": "Ω", "ω": "Ω", "ohm": "Ω", "ohms": "Ω", "欧": "Ω", "欧姆": "Ω",
    "V": "V", "v": "V",
    "A": "A", "a": "A",
    "F": "F", "f": "F",
    "H": "H", "h": "H",
    "W": "W", "w": "W",
    "Hz": "Hz", "hz": "Hz",
    "S": "S", "s": "s",
    "C": "C", "c": "C",
    "J": "J", "j": "J",
    "N": "N", "n": "N",
    "Pa": "Pa", "pa": "Pa",
    "m": "m", "g": "g", "K": "K", "%": "%",
}


def _normalize_quantity_text(s: str) -> str:
    """Normalise a numeric answer while keeping SI-prefix case intact."""
    s = (s or "").strip()
    s = s.replace("（", "(").replace("）", ")").replace("　", " ")
    s = s.replace("，", ",").replace("；", ";")
    s = s.replace("ω", "Ω").replace("欧姆", "Ω").replace("欧", "Ω")
    s = s.replace("µ", "u").replace("μ", "u")
    return re.sub(r"\s+", "", s)


def _canonical_base_unit(unit: str) -> Optional[str]:
    return _BASE_UNIT_ALIASES.get(unit)


def _parse_unit(unit: str) -> tuple[str, float]:
    if not unit:
        return "", 1.0
    base = _canonical_base_unit(unit)
    if base is not None:
        return base, 1.0
    for pref in sorted(_SI_PREFIXES, key=len, reverse=True):
        if len(unit) > len(pref) and unit.startswith(pref):
            rest = unit[len(pref):]
            base = _canonical_base_unit(rest)
            if base is not None:
                return base, _SI_PREFIXES[pref]
    # Unknown units are compared case-insensitively.
    return unit.lower(), 1.0


def _parse_num_and_unit(s: str) -> Optional[tuple[float, str]]:
    """
    Parse a simple numeric answer and return (value in base unit, base unit).

    Supports decimals, scientific notation, fractions, and common engineering
    prefixes, e.g. '5.0Ω', '-3/2 V', '10kΩ' == 10000Ω, '2.5uF' == 2.5μF.
    """
    norm = _normalize_quantity_text(s)
    m = re.fullmatch(
        r"([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?"
        r"(?:/[+-]?(?:\d+(?:\.\d*)?|\.\d+))?)([A-Za-zΩ%]*)",
        norm,
    )
    if not m:
        return None
    num_str, unit_text = m.group(1), m.group(2)
    try:
        if "/" in num_str:
            a, b = num_str.split("/", 1)
            bf = float(b)
            if bf == 0:
                return None
            val = float(a) / bf
        else:
            val = float(num_str)
    except ValueError:
        return None
    unit, multiplier = _parse_unit(unit_text)
    return val * multiplier, unit


def _single_blank_matches(user_part: str, alias: str) -> bool:
    nu = _normalize_text(user_part)
    na = _normalize_text(alias)
    if not nu or not na:
        return False

    pu = _parse_num_and_unit(user_part)
    pa = _parse_num_and_unit(alias)
    if pu is not None and pa is not None:
        uv, uu = pu
        av, au = pa
        if uu == au or uu == "" or au == "":
            return math.isclose(uv, av, rel_tol=1e-3, abs_tol=1e-4)
        return False
    return nu == na


def _grade_single(user_ans: str, std_ans: str) -> bool:
    ua = re.sub(r"[^a-z]", "", (user_ans or "").strip().lower())
    sa = re.sub(r"[^a-z]", "", (std_ans or "").strip().lower())
    if not ua or not sa:
        return False
    return ua[0] == sa[0]


def _grade_multi(user_ans: str, std_ans: str) -> bool:
    ua = choice_letters(user_ans)
    sa = choice_letters(std_ans)
    return bool(ua and sa and ua == sa)


def _grade_fill(user_ans: str, std_ans: str) -> bool:
    """
    Supports:
    - Multiple blanks separated by '||' (e.g. '归并排序 || 堆排序')
    - Acceptable aliases per blank separated by ';' (e.g. '5;5Ω;5欧')
    - Numeric tolerance & common EIE unit normalization (e.g. 5.0 vs 5, 5Ω vs 5欧)
    """
    std_parts = [p.strip() for p in (std_ans or "").split("||") if p.strip()]
    usr_parts = [p.strip() for p in (user_ans or "").split("||")]
    # A trailing separator (e.g. "A||B||") is harmless; extra real answers are not.
    while usr_parts and not usr_parts[-1]:
        usr_parts.pop()
    if not std_parts:
        return False
    if len(std_parts) == 1:
        aliases = [a.strip() for a in std_parts[0].split(";") if a.strip()]
        user_single = "||".join(usr_parts) if usr_parts else (user_ans or "")
        return any(_single_blank_matches(user_single, a) for a in aliases)

    if len(usr_parts) < len(std_parts):
        alt_parts = [p.strip() for p in re.split(r"[,;，；\n]+", (user_ans or "").strip()) if p.strip()]
        if len(alt_parts) == len(std_parts):
            usr_parts = alt_parts
        else:
            return False
    if len(usr_parts) != len(std_parts):
        return False

    for i, sp in enumerate(std_parts):
        aliases = [a.strip() for a in sp.split(";") if a.strip()]
        if not any(_single_blank_matches(usr_parts[i], a) for a in aliases):
            return False
    return True


def _resolve_media_path(media_url: str) -> Optional[Path]:
    if not media_url or not media_url.startswith("/media/"):
        return None
    rel = media_url[len("/media/") :].lstrip("/\\")
    p = (MEDIA_DIR / rel).resolve()
    if not str(p).startswith(str(MEDIA_DIR.resolve())):
        return None
    return p


def _cleanup_orphan_media(conn, candidate_urls: list[str]) -> int:
    """Delete media files that are no longer referenced by any question or attempt."""
    removed = 0
    for url in {u for u in candidate_urls if u and u.startswith("/media/")}:
        q_ref = conn.execute("SELECT 1 FROM questions WHERE image_path = ? LIMIT 1", (url,)).fetchone()
        if q_ref:
            continue
        a_ref = conn.execute("SELECT 1 FROM attempts WHERE drawing_path = ? LIMIT 1", (url,)).fetchone()
        if a_ref:
            continue
        p = _resolve_media_path(url)
        if p and p.exists() and p.is_file():
            try:
                p.unlink(missing_ok=True)
                removed += 1
            except OSError:
                pass
    return removed


def _decode_data_url_png(data_url: str) -> Optional[bytes]:
    if not data_url:
        return None
    if "," in data_url:
        data_url = data_url.split(",", 1)[1]
    try:
        raw = base64.b64decode(data_url)
        return raw if len(raw) > 50 else None
    except Exception:
        return None


def _save_drawing_bytes(png_bytes: bytes) -> str:
    fname = f"draw_{uuid.uuid4().hex[:12]}.png"
    target = DRAWINGS_DIR / fname
    target.write_bytes(png_bytes)
    return f"/media/drawings/{fname}"


def _fetch_latest_attempts_map(conn, question_ids: list[int]) -> dict[int, dict[str, Any]]:
    if not question_ids:
        return {}
    placeholders = ",".join("?" for _ in question_ids)
    rows = conn.execute(
        f"""
        SELECT a.*
        FROM attempts a
        INNER JOIN (
            SELECT question_id, MAX(id) AS max_id
            FROM attempts
            WHERE question_id IN ({placeholders})
            GROUP BY question_id
        ) latest ON a.id = latest.max_id
        """,
        question_ids,
    ).fetchall()
    return {r["question_id"]: row_to_attempt(r) for r in rows}


def _fetch_attempt_stats_map(conn, question_ids: list[int]) -> dict[int, dict[str, int]]:
    if not question_ids:
        return {}
    placeholders = ",".join("?" for _ in question_ids)
    rows = conn.execute(
        f"""
        SELECT
            question_id,
            COUNT(*) AS attempt_count,
            SUM(CASE WHEN is_correct = 0 THEN 1 ELSE 0 END) AS wrong_count,
            SUM(CASE WHEN is_correct = 1 THEN 1 ELSE 0 END) AS correct_count
        FROM attempts
        WHERE question_id IN ({placeholders})
        GROUP BY question_id
        """,
        question_ids,
    ).fetchall()
    return {
        r["question_id"]: {
            "attempt_count": int(r["attempt_count"] or 0),
            "wrong_count": int(r["wrong_count"] or 0),
            "correct_count": int(r["correct_count"] or 0),
        }
        for r in rows
    }


def _safe_upload_path(token: str) -> Path:
    if not re.fullmatch(r"[a-fA-F0-9]{32}\.[a-zA-Z0-9.]+", token):
        raise HTTPException(status_code=400, detail="无效的文件标识")
    p = (UPLOADS_DIR / token).resolve()
    if not str(p).startswith(str(UPLOADS_DIR.resolve())) or not p.exists():
        raise HTTPException(status_code=404, detail="上传文件不存在或已过期，请重新上传")
    return p


def _inspect_saved_file(saved: Path, filename: str) -> dict[str, Any]:
    """Inspect an already-saved upload and describe how it can be imported."""
    ext = saved.suffix.lower() or Path(filename).suffix.lower()

    if ext == ".zip":
        try:
            with zipfile.ZipFile(saved, "r") as zf:
                names = zf.namelist()
                if "backup.json" not in names:
                    raise ValueError("ZIP 中未找到 backup.json")
                meta = json.loads(zf.read("backup.json").decode("utf-8"))
        except Exception as e:
            saved.unlink(missing_ok=True)
            raise HTTPException(status_code=400, detail=f"无效的完整备份 ZIP：{e}")
        return {
            "mode": "zip_backup",
            "file_token": saved.name,
            "original_name": filename,
            "page_count": 1,
            "bank_count": len(meta.get("banks") or []),
            "question_count": len(meta.get("questions") or []),
            "attempt_count": len(meta.get("attempts") or []),
            "media_count": len([n for n in names if n.startswith("media/")]),
            "note": "检测到完整备份 ZIP（含题库结构、配图、手写快照与作答记录），可一键无损恢复（不消耗 API Token）。",
        }

    if ext == ".pdf":
        pages = get_pdf_page_count(saved)
        text_info = get_pdf_text_layer_info(saved)
        if text_info["text_fast_available"]:
            note = (
                "检测到可提取文本层，可直接使用「快速文本解析」（省时省 Token，不识别配图）；"
                "如页面含电路图、公式或复杂符号，建议改用视觉解析。"
            )
        else:
            note = "将逐页渲染高清图片并通过阿里云百炼视觉模型切题、识别公式并自动裁剪配图。"
        return {
            "mode": "pdf_vision",
            "file_token": saved.name,
            "original_name": filename,
            "page_count": pages,
            "note": note,
            "text_layer": text_info,
            "text_fast_available": text_info["text_fast_available"],
            "recommended_mode": text_info["recommended_mode"],
        }

    if ext in (".doc", ".docx"):
        # Prefer high-fidelity Word COM -> PDF conversion if Microsoft Word is
        # installed; otherwise fall back to python-docx text extraction.
        converted = try_convert_word_to_pdf_windows(saved)
        if converted is not None:
            pages = get_pdf_page_count(converted)
            text_info = get_pdf_text_layer_info(converted)
            return {
                "mode": "pdf_vision",
                "file_token": converted.name,
                "original_name": filename,
                "page_count": pages,
                "note": "已检测到本机 Microsoft Word，自动转为高清 PDF；可选择视觉解析，或在文本层可用时使用快速文本解析。",
                "text_layer": text_info,
                "text_fast_available": text_info["text_fast_available"],
                "recommended_mode": text_info["recommended_mode"],
            }
        if ext == ".doc":
            raise HTTPException(
                status_code=400,
                detail="老式 .doc 格式需要本机安装 Microsoft Word 才能转换；请先将文件另存为 PDF 或 .docx 后再导入。",
            )
        blocks = extract_docx_blocks(saved)
        return {
            "mode": "docx_text",
            "file_token": saved.name,
            "original_name": filename,
            "page_count": 1,
            "image_count": len(blocks["images"]),
            "text_preview": blocks["text"][:400],
            "note": "未检测到 Word COM 转换器，将提取 .docx 文字、表格与内嵌图片交给模型结构化。如含大量 MathType 公式，建议在 Word 里「另存为 PDF」再导入，准确率更高。",
        }

    if ext == ".json":
        try:
            data = json.loads(saved.read_text(encoding="utf-8"))
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"JSON 格式错误：{e}")
        items = data.get("questions", data) if isinstance(data, dict) else data
        if not isinstance(items, list):
            raise HTTPException(status_code=400, detail="JSON 必须包含题目数组或 { questions: [...] }")
        return {
            "mode": "json_direct",
            "file_token": saved.name,
            "original_name": filename,
            "page_count": 1,
            "questions": items,
            "note": "已读取本地 JSON 题库，可直接预览并导入（不消耗 API Token）。",
        }

    raise HTTPException(
        status_code=400,
        detail="仅支持 PDF、Word (.docx/.doc)、JSON 或完整备份 ZIP 文件",
    )


def _resolve_scanned_local_file(raw_path: str) -> Path:
    """Resolve a local file path and require it to be inside a scanned folder."""
    p = Path(raw_path).expanduser()
    if not p.is_absolute():
        p = APP_ROOT / p
    p = p.resolve()

    allowed = set(_SCANNED_ROOTS)
    if DEFAULT_LIBRARY_DIR.is_dir():
        allowed.add(DEFAULT_LIBRARY_DIR)
    if not any(p == root or p.is_relative_to(root) for root in allowed):
        raise HTTPException(
            status_code=400,
            detail="请先在「智能识别题库文件夹」中扫描对应文件夹，再选择其中的文件。",
        )
    if not p.exists() or not p.is_file():
        raise HTTPException(status_code=404, detail="本地文件不存在")
    if p.suffix.lower() not in SCANNABLE_EXTS:
        raise HTTPException(
            status_code=400,
            detail="仅支持 PDF、Word (.docx/.doc) 或 JSON 文件",
        )
    if p.stat().st_size <= 0:
        raise HTTPException(status_code=400, detail="文件为空")
    if p.stat().st_size > MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"文件过大（上限 {MAX_UPLOAD_BYTES // (1024 * 1024)} MB）",
        )
    return p


# ---------------------------------------------------------------------------
# Pydantic schemas
# ---------------------------------------------------------------------------

class SettingsUpdate(BaseModel):
    base_url: Optional[str] = None
    api_key: Optional[str] = None
    import_model: Optional[str] = None
    grading_model: Optional[str] = None
    text_model: Optional[str] = None
    timeout_seconds: Optional[int] = None
    max_image_size: Optional[int] = None
    fast_mode: Optional[bool] = None
    image_format: Optional[str] = None


class TestConnectionReq(BaseModel):
    model: Optional[str] = None


class BankCreate(BaseModel):
    name: str
    subject: str = "综合"
    description: str = ""


class BankRename(BaseModel):
    name: str


class QuestionCreate(BaseModel):
    bank_id: int
    qtype: str
    subject: str = "电路"
    chapter: str = ""
    difficulty: int = 2
    prompt: str
    options: list[str] = []
    answer: str = ""
    answer_source: str = "manual"
    analysis: str = ""
    rubric: str = ""
    image_path: str = ""
    source_file: str = ""
    tags: list[str] = []


class QuestionUpdate(BaseModel):
    bank_id: Optional[int] = None
    qtype: Optional[str] = None
    subject: Optional[str] = None
    chapter: Optional[str] = None
    difficulty: Optional[int] = None
    prompt: Optional[str] = None
    options: Optional[list[str]] = None
    answer: Optional[str] = None
    answer_source: Optional[str] = None
    analysis: Optional[str] = None
    rubric: Optional[str] = None
    image_path: Optional[str] = None
    tags: Optional[list[str]] = None


class ObjectiveSubmit(BaseModel):
    user_answer: str


class SubjectiveSubmit(BaseModel):
    user_text: str = ""
    drawing_data_url: Optional[str] = None
    use_ai: bool = True
    model_override: Optional[str] = None
    fast_mode_override: Optional[bool] = None


class GenerateAnswerReq(BaseModel):
    save_to_question: bool = True
    overwrite_answer: bool = False
    model_override: Optional[str] = None
    fast_mode_override: Optional[bool] = None


class AppealReq(BaseModel):
    explanation: str
    model_override: Optional[str] = None
    fast_mode_override: Optional[bool] = None


class ApplyAppealReq(BaseModel):
    turn_index: int = -1  # -1 means latest appeal turn


class OverrideAttemptReq(BaseModel):
    is_correct: bool
    score: float
    note: str = ""


class ParsePageReq(BaseModel):
    file_token: str
    page_number: int  # 1-based
    default_subject: str = "电路"
    zoom: float = 2.0
    strict_mode: bool = True
    context_pages: list[int] = []


class ParseDocxReq(BaseModel):
    file_token: str
    default_subject: str = "电路"
    strict_mode: bool = True


class ParsePdfTextReq(BaseModel):
    file_token: str
    start_page: int = 1
    end_page: Optional[int] = None
    default_subject: str = "电路"
    strict_mode: bool = True


class DetectExamStructureReq(BaseModel):
    file_token: str
    start_page: int = 1
    end_page: Optional[int] = None


class ImportJobTask(BaseModel):
    kind: str  # pdf_vision | pdf_text | docx | pdf_vision_exam | pdf_vision_review
    file_token: str
    source_name: str = ""
    start_page: int = 1
    end_page: Optional[int] = None
    answer_start_page: Optional[int] = None
    answer_end_page: Optional[int] = None
    zoom: float = 2.0
    default_subject: str = "电路"
    strict_mode: bool = True
    target_id: str = ""
    target_paper_label: str = ""
    target_section: str = ""
    target_question_number: str = ""
    target_prompt: str = ""
    target_qtype: str = ""
    target_options: list[str] = []
    target_answer: str = ""
    target_analysis: str = ""
    target_answer_pages: list[int] = []
    context_before: int = 1
    context_after: int = 1


class ImportJobReq(BaseModel):
    tasks: list[ImportJobTask]


class CommitImportReq(BaseModel):
    bank_id: int
    source_file: str = ""
    skip_duplicates: bool = True
    update_existing_answers: bool = False
    questions: list[dict[str, Any]]


class RestoreZipReq(BaseModel):
    file_token: str
    include_attempts: bool = True


class ScanFolderReq(BaseModel):
    path: Optional[str] = None
    recursive: bool = True


class RegisterLocalReq(BaseModel):
    path: str


# ---------------------------------------------------------------------------
# Health & Stats
# ---------------------------------------------------------------------------

@app.get("/api/health")
def health():
    return {"status": "ok", "time": now_iso()}


@app.get("/api/stats")
def get_stats():
    with get_conn() as conn:
        total_q = conn.execute("SELECT COUNT(*) FROM questions").fetchone()[0]
        total_banks = conn.execute("SELECT COUNT(*) FROM banks").fetchone()[0]
        total_attempts = conn.execute("SELECT COUNT(*) FROM attempts").fetchone()[0]
        by_type = conn.execute(
            "SELECT qtype, COUNT(*) AS cnt FROM questions GROUP BY qtype"
        ).fetchall()
        by_subject = conn.execute(
            "SELECT subject, COUNT(*) AS cnt FROM questions GROUP BY subject"
        ).fetchall()
        # Latest attempt per question for accuracy & wrong count
        latest_rows = conn.execute(
            """
            SELECT a.is_correct, a.score
            FROM attempts a
            INNER JOIN (
                SELECT question_id, MAX(id) AS max_id
                FROM attempts
                GROUP BY question_id
            ) l ON a.id = l.max_id
            """
        ).fetchall()
        answered = len(latest_rows)
        correct = sum(1 for r in latest_rows if r["is_correct"] == 1)
        wrong = sum(1 for r in latest_rows if r["is_correct"] == 0)
        key_questions = 0
        for row in conn.execute("SELECT tags_json FROM questions").fetchall():
            try:
                tags = json.loads(row["tags_json"] or "[]")
            except Exception:
                tags = []
            if isinstance(tags, list) and any(str(t).strip() == KEY_TAG for t in tags):
                key_questions += 1
        return {
            "total_questions": total_q,
            "total_banks": total_banks,
            "total_attempts": total_attempts,
            "answered_questions": answered,
            "correct_questions": correct,
            "wrong_questions": wrong,
            "key_questions": key_questions,
            "accuracy": round(correct / answered * 100, 1) if answered else 0.0,
            "by_type": {r["qtype"]: r["cnt"] for r in by_type},
            "by_subject": {r["subject"]: r["cnt"] for r in by_subject},
        }


# ---------------------------------------------------------------------------
# Settings (key never returned unmasked)
# ---------------------------------------------------------------------------

@app.get("/api/settings")
def read_settings():
    s = get_settings()
    raw_key = s.get("api_key", "")
    return {
        "base_url": s.get("base_url", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
        "has_api_key": bool(raw_key),
        "api_key_masked": mask_api_key(raw_key),
        "import_model": s.get("import_model", "qwen3-vl-flash"),
        "grading_model": s.get("grading_model", "qwen3-vl-flash"),
        "text_model": s.get("text_model", "deepseek-v4.1-flash"),
        "timeout_seconds": int(s.get("timeout_seconds", "90") or 90),
        "max_image_size": int(s.get("max_image_size", "1200") or 1200),
        "fast_mode": s.get("fast_mode", "1").strip() not in ("0", "false", "False"),
        "image_format": s.get("image_format", "jpeg").strip().lower() or "jpeg",
    }


@app.put("/api/settings")
def save_settings(payload: SettingsUpdate):
    updates = payload.model_dump(exclude_none=True)
    if "fast_mode" in updates:
        updates["fast_mode"] = "1" if updates["fast_mode"] else "0"
    if "image_format" in updates:
        updates["image_format"] = "png" if str(updates["image_format"]).lower() == "png" else "jpeg"
    update_settings(updates)
    return read_settings()


@app.get("/api/settings/models")
def fetch_models():
    try:
        models = list_available_models()
        return {"models": models, "count": len(models)}
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"拉取模型列表失败：{e}")


@app.post("/api/settings/test")
def test_ai_settings(payload: TestConnectionReq):
    try:
        return test_connection(payload.model)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"连接测试失败：{e}")


# ---------------------------------------------------------------------------
# Banks CRUD
# ---------------------------------------------------------------------------

@app.get("/api/banks")
def list_banks():
    with get_conn() as conn:
        rows = conn.execute(
            """
            SELECT b.*, COUNT(q.id) AS question_count
            FROM banks b
            LEFT JOIN questions q ON q.bank_id = b.id
            GROUP BY b.id
            ORDER BY b.id DESC
            """
        ).fetchall()
        return [
            {
                "id": r["id"],
                "name": r["name"],
                "subject": r["subject"],
                "description": r["description"],
                "question_count": r["question_count"],
                "created_at": r["created_at"],
            }
            for r in rows
        ]


@app.post("/api/banks")
def create_bank(payload: BankCreate):
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="题库名称不能为空")
    with get_conn() as conn:
        ts = now_iso()
        cur = conn.execute(
            "INSERT INTO banks (name, subject, description, created_at) VALUES (?, ?, ?, ?)",
            (name, payload.subject.strip() or "综合", payload.description.strip(), ts),
        )
        return {
            "id": cur.lastrowid,
            "name": name,
            "subject": payload.subject.strip() or "综合",
            "description": payload.description.strip(),
            "question_count": 0,
            "created_at": ts,
        }


@app.put("/api/banks/{bank_id}")
def rename_bank(bank_id: int, payload: BankRename):
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="题库名称不能为空")
    with get_conn() as conn:
        cur = conn.execute(
            "UPDATE banks SET name = ? WHERE id = ?",
            (name, bank_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="题库不存在")
        row = conn.execute(
            """
            SELECT b.*, COUNT(q.id) AS question_count
            FROM banks b
            LEFT JOIN questions q ON q.bank_id = b.id
            WHERE b.id = ?
            GROUP BY b.id
            """,
            (bank_id,),
        ).fetchone()
        return {
            "id": row["id"],
            "name": row["name"],
            "subject": row["subject"],
            "description": row["description"],
            "question_count": row["question_count"],
            "created_at": row["created_at"],
        }


@app.delete("/api/banks/{bank_id}")
def delete_bank(bank_id: int):
    with get_conn() as conn:
        q_rows = conn.execute(
            "SELECT id, image_path FROM questions WHERE bank_id = ?", (bank_id,)
        ).fetchall()
        q_ids = [r["id"] for r in q_rows]
        media_urls = [r["image_path"] for r in q_rows if r["image_path"]]
        if q_ids:
            ph = ",".join("?" for _ in q_ids)
            a_rows = conn.execute(
                f"SELECT drawing_path FROM attempts WHERE question_id IN ({ph})", q_ids
            ).fetchall()
            media_urls.extend(r["drawing_path"] for r in a_rows if r["drawing_path"])

        cur = conn.execute("DELETE FROM banks WHERE id = ?", (bank_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="题库不存在")
        removed_files = _cleanup_orphan_media(conn, media_urls)
        return {"ok": True, "removed_media_files": removed_files}


# ---------------------------------------------------------------------------
# Questions CRUD
# ---------------------------------------------------------------------------

@app.get("/api/questions")
def list_questions(
    bank_id: Optional[int] = Query(None),
    subject: Optional[str] = Query(None),
    qtype: Optional[str] = Query(None),
    wrong_only: bool = Query(False),
    search: Optional[str] = Query(None),
    sort: Optional[str] = Query(None),
):
    clauses = []
    params: list[Any] = []
    if bank_id is not None:
        clauses.append("q.bank_id = ?")
        params.append(bank_id)
    if subject and subject != "全部":
        clauses.append("q.subject = ?")
        params.append(subject)
    if qtype and qtype != "all":
        clauses.append("q.qtype = ?")
        params.append(qtype)
    if search and search.strip():
        clauses.append("(q.prompt LIKE ? OR q.chapter LIKE ? OR q.tags_json LIKE ?)")
        kw = f"%{search.strip()}%"
        params.extend([kw, kw, kw])

    where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    with get_conn() as conn:
        rows = conn.execute(
            f"SELECT q.* FROM questions q {where_sql} ORDER BY q.id ASC",
            params,
        ).fetchall()
        qids = [r["id"] for r in rows]
        latest_map = _fetch_latest_attempts_map(conn, qids)
        stats_map = _fetch_attempt_stats_map(conn, qids)
        items = [
            row_to_question(r, latest_map.get(r["id"]), stats_map.get(r["id"]))
            for r in rows
        ]
        if wrong_only:
            items = [
                it
                for it in items
                if it["latest_attempt"] and it["latest_attempt"]["is_correct"] is False
            ]
        if sort == "wrong_desc":
            items.sort(key=lambda x: (x["wrong_count"], x["attempt_count"]), reverse=True)
        return items


@app.get("/api/questions/{question_id}")
def get_question(question_id: int):
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM questions WHERE id = ?", (question_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="题目不存在")
        latest_map = _fetch_latest_attempts_map(conn, [question_id])
        stats_map = _fetch_attempt_stats_map(conn, [question_id])
        att_rows = conn.execute(
            "SELECT * FROM attempts WHERE question_id = ? ORDER BY id DESC LIMIT 10",
            (question_id,),
        ).fetchall()
        data = row_to_question(row, latest_map.get(question_id), stats_map.get(question_id))
        data["attempts"] = [row_to_attempt(a) for a in att_rows]
        return data


@app.post("/api/questions")
def create_question(payload: QuestionCreate):
    if payload.qtype not in QUESTION_TYPES:
        raise HTTPException(status_code=400, detail="题型无效")
    ts = now_iso()
    with get_conn() as conn:
        bank = conn.execute("SELECT id FROM banks WHERE id = ?", (payload.bank_id,)).fetchone()
        if not bank:
            raise HTTPException(status_code=404, detail="目标题库不存在")
        cur = conn.execute(
            """
            INSERT INTO questions (
                bank_id, qtype, subject, chapter, difficulty, prompt, options_json,
                answer, answer_source, analysis, rubric, image_path, source_file,
                tags_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                payload.bank_id,
                payload.qtype,
                payload.subject.strip() or "通用",
                payload.chapter.strip(),
                max(1, min(5, payload.difficulty)),
                payload.prompt.strip(),
                json.dumps(payload.options, ensure_ascii=False),
                payload.answer.strip(),
                payload.answer_source,
                payload.analysis.strip(),
                payload.rubric.strip(),
                payload.image_path.strip(),
                payload.source_file.strip(),
                json.dumps(payload.tags, ensure_ascii=False),
                ts,
                ts,
            ),
        )
        row = conn.execute("SELECT * FROM questions WHERE id = ?", (cur.lastrowid,)).fetchone()
        return row_to_question(row)


@app.put("/api/questions/{question_id}")
def update_question(question_id: int, payload: QuestionUpdate):
    updates = payload.model_dump(exclude_none=True)
    if not updates:
        return get_question(question_id)
    if "qtype" in updates and updates["qtype"] not in QUESTION_TYPES:
        raise HTTPException(status_code=400, detail="无效题型")

    col_map = {
        "bank_id": "bank_id",
        "qtype": "qtype",
        "subject": "subject",
        "chapter": "chapter",
        "difficulty": "difficulty",
        "prompt": "prompt",
        "answer": "answer",
        "answer_source": "answer_source",
        "analysis": "analysis",
        "rubric": "rubric",
        "image_path": "image_path",
    }
    sets = []
    params: list[Any] = []
    for k, v in updates.items():
        if k in col_map:
            sets.append(f"{col_map[k]} = ?")
            params.append(v)
        elif k == "options":
            sets.append("options_json = ?")
            params.append(json.dumps(v, ensure_ascii=False))
        elif k == "tags":
            sets.append("tags_json = ?")
            params.append(json.dumps(v, ensure_ascii=False))

    sets.append("updated_at = ?")
    params.append(now_iso())
    params.append(question_id)

    with get_conn() as conn:
        cur = conn.execute(f"UPDATE questions SET {', '.join(sets)} WHERE id = ?", params)
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="题目不存在")
    return get_question(question_id)


@app.delete("/api/questions/{question_id}")
def delete_question(question_id: int):
    with get_conn() as conn:
        q_row = conn.execute("SELECT image_path FROM questions WHERE id = ?", (question_id,)).fetchone()
        if not q_row:
            raise HTTPException(status_code=404, detail="题目不存在")
        a_rows = conn.execute(
            "SELECT drawing_path FROM attempts WHERE question_id = ?", (question_id,)
        ).fetchall()
        media_urls = [q_row["image_path"]] + [r["drawing_path"] for r in a_rows]
        conn.execute("DELETE FROM questions WHERE id = ?", (question_id,))
        removed_files = _cleanup_orphan_media(conn, media_urls)
        return {"ok": True, "removed_media_files": removed_files}


@app.post("/api/questions/{question_id}/generate-answer")
def ai_generate_answer(question_id: int, payload: GenerateAnswerReq):
    q = get_question(question_id)
    try:
        gen = generate_answer_for_question(
            q,
            model_override=payload.model_override,
            fast_mode_override=payload.fast_mode_override,
        )
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"AI 生成答案失败：{e}")

    if payload.save_to_question and gen.get("answer"):
        has_existing_answer = bool((q.get("answer") or "").strip())
        should_write_answer = payload.overwrite_answer or not has_existing_answer
        with get_conn() as conn:
            if should_write_answer:
                conn.execute(
                    """
                    UPDATE questions
                    SET answer = ?, analysis = ?,
                        rubric = CASE WHEN ? != '' THEN ? ELSE rubric END,
                        answer_source = 'ai_generated', updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        gen["answer"],
                        gen["analysis"],
                        gen["rubric"],
                        gen["rubric"],
                        now_iso(),
                        question_id,
                    ),
                )
            else:
                # Safe mode: preserve manual standard answer, only update analysis/rubric
                conn.execute(
                    """
                    UPDATE questions
                    SET analysis = ?,
                        rubric = CASE WHEN rubric = '' AND ? != '' THEN ? ELSE rubric END,
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        gen["analysis"],
                        gen["rubric"],
                        gen["rubric"],
                        now_iso(),
                        question_id,
                    ),
                )
    return {"generated": gen, "question": get_question(question_id)}


# ---------------------------------------------------------------------------
# Practice & Grading
# ---------------------------------------------------------------------------

@app.post("/api/questions/{question_id}/submit-objective")
def submit_objective(question_id: int, payload: ObjectiveSubmit):
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM questions WHERE id = ?", (question_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="题目不存在")
        q = row_to_question(row)

    if q["qtype"] not in ("single", "multi", "fill"):
        raise HTTPException(status_code=400, detail="该接口仅用于选择题或填空题")

    std = q["answer"].strip()
    if not std:
        return {
            "needs_answer": True,
            "message": "该题暂无标准答案，可以点击「AI 生成答案」自动补充。",
        }

    if q["qtype"] == "single":
        is_correct = _grade_single(payload.user_answer, std)
    elif q["qtype"] == "multi":
        is_correct = _grade_multi(payload.user_answer, std)
    else:
        is_correct = _grade_fill(payload.user_answer, std)
    score = 100.0 if is_correct else 0.0
    ts = now_iso()

    with get_conn() as conn:
        cur = conn.execute(
            """
            INSERT INTO attempts (
                question_id, user_answer_text, drawing_path, is_correct, score, max_score,
                grading_source, ai_feedback_json, manual_override, created_at
            ) VALUES (?, ?, '', ?, ?, 100, 'local', '{}', 0, ?)
            """,
            (question_id, payload.user_answer.strip(), 1 if is_correct else 0, score, ts),
        )
        att_row = conn.execute("SELECT * FROM attempts WHERE id = ?", (cur.lastrowid,)).fetchone()
        return {
            "attempt": row_to_attempt(att_row),
            "standard_answer": std,
            "analysis": q["analysis"],
            "answer_source": q["answer_source"],
        }


@app.post("/api/questions/{question_id}/submit-subjective")
def submit_subjective(question_id: int, payload: SubjectiveSubmit):
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM questions WHERE id = ?", (question_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="题目不存在")
        q = row_to_question(row)

    drawing_bytes = _decode_data_url_png(payload.drawing_data_url or "")
    drawing_path = _save_drawing_bytes(drawing_bytes) if drawing_bytes else ""

    if not payload.user_text.strip() and not drawing_bytes:
        raise HTTPException(status_code=400, detail="请先在画板上书写/画图，或输入文字作答。")

    ai_feedback: dict[str, Any] = {}
    is_correct: Optional[bool] = None
    score: Optional[float] = None
    max_score = 100.0
    grading_source = "manual_pending"

    if payload.use_ai:
        try:
            ai_feedback = grade_subjective_submission(
                q,
                user_text=payload.user_text,
                drawing_png_bytes=drawing_bytes,
                model_override=payload.model_override,
                fast_mode_override=payload.fast_mode_override,
            )
            score = float(ai_feedback.get("score", 0))
            max_score = float(ai_feedback.get("max_score", 100) or 100)
            is_correct = bool(ai_feedback.get("is_correct", score >= max_score * 0.8))
            grading_source = "ai"
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"AI 判卷失败：{e}")

    ts = now_iso()
    with get_conn() as conn:
        cur = conn.execute(
            """
            INSERT INTO attempts (
                question_id, user_answer_text, drawing_path, is_correct, score, max_score,
                grading_source, ai_feedback_json, manual_override, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
            """,
            (
                question_id,
                payload.user_text.strip(),
                drawing_path,
                None if is_correct is None else (1 if is_correct else 0),
                score,
                max_score,
                grading_source,
                json.dumps(ai_feedback, ensure_ascii=False),
                ts,
            ),
        )
        att_row = conn.execute("SELECT * FROM attempts WHERE id = ?", (cur.lastrowid,)).fetchone()
        return {"attempt": row_to_attempt(att_row)}


@app.post("/api/attempts/{attempt_id}/override")
def override_attempt(attempt_id: int, payload: OverrideAttemptReq):
    with get_conn() as conn:
        row = conn.execute("SELECT * FROM attempts WHERE id = ?", (attempt_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="作答记录不存在")
        fb = json.loads(row["ai_feedback_json"] or "{}")
        if payload.note.strip():
            fb["override_note"] = payload.note.strip()
        conn.execute(
            """
            UPDATE attempts
            SET is_correct = ?, score = ?, ai_feedback_json = ?, manual_override = 1
            WHERE id = ?
            """,
            (
                1 if payload.is_correct else 0,
                max(0.0, min(100.0, payload.score)),
                json.dumps(fb, ensure_ascii=False),
                attempt_id,
            ),
        )
        updated = conn.execute("SELECT * FROM attempts WHERE id = ?", (attempt_id,)).fetchone()
        return {"attempt": row_to_attempt(updated)}


@app.post("/api/attempts/{attempt_id}/appeal")
def appeal_attempt(attempt_id: int, payload: AppealReq):
    explanation = payload.explanation.strip()
    if not explanation:
        raise HTTPException(status_code=400, detail="请先输入你认为 AI 识别错的地方或疑问")
    with get_conn() as conn:
        att_row = conn.execute("SELECT * FROM attempts WHERE id = ?", (attempt_id,)).fetchone()
        if not att_row:
            raise HTTPException(status_code=404, detail="作答记录不存在")
        q_row = conn.execute(
            "SELECT * FROM questions WHERE id = ?", (att_row["question_id"],)
        ).fetchone()
        if not q_row:
            raise HTTPException(status_code=404, detail="关联题目不存在")
        att = row_to_attempt(att_row)
        q = row_to_question(q_row)

    try:
        turn = appeal_regrade_submission(
            q,
            att,
            user_explanation=explanation,
            model_override=payload.model_override,
            fast_mode_override=payload.fast_mode_override,
        )
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"复核请求失败：{e}")

    fb = att["ai_feedback"] or {}
    history = fb.get("appeal_history") or []
    history.append(turn)
    fb["appeal_history"] = history

    with get_conn() as conn:
        conn.execute(
            "UPDATE attempts SET ai_feedback_json = ? WHERE id = ?",
            (json.dumps(fb, ensure_ascii=False), attempt_id),
        )
        updated = conn.execute("SELECT * FROM attempts WHERE id = ?", (attempt_id,)).fetchone()
        return {"turn": turn, "attempt": row_to_attempt(updated)}


@app.post("/api/attempts/{attempt_id}/apply-appeal")
def apply_appeal_result(attempt_id: int, payload: ApplyAppealReq):
    with get_conn() as conn:
        att_row = conn.execute("SELECT * FROM attempts WHERE id = ?", (attempt_id,)).fetchone()
        if not att_row:
            raise HTTPException(status_code=404, detail="作答记录不存在")
        fb = json.loads(att_row["ai_feedback_json"] or "{}")
        history = fb.get("appeal_history") or []
        if not history:
            raise HTTPException(status_code=400, detail="当前没有可采纳的复核结果")
        try:
            turn = history[payload.turn_index]
        except IndexError:
            raise HTTPException(status_code=400, detail="复核轮次不存在")

        new_score = max(0.0, min(100.0, float(turn.get("suggested_score", att_row["score"] or 0))))
        new_correct = bool(turn.get("suggested_is_correct", new_score >= 80))
        if turn.get("recognized_content"):
            fb["recognized_content"] = turn["recognized_content"]
        if turn.get("rubric_breakdown"):
            fb["rubric_breakdown"] = turn["rubric_breakdown"]
        if "mistakes" in turn:
            fb["mistakes"] = turn["mistakes"]
        if turn.get("feedback"):
            fb["feedback"] = turn["feedback"]
        fb["applied_appeal_at"] = now_iso()

        conn.execute(
            """
            UPDATE attempts
            SET is_correct = ?, score = ?, ai_feedback_json = ?, grading_source = 'ai_regraded'
            WHERE id = ?
            """,
            (
                1 if new_correct else 0,
                new_score,
                json.dumps(fb, ensure_ascii=False),
                attempt_id,
            ),
        )
        updated = conn.execute("SELECT * FROM attempts WHERE id = ?", (attempt_id,)).fetchone()
        return {"attempt": row_to_attempt(updated)}


# ---------------------------------------------------------------------------
# Import / Export (PDF, Word, JSON)
# ---------------------------------------------------------------------------

@app.get("/api/imports/existing-hashes")
def get_existing_prompt_hashes(bank_id: Optional[int] = Query(None)):
    with get_conn() as conn:
        if bank_id is not None:
            rows = conn.execute(
                "SELECT prompt FROM questions WHERE bank_id = ?", (bank_id,)
            ).fetchall()
        else:
            rows = conn.execute("SELECT prompt FROM questions").fetchall()
        hashes = sorted({_prompt_fingerprint(r["prompt"]) for r in rows if r["prompt"]})
        return {"hashes": hashes}


@app.post("/api/imports/inspect")
async def inspect_upload(file: UploadFile = File(...)):
    filename = file.filename or "upload"
    content = await file.read()
    if not content:
        raise HTTPException(status_code=400, detail="上传文件为空")
    if len(content) > MAX_UPLOAD_BYTES:
        raise HTTPException(
            status_code=413,
            detail=f"文件过大（上限 {MAX_UPLOAD_BYTES // (1024 * 1024)} MB），请拆分后再上传。",
        )

    saved = save_upload_file(filename, content)
    return _inspect_saved_file(saved, filename)


@app.get("/api/imports/default-folder")
def get_default_folder():
    """Return the sibling "题库" folder path so the UI can pre-fill it."""
    exists = DEFAULT_LIBRARY_DIR.is_dir()
    return {
        "path": str(DEFAULT_LIBRARY_DIR if exists else APP_ROOT),
        "default_path": str(DEFAULT_LIBRARY_DIR),
        "app_root": str(APP_ROOT),
        "exists": exists,
    }


@app.post("/api/imports/scan-folder")
def scan_local_folder(payload: ScanFolderReq):
    """
    Classify every PDF/Word/JSON file in a local folder using local text
    features and file names.  No AI model is called, so scanning costs zero
    tokens; only the files the user then chooses are sent to the model.
    """
    if payload.path and payload.path.strip():
        raw = Path(payload.path.strip()).expanduser()
        path = raw if raw.is_absolute() else (APP_ROOT / raw)
    else:
        path = DEFAULT_LIBRARY_DIR
    path = path.resolve()
    if not path.is_dir():
        raise HTTPException(status_code=400, detail=f"文件夹不存在或无法访问：{path}")
    try:
        result = scan_question_folder(path, recursive=payload.recursive)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"扫描文件夹失败：{e}")
    _SCANNED_ROOTS.add(path)
    return result


@app.post("/api/imports/register-local")
def register_local_file(payload: RegisterLocalReq):
    """
    Copy a file from a scanned local folder into the uploads folder and return
    the same inspection payload as /api/imports/inspect.  This lets the smart
    folder flow reuse the existing per-page AI parsing endpoints.
    """
    src = _resolve_scanned_local_file(payload.path)
    try:
        content = src.read_bytes()
    except OSError as e:
        raise HTTPException(status_code=400, detail=f"无法读取文件：{e}")
    saved = save_upload_file(src.name, content)
    return _inspect_saved_file(saved, src.name)


def _find_page_split_row(image: Image.Image, top: int, bottom: int) -> int:
    """Pick a horizontal split near the middle, preferring a blank row gap."""
    height = bottom - top
    if height < 200:
        return (top + bottom) // 2
    gray = image.convert("L").crop((0, top, image.width, bottom))
    # Collapse each row to one value.  Light rows are whitespace between blocks.
    strip = gray.resize((1, height), Image.Resampling.BOX)
    values = list(strip.getdata())
    gaps: list[tuple[int, int]] = []
    start: Optional[int] = None
    for i, value in enumerate(values):
        white = value >= 245
        if white and start is None:
            start = i
        elif not white and start is not None:
            gaps.append((start, i))
            start = None
    if start is not None:
        gaps.append((start, height))

    middle = height / 2
    candidates: list[tuple[int, float, int, int]] = []
    for a, b in gaps:
        gap_len = b - a
        center = (a + b) / 2
        if gap_len >= 4 and height * 0.2 <= center <= height * 0.8:
            candidates.append((gap_len, abs(center - middle), a, b))
    if candidates:
        _, _, a, b = max(candidates, key=lambda item: (item[0], -item[1]))
        return top + (a + b) // 2

    # No clean white gap: split at the lightest row in the central area.
    lo = int(height * 0.2)
    hi = max(lo + 1, int(height * 0.8))
    best = min(range(lo, hi), key=lambda i: values[i])
    return top + best


def _crop_image_bytes(image: Image.Image, y0: int, y1: int) -> bytes:
    buf = io.BytesIO()
    image.crop((0, y0, image.width, y1)).save(buf, format="PNG")
    return buf.getvalue()


@app.post("/api/imports/parse-page")
def parse_pdf_page(payload: ParsePageReq):
    pdf_path = _safe_upload_path(payload.file_token)
    try:
        png_bytes = render_pdf_page(pdf_path, payload.page_number - 1, zoom=payload.zoom)
        page_count = get_pdf_page_count(pdf_path)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"第 {payload.page_number} 页解析失败：{e}")

    context_candidates = sorted(
        {
            int(pno)
            for pno in payload.context_pages
            if 1 <= int(pno) <= page_count and int(pno) != payload.page_number
        }
    )
    context_numbers = [
        pno for pno in context_candidates if pno < payload.page_number
    ][-1:] + [pno for pno in context_candidates if pno > payload.page_number][:2]
    context_images: list[tuple[int, bytes]] = []
    try:
        for pno in context_numbers:
            context_images.append(
                (pno, render_pdf_page(pdf_path, pno - 1, zoom=payload.zoom))
            )
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"读取后续上下文页失败：{e}")

    page_image = Image.open(io.BytesIO(png_bytes)).convert("RGB")
    page_height = page_image.height

    def parse_vision_region(y0: int, y1: int, depth: int) -> list[dict[str, Any]]:
        full_page = y0 == 0 and y1 == page_height
        region_bytes = png_bytes if full_page else _crop_image_bytes(page_image, y0, y1)
        part_note = (
            ""
            if full_page
            else (
                f"（本图是第 {payload.page_number} 页的一部分，只提取起始于本图的题目，"
                "本页其他部分会单独解析；不要猜测图外内容）"
            )
        )
        try:
            if full_page and not context_images:
                items = parse_page_image_to_questions(
                    region_bytes,
                    default_subject=payload.default_subject,
                    page_number=payload.page_number,
                    strict_mode=payload.strict_mode,
                )
            else:
                items = parse_page_with_context_to_questions(
                    region_bytes,
                    page_number=payload.page_number,
                    context_pages=context_images,
                    default_subject=payload.default_subject,
                    strict_mode=payload.strict_mode,
                    part_note=part_note,
                )
        except ModelOutputTooLong:
            if depth >= 4 or y1 - y0 < 300:
                raise
            split = _find_page_split_row(page_image, y0, y1)
            if split <= y0 or split >= y1:
                split = (y0 + y1) // 2
            return parse_vision_region(y0, split, depth + 1) + parse_vision_region(
                split, y1, depth + 1
            )

        if not full_page:
            # The model's diagram coordinates are relative to the crop; map
            # them back to the full page so diagram cropping stays correct.
            for item in items:
                raw_diagram_page = item.get("diagram_page")
                try:
                    diagram_page = (
                        int(raw_diagram_page)
                        if raw_diagram_page is not None
                        else payload.page_number
                    )
                except (TypeError, ValueError):
                    diagram_page = payload.page_number
                bbox = item.get("diagram_bbox")
                if (
                    diagram_page == payload.page_number
                    and isinstance(bbox, list)
                    and len(bbox) == 4
                ):
                    try:
                        ymin = (
                            y0 + (float(bbox[0]) / 1000.0) * (y1 - y0)
                        ) / page_height * 1000.0
                        ymax = (
                            y0 + (float(bbox[2]) / 1000.0) * (y1 - y0)
                        ) / page_height * 1000.0
                        item["diagram_bbox"] = [ymin, bbox[1], ymax, bbox[3]]
                    except (TypeError, ValueError, IndexError):
                        pass
        return items

    try:
        raw_items = parse_vision_region(0, page_height, 0)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"第 {payload.page_number} 页解析失败：{e}")

    page_images = {payload.page_number: png_bytes, **{pno: b for pno, b in context_images}}
    normalized = []
    for item in raw_items:
        if context_images:
            raw_page = item.get("page_number")
            try:
                raw_page_int = int(raw_page) if raw_page is not None else 0
            except (TypeError, ValueError):
                raw_page_int = 0
            # A question that starts on a context page will be extracted when
            # that page is processed; never duplicate it here.
            if raw_page_int and raw_page_int != payload.page_number:
                continue

        bbox = item.get("diagram_bbox")
        diagram_page = payload.page_number
        if context_images:
            try:
                candidate_page = int(item.get("diagram_page") or 0)
            except (TypeError, ValueError):
                candidate_page = 0
            if candidate_page in page_images:
                diagram_page = candidate_page
        diagram_source = page_images.get(diagram_page, png_bytes)
        image_path = (
            crop_normalized_bbox(diagram_source, bbox)
            if isinstance(bbox, list)
            else None
        )
        qtype = str(item.get("qtype", "short")).strip().lower()
        if qtype not in QUESTION_TYPES:
            qtype = "short"
        source_quote, warnings, tags = _strict_import_meta(item, payload.strict_mode)
        normalized_item = {
            "qtype": qtype,
            "subject": str(item.get("subject") or payload.default_subject).strip(),
            "chapter": str(item.get("chapter") or "").strip(),
            "difficulty": int(item.get("difficulty") or 2),
            "prompt": str(item.get("prompt") or "").strip(),
            "options": item.get("options") if isinstance(item.get("options"), list) else [],
            "answer": str(item.get("answer") or "").strip(),
            "analysis": str(item.get("analysis") or "").strip(),
            "rubric": str(item.get("rubric") or "").strip(),
            "image_path": image_path or "",
            "tags": tags,
            "source_quote": source_quote,
            "warnings": warnings,
            "page_number": payload.page_number,
        }
        normalize_judgment_question(normalized_item)
        normalize_multi_select_question(normalized_item)
        normalized.append(normalized_item)
    return {
        "page_number": payload.page_number,
        "context_pages": context_numbers,
        "questions": normalized,
    }


@app.post("/api/imports/detect-exam-structure")
def detect_exam_structure(payload: DetectExamStructureReq):
    """Zero-token local text-layer detection of mirrored exam/answer sections."""
    pdf_path = _safe_upload_path(payload.file_token)
    try:
        page_count = get_pdf_page_count(pdf_path)
        s = max(1, min(payload.start_page, page_count))
        e = min(page_count, payload.end_page or page_count)
        if e < s:
            e = s
        page_texts = extract_pdf_pages_text(pdf_path, s, e)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"检测试卷结构失败：{e}")

    if not any((t or "").strip() for _, t in page_texts):
        return {
            "has_exam_pairs": False,
            "page_count": page_count,
            "has_text_layer": False,
            "sets": [],
            "question_start": None,
            "question_end": None,
            "answer_start": None,
            "answer_end": None,
            "note": "未检测到文本层（可能是扫描版 PDF），请手动指定题目页范围与答案页范围。",
        }

    result = extract_exam_sets_with_pages(page_texts)
    result["page_count"] = page_count
    result["has_text_layer"] = True
    if result["has_exam_pairs"]:
        result["note"] = (
            f"已自动识别 {len(result['sets'])} 套试卷："
            f"题目页 {result['question_start']}–{result['question_end']}，"
            f"参考答案页 {result['answer_start']}–{result['answer_end']}。"
        )
    else:
        result["note"] = "未检测到「试题（一）/参考答案（一）」成对标题，可手动指定题目页和答案页范围。"
    return result


@app.post("/api/imports/parse-pdf-text")
def parse_pdf_text(payload: ParsePdfTextReq):
    """Fast text-layer import (no page rendering / no vision tokens)."""
    pdf_path = _safe_upload_path(payload.file_token)
    try:
        page_texts = extract_pdf_pages_text(
            pdf_path, payload.start_page, payload.end_page or payload.start_page
        )
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"提取 PDF 文本失败：{e}")
    if not page_texts:
        raise HTTPException(status_code=400, detail="所选页码范围无效。")
    if not any((t or "").strip() for _, t in page_texts):
        raise HTTPException(
            status_code=400,
            detail="所选页没有可提取的文本层（可能是扫描版 PDF），请改用视觉解析。",
        )

    text = "\n".join(
        f"[第{page_no}页]\n{t}" for page_no, t in page_texts if (t or "").strip()
    )
    try:
        raw_items, meta = parse_pdf_text_to_questions(
            text,
            default_subject=payload.default_subject,
            strict_mode=payload.strict_mode,
        )
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"快速文本解析失败：{e}")

    normalized = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        qtype = str(item.get("qtype", "short")).strip().lower()
        if qtype not in QUESTION_TYPES:
            qtype = "short"
        page_number = item.get("page_number")
        try:
            page_number = int(page_number) if page_number is not None else None
        except (TypeError, ValueError):
            page_number = None
        source_quote, warnings, tags = _strict_import_meta(item, payload.strict_mode)
        normalized_item = {
            "qtype": qtype,
            "subject": str(item.get("subject") or payload.default_subject).strip(),
            "chapter": str(item.get("chapter") or "").strip(),
            "difficulty": int(item.get("difficulty") or 2),
            "prompt": str(item.get("prompt") or "").strip(),
            "options": item.get("options") if isinstance(item.get("options"), list) else [],
            "answer": str(item.get("answer") or "").strip(),
            "analysis": str(item.get("analysis") or "").strip(),
            "rubric": str(item.get("rubric") or "").strip(),
            "image_path": str(item.get("image_path") or "").strip(),
            "tags": tags,
            "source_quote": source_quote,
            "warnings": warnings,
            "page_number": page_number if page_number and page_number > 0 else None,
        }
        normalize_judgment_question(normalized_item)
        normalize_multi_select_question(normalized_item)
        normalized.append(normalized_item)
    return {
        "questions": normalized,
        "mode": meta.get("mode", "text_chunks"),
        "set_count": meta.get("set_count", 0),
        "matched_sets": meta.get("matched_sets", 0),
        "chunk_count": meta.get("chunk_count", 0),
        "total_chars": len(text),
    }


@app.post("/api/imports/parse-docx")
def parse_docx(payload: ParseDocxReq):
    docx_path = _safe_upload_path(payload.file_token)
    try:
        blocks = extract_docx_blocks(docx_path)
        raw_items, chunk_count = parse_docx_text_to_questions(
            blocks["text"],
            blocks["images"],
            default_subject=payload.default_subject,
            strict_mode=payload.strict_mode,
        )
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Word 文档解析失败：{e}")

    normalized = []
    for item in raw_items:
        qtype = str(item.get("qtype", "short")).strip().lower()
        if qtype not in QUESTION_TYPES:
            qtype = "short"
        source_quote, warnings, tags = _strict_import_meta(item, payload.strict_mode)
        normalized_item = {
            "qtype": qtype,
            "subject": str(item.get("subject") or payload.default_subject).strip(),
            "chapter": str(item.get("chapter") or "").strip(),
            "difficulty": int(item.get("difficulty") or 2),
            "prompt": str(item.get("prompt") or "").strip(),
            "options": item.get("options") if isinstance(item.get("options"), list) else [],
            "answer": str(item.get("answer") or "").strip(),
            "analysis": str(item.get("analysis") or "").strip(),
            "rubric": str(item.get("rubric") or "").strip(),
            "image_path": str(item.get("image_path") or "").strip(),
            "tags": tags,
            "source_quote": source_quote,
            "warnings": warnings,
        }
        normalize_judgment_question(normalized_item)
        normalize_multi_select_question(normalized_item)
        normalized.append(normalized_item)
    return {
        "questions": normalized,
        "chunk_count": chunk_count,
        "total_chars": len(blocks["text"]),
    }


def _normalize_import_drafts(
    raw_items: list[dict[str, Any]],
    default_subject: str,
    strict_mode: bool,
    source_file: str = "",
) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for item in raw_items:
        if not isinstance(item, dict):
            continue
        qtype = str(item.get("qtype", "short")).strip().lower()
        if qtype not in QUESTION_TYPES:
            qtype = "short"
        page_number = item.get("page_number")
        try:
            page_number = int(page_number) if page_number is not None else None
        except (TypeError, ValueError):
            page_number = None
        source_quote, warnings, tags = _strict_import_meta(item, strict_mode)
        normalized_item = {
            "qtype": qtype,
            "subject": str(item.get("subject") or default_subject).strip(),
            "chapter": str(item.get("chapter") or "").strip(),
            "difficulty": int(item.get("difficulty") or 2),
            "prompt": str(item.get("prompt") or "").strip(),
            "options": item.get("options") if isinstance(item.get("options"), list) else [],
            "answer": str(item.get("answer") or "").strip(),
            "analysis": str(item.get("analysis") or "").strip(),
            "rubric": str(item.get("rubric") or "").strip(),
            "image_path": str(item.get("image_path") or "").strip(),
            "tags": tags,
            "source_quote": source_quote,
            "warnings": warnings,
            "page_number": page_number if page_number and page_number > 0 else None,
        }
        if source_file:
            normalized_item["source_file"] = source_file
        normalize_judgment_question(normalized_item)
        normalize_multi_select_question(normalized_item)
        normalized.append(normalized_item)
    return normalized


def _with_source_file(
    questions: list[dict[str, Any]], source_file: str
) -> list[dict[str, Any]]:
    if not source_file:
        return questions
    return [{**question, "source_file": source_file} for question in questions]


class ImportJob:
    def __init__(self, job_id: str, tasks: list[ImportJobTask]):
        self.id = job_id
        self.tasks = tasks
        self.condition = threading.Condition()
        self.status = "queued"
        self.pause_requested = False
        self.cancel_requested = False
        self.current = ""
        self.done = 0
        self.total = 0
        self.questions: list[dict[str, Any]] = []
        self.error = ""
        self.created_at = now_iso()
        self.updated_at = self.created_at

    def _touch(self) -> None:
        self.updated_at = now_iso()

    def snapshot(self, question_offset: int = 0) -> dict[str, Any]:
        with self.condition:
            question_count = len(self.questions)
            offset = max(0, min(question_offset, question_count))
            return {
                "id": self.id,
                "status": self.status,
                "pause_requested": self.pause_requested,
                "cancel_requested": self.cancel_requested,
                "current": self.current,
                "done": self.done,
                "total": self.total,
                "question_count": question_count,
                "question_offset": offset,
                "questions": self.questions[offset:],
                "error": self.error,
                "created_at": self.created_at,
                "updated_at": self.updated_at,
            }

    def start(self) -> bool:
        with self.condition:
            if self.cancel_requested:
                self.status = "cancelled"
                self._touch()
                self.condition.notify_all()
                return False
            if self.pause_requested:
                self.status = "pausing"
            else:
                self.status = "running"
            self._touch()
            self.condition.notify_all()
            return True

    def request_pause(self) -> None:
        with self.condition:
            if self.status in ("queued", "running"):
                self.pause_requested = True
                self.status = "pausing"
                self._touch()
                self.condition.notify_all()

    def request_resume(self) -> None:
        with self.condition:
            if self.status in ("paused", "pausing"):
                self.pause_requested = False
                self.status = "running"
                self._touch()
                self.condition.notify_all()
            elif self.status == "running" and self.pause_requested:
                self.pause_requested = False
                self._touch()
                self.condition.notify_all()

    def request_cancel(self) -> None:
        with self.condition:
            if self.status in ("done", "failed", "cancelled"):
                return
            self.cancel_requested = True
            self.pause_requested = False
            if self.status in ("queued", "running", "pausing", "paused"):
                self.status = "cancelling"
            self._touch()
            self.condition.notify_all()

    def checkpoint(self, label: str) -> bool:
        with self.condition:
            self.current = label
            self._touch()
            self.condition.notify_all()
            while self.pause_requested and not self.cancel_requested:
                self.status = "paused"
                self._touch()
                self.condition.notify_all()
                self.condition.wait(timeout=1.0)
            if self.cancel_requested:
                self.status = "cancelled"
                self._touch()
                self.condition.notify_all()
                return False
            if self.status in ("paused", "pausing"):
                self.status = "running"
            self._touch()
            self.condition.notify_all()
            return True

    def add_total(self, amount: int) -> None:
        with self.condition:
            self.total += max(0, amount)
            self._touch()
            self.condition.notify_all()

    def add_questions(self, questions: list[dict[str, Any]]) -> None:
        if not questions:
            return
        with self.condition:
            self.questions.extend(questions)
            self._touch()
            self.condition.notify_all()

    def mark_unit_done(self) -> None:
        with self.condition:
            self.done += 1
            self._touch()
            self.condition.notify_all()

    def finish(self, status: str = "done", error: str = "") -> None:
        with self.condition:
            if self.cancel_requested and status in ("done", "failed"):
                self.status = "cancelled"
            else:
                self.status = status
            if error:
                self.error = error
            self._touch()
            self.condition.notify_all()


_IMPORT_JOBS: dict[str, ImportJob] = {}
_IMPORT_JOBS_LOCK = threading.Lock()


def _run_vision_exam_job_task(
    job: ImportJob,
    task: ImportJobTask,
    source_name: str,
) -> bool:
    """
    Execute a `pdf_vision_exam` task:
    - Uses local text layer to split mirrored exam/answer sets with exact page ranges.
    - Falls back cleanly to manual `(question_pages, answer_pages)` when no headings are detected.
    - Processes ONE exam set per job checkpoint so pause/resume/cancel work cleanly.
    """
    pdf_path = _safe_upload_path(task.file_token)
    page_count = get_pdf_page_count(pdf_path)
    q_start = max(1, min(task.start_page, page_count))
    q_end = min(page_count, task.end_page or page_count)
    if q_end < q_start:
        q_end = q_start

    has_manual_answer_range = (
        task.answer_start_page is not None and task.answer_start_page >= 1
    )
    a_start = (
        max(1, min(task.answer_start_page or 1, page_count))
        if has_manual_answer_range
        else None
    )
    a_end = (
        max(a_start, min(task.answer_end_page or page_count, page_count))
        if a_start is not None
        else None
    )

    q_filter = set(range(q_start, q_end + 1))
    a_filter = set(range(a_start, a_end + 1)) if a_start is not None and a_end is not None else None

    scan_lo = min(q_start, a_start) if a_start is not None else q_start
    scan_hi = max(q_end, a_end) if a_end is not None else q_end
    page_texts = extract_pdf_pages_text(pdf_path, scan_lo, scan_hi)
    page_text_by_no = {int(pno): str(text or "") for pno, text in page_texts}
    detected = extract_exam_sets_with_pages(
        page_texts,
        question_pages_filter=q_filter,
        answer_pages_filter=a_filter,
    )

    if detected["has_exam_pairs"] and detected["sets"]:
        units = detected["sets"]
    else:
        units = [
            {
                "label": f"{q_start}-{q_end}页",
                "paper_label": f"手动配对（题 {q_start}-{q_end} 页）",
                "question_pages": sorted(q_filter),
                "answer_pages": sorted(a_filter) if a_filter else [],
                "matched": bool(a_filter),
            }
        ]

    job.add_total(len(units))
    rendered_cache: dict[int, bytes] = {}

    def _get_page_png(pno: int) -> bytes:
        if pno not in rendered_cache:
            rendered_cache[pno] = render_pdf_page(pdf_path, pno - 1, zoom=task.zoom)
        return rendered_cache[pno]

    for idx, unit in enumerate(units, start=1):
        label = str(unit.get("label") or f"套{idx}")
        paper_label = str(unit.get("paper_label") or f"试卷（{label}）")
        q_pages = [int(p) for p in unit.get("question_pages") or [] if 1 <= int(p) <= page_count]
        a_pages = [int(p) for p in unit.get("answer_pages") or [] if 1 <= int(p) <= page_count]
        if not q_pages:
            job.mark_unit_done()
            continue

        q_desc = f"{q_pages[0]}-{q_pages[-1]}" if len(q_pages) > 1 else f"{q_pages[0]}"
        a_desc = (
            f"{a_pages[0]}-{a_pages[-1]}"
            if len(a_pages) > 1
            else (f"{a_pages[0]}" if a_pages else "无")
        )
        if not job.checkpoint(
            f"{source_name} 第 {idx}/{len(units)} 套：{paper_label}（题 {q_desc} / 答 {a_desc}）"
        ):
            return False

        q_images = [(pno, _get_page_png(pno)) for pno in q_pages]
        a_images = [(pno, _get_page_png(pno)) for pno in a_pages]

        t0 = time.time()
        raw_items, meta = parse_exam_images_with_vision(
            label=label,
            paper_label=paper_label,
            question_page_images=q_images,
            answer_page_images=a_images,
            answer_page_texts=[(pno, page_text_by_no.get(pno, "")) for pno in a_pages],
            default_subject=task.default_subject,
            strict_mode=task.strict_mode,
        )
        elapsed = round(time.time() - t0, 1)

        page_png_map = {pno: png for pno, png in q_images}
        normalized_items: list[dict[str, Any]] = []
        for item in raw_items:
            if not isinstance(item, dict):
                continue
            qtype = str(item.get("qtype", "short")).strip().lower()
            if qtype not in QUESTION_TYPES:
                qtype = "short"

            try:
                pno = int(item.get("page_number") or 0)
            except (TypeError, ValueError):
                pno = 0
            if pno not in page_png_map:
                pno = q_pages[0]

            try:
                d_page = int(item.get("diagram_page") or 0)
            except (TypeError, ValueError):
                d_page = 0
            if d_page not in page_png_map:
                d_page = pno

            bbox = item.get("diagram_bbox")
            image_path = (
                crop_normalized_bbox(page_png_map[d_page], bbox)
                if isinstance(bbox, list) and d_page in page_png_map
                else None
            )

            source_quote, warnings, tags = _strict_import_meta(item, task.strict_mode)
            answer_text = str(item.get("answer") or "").strip()
            analysis_text = str(item.get("analysis") or "").strip()
            answer_matched = item.get("answer_matched")
            if a_pages:
                if answer_matched is False or not answer_text:
                    answer_matched = False
                    if UNMATCHED_ANSWER_WARNING not in warnings:
                        warnings.append(UNMATCHED_ANSWER_WARNING)
                    if "待核查" not in tags:
                        tags.append("待核查")
                else:
                    answer_matched = True
            else:
                answer_matched = False

            q_paper_label = str(item.get("paper_label") or paper_label).strip()
            if q_paper_label and q_paper_label not in tags:
                tags.append(q_paper_label)

            chapter_val = str(item.get("chapter") or "").strip()
            section_val = str(item.get("section") or "").strip()
            if not chapter_val and section_val:
                chapter_val = f"{q_paper_label} · {section_val}" if q_paper_label else section_val

            normalized_item = {
                "qtype": qtype,
                "subject": str(item.get("subject") or task.default_subject).strip(),
                "chapter": chapter_val,
                "difficulty": int(item.get("difficulty") or 2),
                "prompt": str(item.get("prompt") or "").strip(),
                "options": item.get("options") if isinstance(item.get("options"), list) else [],
                "answer": answer_text,
                "analysis": analysis_text,
                "rubric": str(item.get("rubric") or "").strip(),
                "image_path": image_path or "",
                "tags": tags,
                "source_quote": source_quote,
                "warnings": warnings,
                "page_number": pno,
                "paper_label": q_paper_label,
                "section": section_val,
                "question_number": str(item.get("question_number") or "").strip(),
                "answer_matched": answer_matched,
                "source_file": source_name,
                "source_token": task.file_token,
                "source_answer_pages": ",".join(str(p) for p in a_pages),
            }
            normalize_judgment_question(normalized_item)
            normalize_multi_select_question(normalized_item)
            normalized_items.append(normalized_item)

        job.add_questions(normalized_items)
        job.mark_unit_done()
        if len(rendered_cache) > 16:
            keep = set(q_pages[-2:] + a_pages[-2:])
            rendered_cache = {k: v for k, v in rendered_cache.items() if k in keep}
        _ = (elapsed, meta)

    return True


def _run_import_job(job: ImportJob) -> None:
    try:
        if not job.start():
            return
        if not job.checkpoint("准备解析..."):
            return
        for task in job.tasks:
            source_name = task.source_name or task.file_token
            if task.kind == "pdf_vision":
                pdf_path = _safe_upload_path(task.file_token)
                page_count = get_pdf_page_count(pdf_path)
                start = max(1, min(task.start_page, page_count))
                end = min(page_count, task.end_page or page_count)
                if end < start:
                    end = start
                job.add_total(end - start + 1)
                for page_number in range(start, end + 1):
                    if not job.checkpoint(
                        f"{source_name} 第 {page_number}/{end} 页"
                    ):
                        return
                    context_pages: list[int] = []
                    if page_number > start:
                        context_pages.append(page_number - 1)
                    for delta in (1, 2):
                        if page_number + delta <= end:
                            context_pages.append(page_number + delta)
                    result = parse_pdf_page(
                        ParsePageReq(
                            file_token=task.file_token,
                            page_number=page_number,
                            default_subject=task.default_subject,
                            strict_mode=task.strict_mode,
                            context_pages=context_pages,
                        )
                    )
                    vision_questions = _with_source_file(
                        result.get("questions", []), source_name
                    )
                    for question in vision_questions:
                        question["source_token"] = task.file_token
                    job.add_questions(vision_questions)
                    job.mark_unit_done()
            elif task.kind == "pdf_vision_review":
                job.add_total(1)
                target_id = task.target_id or (
                    f"{task.file_token}:{task.start_page}:"
                    f"{task.target_section}:{task.target_question_number}"
                )
                label = (
                    f"{source_name} AI复查 "
                    f"{task.target_paper_label or ''} "
                    f"{task.target_section or ''} "
                    f"#{task.target_question_number or ''}"
                ).strip()
                if not job.checkpoint(label):
                    return
                try:
                    pdf_path = _safe_upload_path(task.file_token)
                    page_count = get_pdf_page_count(pdf_path)
                    target_page = max(1, min(task.start_page, page_count))
                    before = max(0, int(task.context_before or 0))
                    after = max(0, int(task.context_after or 0))
                    first_page = max(1, target_page - before)
                    last_page = min(page_count, target_page + after)
                    page_images = [
                        (page_number, render_pdf_page(pdf_path, page_number - 1, zoom=task.zoom))
                        for page_number in range(first_page, last_page + 1)
                    ]
                    answer_page_images = []
                    for answer_page in task.target_answer_pages:
                        if not (1 <= answer_page <= page_count):
                            continue
                        answer_page_images.append(
                            (
                                answer_page,
                                render_pdf_page(
                                    pdf_path, answer_page - 1, zoom=task.zoom
                                ),
                            )
                        )
                    suggestion = review_question_with_context(
                        target_id=target_id,
                        target_paper_label=task.target_paper_label,
                        target_section=task.target_section,
                        target_question_number=task.target_question_number,
                        target_prompt=task.target_prompt,
                        target_qtype=task.target_qtype,
                        target_options=task.target_options,
                        target_answer=task.target_answer,
                        target_analysis=task.target_analysis,
                        page_images=page_images,
                        answer_page_images=answer_page_images,
                        target_page=target_page,
                        default_subject=task.default_subject,
                        strict_mode=task.strict_mode,
                    )
                    if suggestion.get("answer_matched"):
                        answer_info = {
                            "qtype": suggestion.get("qtype") or task.target_qtype,
                            "options": suggestion.get("options") or task.target_options,
                            "answer": suggestion.get("answer") or "",
                        }
                        normalize_judgment_question(answer_info)
                        normalize_multi_select_question(answer_info)
                        suggestion["qtype"] = answer_info.get("qtype")
                        suggestion["options"] = answer_info.get("options") or []
                        suggestion["answer"] = answer_info.get("answer") or ""
                    suggestion["target_id"] = target_id
                    job.add_questions([suggestion])
                except Exception as e:
                    job.add_questions(
                        [
                            {
                                "target_id": target_id,
                                "review_error": str(e),
                                "warnings": [],
                            }
                        ]
                    )
                job.mark_unit_done()
            elif task.kind == "pdf_text":
                pdf_path = _safe_upload_path(task.file_token)
                page_texts = extract_pdf_pages_text(
                    pdf_path,
                    task.start_page,
                    task.end_page or task.start_page,
                )
                if not page_texts:
                    raise ValueError("所选页码范围无效。")
                if not any((t or "").strip() for _, t in page_texts):
                    raise ValueError(
                        "所选页没有可提取的文本层（可能是扫描版 PDF），请改用视觉解析。"
                    )
                text = "\n".join(
                    f"[第{page_no}页]\n{t}"
                    for page_no, t in page_texts
                    if (t or "").strip()
                )
                units = prepare_pdf_text_parse_units(text)
                if not units:
                    raise ValueError("没有可解析的文本内容。")
                job.add_total(len(units))
                for index, unit in enumerate(units, start=1):
                    unit_label = str(unit.get("label") or "")
                    label = (
                        f"{source_name} 第 {index}/{len(units)} 单元"
                        + (f"：{unit_label}" if unit_label else "")
                    )
                    if not job.checkpoint(label):
                        return
                    raw_items = parse_pdf_text_parse_unit(
                        unit,
                        task.default_subject,
                        strict_mode=task.strict_mode,
                    )
                    job.add_questions(
                        _normalize_import_drafts(
                            raw_items,
                            task.default_subject,
                            task.strict_mode,
                            source_file=source_name,
                        )
                    )
                    job.mark_unit_done()
            elif task.kind == "pdf_vision_exam":
                if not _run_vision_exam_job_task(job, task, source_name):
                    return
            elif task.kind == "docx":
                job.add_total(1)
                if not job.checkpoint(f"{source_name} Word 文档"):
                    return
                result = parse_docx(
                    ParseDocxReq(
                        file_token=task.file_token,
                        default_subject=task.default_subject,
                        strict_mode=task.strict_mode,
                    )
                )
                job.add_questions(
                    _with_source_file(result.get("questions", []), source_name)
                )
                job.mark_unit_done()
            else:
                raise ValueError(f"不支持的导入任务类型：{task.kind}")

        if not job.checkpoint("即将完成"):
            return
        job.finish("done")
    except HTTPException as e:
        job.finish("failed", str(e.detail))
    except Exception as e:
        job.finish("failed", str(e))


def _get_import_job(job_id: str) -> ImportJob:
    with _IMPORT_JOBS_LOCK:
        job = _IMPORT_JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="导入任务不存在。")
    return job


@app.post("/api/imports/jobs")
def start_import_job(payload: ImportJobReq):
    if not payload.tasks:
        raise HTTPException(status_code=400, detail="没有可执行的导入任务。")
    allowed = {"pdf_vision", "pdf_text", "docx", "pdf_vision_exam", "pdf_vision_review"}
    for task in payload.tasks:
        if task.kind not in allowed:
            raise HTTPException(
                status_code=400, detail=f"不支持的导入任务类型：{task.kind}"
            )
        _safe_upload_path(task.file_token)
    job_id = uuid.uuid4().hex
    job = ImportJob(job_id, list(payload.tasks))
    with _IMPORT_JOBS_LOCK:
        _IMPORT_JOBS[job_id] = job
    threading.Thread(target=_run_import_job, args=(job,), daemon=True).start()
    return job.snapshot()


@app.get("/api/imports/jobs/{job_id}")
def get_import_job(job_id: str, since: int = Query(0, ge=0)):
    return _get_import_job(job_id).snapshot(question_offset=since)


@app.post("/api/imports/jobs/{job_id}/pause")
def pause_import_job(job_id: str):
    job = _get_import_job(job_id)
    job.request_pause()
    return job.snapshot()


@app.post("/api/imports/jobs/{job_id}/resume")
def resume_import_job(job_id: str):
    job = _get_import_job(job_id)
    job.request_resume()
    return job.snapshot()


@app.post("/api/imports/jobs/{job_id}/cancel")
def cancel_import_job(job_id: str):
    job = _get_import_job(job_id)
    job.request_cancel()
    return job.snapshot()


@app.post("/api/imports/commit")
def commit_import(payload: CommitImportReq):
    if not payload.questions:
        raise HTTPException(status_code=400, detail="没有可导入的题目")
    ts = now_iso()
    inserted = 0
    skipped = 0
    updated_answers = 0
    with get_conn() as conn:
        bank = conn.execute("SELECT id FROM banks WHERE id = ?", (payload.bank_id,)).fetchone()
        if not bank:
            raise HTTPException(status_code=404, detail="目标题库不存在")
        existing_by_prompt: dict[str, dict[str, Any]] = {}
        if payload.skip_duplicates or payload.update_existing_answers:
            rows = conn.execute(
                """
                SELECT id, prompt, answer, answer_source, analysis, rubric,
                       source_file, source_token, source_page, source_paper_label,
                       source_section, source_question_number, source_answer_pages
                FROM questions WHERE bank_id = ?
                """,
                (payload.bank_id,),
            ).fetchall()
            for row in rows:
                if not row["prompt"]:
                    continue
                existing_by_prompt[_prompt_fingerprint(row["prompt"])] = {
                    "id": row["id"],
                    "answer": row["answer"] or "",
                    "answer_source": row["answer_source"] or "manual",
                    "analysis": row["analysis"] or "",
                    "rubric": row["rubric"] or "",
                    "source_file": row["source_file"] or "",
                    "source_token": row["source_token"] or "",
                    "source_page": row["source_page"] or 0,
                    "source_paper_label": row["source_paper_label"] or "",
                    "source_section": row["source_section"] or "",
                    "source_question_number": row["source_question_number"] or "",
                    "source_answer_pages": row["source_answer_pages"] or "",
                }

        for item in payload.questions:
            prompt = str(item.get("prompt") or "").strip()
            if not prompt:
                continue
            fp = _prompt_fingerprint(prompt)
            qtype = str(item.get("qtype") or "short").strip().lower()
            if qtype not in QUESTION_TYPES:
                qtype = "short"
            options = item.get("options") if isinstance(item.get("options"), list) else []
            answer = str(item.get("answer") or "").strip()
            judgment_item = {"qtype": qtype, "options": options, "answer": answer}
            normalize_judgment_question(judgment_item)
            normalize_multi_select_question(judgment_item)
            qtype = judgment_item["qtype"]
            options = judgment_item.get("options") or []
            answer = judgment_item.get("answer") or ""
            incoming_analysis = str(item.get("analysis") or "").strip()
            incoming_rubric = str(item.get("rubric") or "").strip()
            try:
                incoming_source_page = int(item.get("page_number") or 0)
            except (TypeError, ValueError):
                incoming_source_page = 0
            raw_answer_pages = item.get("source_answer_pages")
            if isinstance(raw_answer_pages, list):
                incoming_answer_pages = ",".join(
                    str(p) for p in raw_answer_pages if str(p).strip()
                )
            else:
                incoming_answer_pages = str(raw_answer_pages or "").strip()
            incoming_source = {
                "source_file": str(
                    item.get("source_file") or payload.source_file or ""
                ).strip(),
                "source_token": str(item.get("source_token") or "").strip(),
                "source_page": incoming_source_page,
                "source_paper_label": str(
                    item.get("paper_label") or item.get("source_paper_label") or ""
                ).strip(),
                "source_section": str(item.get("section") or "").strip(),
                "source_question_number": str(
                    item.get("question_number") or item.get("source_question_number") or ""
                ).strip(),
                "source_answer_pages": incoming_answer_pages,
            }

            existing = existing_by_prompt.get(fp)
            if existing is not None:
                source_patch = {
                    key: value
                    for key, value in incoming_source.items()
                    if value and not existing.get(key)
                }
                if source_patch:
                    set_clause = ", ".join(f"{key} = ?" for key in source_patch)
                    conn.execute(
                        f"UPDATE questions SET {set_clause}, updated_at = ? WHERE id = ?",
                        (*source_patch.values(), ts, existing["id"]),
                    )
                    existing.update(source_patch)
                if payload.update_existing_answers:
                    existing_answer = str(existing.get("answer") or "").strip()
                    existing_analysis = str(existing.get("analysis") or "").strip()
                    existing_rubric = str(existing.get("rubric") or "").strip()
                    new_answer = existing_answer or answer
                    new_analysis = existing_analysis or incoming_analysis
                    new_rubric = existing_rubric or incoming_rubric
                    if (
                        new_answer != existing_answer
                        or new_analysis != existing_analysis
                        or new_rubric != existing_rubric
                    ):
                        answer_source = (
                            str(item.get("answer_source") or "manual").strip()
                            if not existing_answer and answer
                            else str(existing.get("answer_source") or "manual")
                        )
                        conn.execute(
                            """
                            UPDATE questions
                            SET answer = ?, answer_source = ?, analysis = ?, rubric = ?, updated_at = ?
                            WHERE id = ?
                            """,
                            (
                                new_answer,
                                answer_source,
                                new_analysis,
                                new_rubric,
                                ts,
                                existing["id"],
                            ),
                        )
                        updated_answers += 1
                        existing.update(
                            {
                                "answer": new_answer,
                                "answer_source": answer_source,
                                "analysis": new_analysis,
                                "rubric": new_rubric,
                            }
                        )
                    skipped += 1
                    continue
                if payload.skip_duplicates:
                    skipped += 1
                    continue

            _, _, tags = _strict_import_meta(item, False)
            cur = conn.execute(
                """
                INSERT INTO questions (
                    bank_id, qtype, subject, chapter, difficulty, prompt, options_json,
                    answer, answer_source, analysis, rubric, image_path, source_file,
                    source_token, source_page, source_paper_label, source_section,
                    source_question_number, source_answer_pages,
                    tags_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    payload.bank_id,
                    qtype,
                    str(item.get("subject") or "通用").strip(),
                    str(item.get("chapter") or "").strip(),
                    max(1, min(5, int(item.get("difficulty") or 2))),
                    prompt,
                    json.dumps(options, ensure_ascii=False),
                    answer,
                    str(item.get("answer_source") or "manual"),
                    str(item.get("analysis") or "").strip(),
                    str(item.get("rubric") or "").strip(),
                    str(item.get("image_path") or "").strip(),
                    str(item.get("source_file") or payload.source_file or "").strip(),
                    incoming_source["source_token"],
                    incoming_source["source_page"],
                    incoming_source["source_paper_label"],
                    incoming_source["source_section"],
                    incoming_source["source_question_number"],
                    incoming_source["source_answer_pages"],
                    json.dumps(tags, ensure_ascii=False),
                    ts,
                    ts,
                ),
            )
            inserted += 1
            existing_by_prompt[fp] = {
                "id": cur.lastrowid,
                "answer": answer,
                "answer_source": str(item.get("answer_source") or "manual"),
                "analysis": incoming_analysis,
                "rubric": incoming_rubric,
                **incoming_source,
            }
    return {
        "ok": True,
        "inserted": inserted,
        "skipped_duplicates": skipped,
        "updated_answers": updated_answers,
    }


@app.post("/api/imports/restore-zip")
def restore_zip_backup(payload: RestoreZipReq):
    zip_path = _safe_upload_path(payload.file_token)
    with zipfile.ZipFile(zip_path, "r") as zf:
        if "backup.json" not in zf.namelist():
            raise HTTPException(status_code=400, detail="备份包中缺少 backup.json")
        data = json.loads(zf.read("backup.json").decode("utf-8"))

        # Restore media files safely (no path traversal)
        media_restored = 0
        for name in zf.namelist():
            if not name.startswith("media/") or name.endswith("/"):
                continue
            rel = name[len("media/") :].lstrip("/\\")
            target = (MEDIA_DIR / rel).resolve()
            if not str(target).startswith(str(MEDIA_DIR.resolve())):
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            if not target.exists():
                target.write_bytes(zf.read(name))
                media_restored += 1

    ts = now_iso()
    bank_id_map: dict[int, int] = {}
    q_id_map: dict[int, int] = {}
    inserted_banks = 0
    inserted_q = 0
    inserted_att = 0

    with get_conn() as conn:
        for b in data.get("banks") or []:
            old_bid = b.get("id")
            cur = conn.execute(
                "INSERT INTO banks (name, subject, description, created_at) VALUES (?, ?, ?, ?)",
                (
                    str(b.get("name") or "恢复题库"),
                    str(b.get("subject") or "综合"),
                    str(b.get("description") or ""),
                    str(b.get("created_at") or ts),
                ),
            )
            if old_bid is not None:
                bank_id_map[int(old_bid)] = int(cur.lastrowid)
            inserted_banks += 1

        fallback_bank_id = next(iter(bank_id_map.values()), None)
        if fallback_bank_id is None:
            cur = conn.execute(
                "INSERT INTO banks (name, subject, description, created_at) VALUES (?, ?, ?, ?)",
                ("恢复题库", "综合", "", ts),
            )
            fallback_bank_id = int(cur.lastrowid)
            inserted_banks += 1

        for q in data.get("questions") or []:
            old_qid = q.get("id")
            new_bid = bank_id_map.get(int(q.get("bank_id") or -1), fallback_bank_id)
            cur = conn.execute(
                """
                INSERT INTO questions (
                    bank_id, qtype, subject, chapter, difficulty, prompt, options_json,
                    answer, answer_source, analysis, rubric, image_path, source_file,
                    tags_json, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    new_bid,
                    str(q.get("qtype") or "short"),
                    str(q.get("subject") or "通用"),
                    str(q.get("chapter") or ""),
                    max(1, min(5, int(q.get("difficulty") or 2))),
                    str(q.get("prompt") or ""),
                    json.dumps(q.get("options") or [], ensure_ascii=False),
                    str(q.get("answer") or ""),
                    str(q.get("answer_source") or "manual"),
                    str(q.get("analysis") or ""),
                    str(q.get("rubric") or ""),
                    str(q.get("image_path") or ""),
                    str(q.get("source_file") or "ZIP 备份恢复"),
                    json.dumps(q.get("tags") or [], ensure_ascii=False),
                    str(q.get("created_at") or ts),
                    str(q.get("updated_at") or ts),
                ),
            )
            if old_qid is not None:
                q_id_map[int(old_qid)] = int(cur.lastrowid)
            inserted_q += 1

        if payload.include_attempts:
            for a in data.get("attempts") or []:
                old_qid = a.get("question_id")
                if old_qid is None or int(old_qid) not in q_id_map:
                    continue
                new_qid = q_id_map[int(old_qid)]
                conn.execute(
                    """
                    INSERT INTO attempts (
                        question_id, user_answer_text, drawing_path, is_correct, score, max_score,
                        grading_source, ai_feedback_json, manual_override, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        new_qid,
                        str(a.get("user_answer_text") or ""),
                        str(a.get("drawing_path") or ""),
                        None if a.get("is_correct") is None else (1 if a["is_correct"] else 0),
                        a.get("score"),
                        float(a.get("max_score") or 100),
                        str(a.get("grading_source") or "local"),
                        json.dumps(a.get("ai_feedback") or {}, ensure_ascii=False),
                        1 if a.get("manual_override") else 0,
                        str(a.get("created_at") or ts),
                    ),
                )
                inserted_att += 1

    zip_path.unlink(missing_ok=True)
    return {
        "ok": True,
        "inserted_banks": inserted_banks,
        "inserted_questions": inserted_q,
        "inserted_attempts": inserted_att,
        "media_restored": media_restored,
    }


@app.get("/api/export")
def export_questions(
    bank_id: Optional[int] = Query(None),
    format: str = Query("json"),
):
    with get_conn() as conn:
        if bank_id is not None:
            banks = conn.execute("SELECT * FROM banks WHERE id = ?", (bank_id,)).fetchall()
            q_rows = conn.execute(
                "SELECT * FROM questions WHERE bank_id = ? ORDER BY id ASC", (bank_id,)
            ).fetchall()
        else:
            banks = conn.execute("SELECT * FROM banks ORDER BY id ASC").fetchall()
            q_rows = conn.execute("SELECT * FROM questions ORDER BY id ASC").fetchall()

        qids = [r["id"] for r in q_rows]
        a_rows = []
        if qids:
            ph = ",".join("?" for _ in qids)
            a_rows = conn.execute(
                f"SELECT * FROM attempts WHERE question_id IN ({ph}) ORDER BY id ASC", qids
            ).fetchall()

    banks_out = [
        {
            "id": b["id"],
            "name": b["name"],
            "subject": b["subject"],
            "description": b["description"],
            "created_at": b["created_at"],
        }
        for b in banks
    ]
    questions_out = [
        {
            "id": r["id"],
            "bank_id": r["bank_id"],
            "qtype": r["qtype"],
            "subject": r["subject"],
            "chapter": r["chapter"],
            "difficulty": r["difficulty"],
            "prompt": r["prompt"],
            "options": json.loads(r["options_json"] or "[]"),
            "answer": r["answer"],
            "answer_source": r["answer_source"],
            "analysis": r["analysis"],
            "rubric": r["rubric"],
            "image_path": r["image_path"],
            "source_file": r["source_file"],
            "tags": json.loads(r["tags_json"] or "[]"),
            "created_at": r["created_at"],
            "updated_at": r["updated_at"],
        }
        for r in q_rows
    ]
    attempts_out = [row_to_attempt(a) for a in a_rows]

    data = {
        "exported_at": now_iso(),
        "version": 2,
        "banks": banks_out,
        "questions": questions_out,
        "attempts": attempts_out,
    }

    if format.lower() == "zip":
        buf = io.BytesIO()
        media_urls = {q["image_path"] for q in questions_out if q.get("image_path")}
        media_urls.update(a["drawing_path"] for a in attempts_out if a.get("drawing_path"))
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("backup.json", json.dumps(data, ensure_ascii=False, indent=2))
            for url in sorted(media_urls):
                p = _resolve_media_path(url)
                if p and p.exists() and p.is_file():
                    arcname = "media/" + url[len("/media/") :].lstrip("/\\")
                    zf.write(p, arcname=arcname)
        buf.seek(0)
        return StreamingResponse(
            buf,
            media_type="application/zip",
            headers={"Content-Disposition": 'attachment; filename="quiz_studio_backup.zip"'},
        )

    return JSONResponse(
        content=data,
        headers={"Content-Disposition": 'attachment; filename="quiz_bank_export.json"'},
    )


# ---------------------------------------------------------------------------
# Built Frontend Static Serving (SPA fallback)
# ---------------------------------------------------------------------------

if FRONTEND_DIST.exists():
    assets_dir = FRONTEND_DIST / "assets"
    if assets_dir.exists():
        app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")

    @app.get("/{full_path:path}")
    def serve_spa(full_path: str):
        if full_path.startswith("api/") or full_path.startswith("media/"):
            raise HTTPException(status_code=404, detail="Not Found")
        target = (FRONTEND_DIST / full_path).resolve()
        if full_path and target.exists() and target.is_file() and str(target).startswith(str(FRONTEND_DIST.resolve())):
            return FileResponse(str(target))
        index_file = FRONTEND_DIST / "index.html"
        if index_file.exists():
            return FileResponse(str(index_file))
        raise HTTPException(status_code=404, detail="Frontend not built yet")
