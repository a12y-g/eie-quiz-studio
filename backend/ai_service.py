import base64
import json
import os
import re
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Optional

import httpx
from openai import OpenAI

from db import MEDIA_DIR, get_settings, now_iso
from doc_parser import chunk_text, resize_image_bytes
from question_normalizer import choice_letters, truth_value


JUDGMENT_JSON_RULE = (
    '判断题请输出 "qtype": "single"，"options" 固定为 ["A. 对", "B. 错"]，'
    '"answer" 填 "A"（对/√/正确）或 "B"（错/×/错误）；不要只写 √/×。'
)

CHOICE_TYPE_RULE = (
    '选择题必须区分单选和多选：只有一个正确选项输出 "qtype": "single"；'
    '有两个或以上正确选项（答案包含多个选项字母，如 "ABD"），'
    '或题干明确是多选题时，输出 "qtype": "multi"，"answer" 填多个连续字母'
    '（如 "ABD"）。不要把所有选择题都写成 single。'
)

STRICT_EXTRACTION_RULE = """【严格提取模式（必须遵守）】
1. 题干必须忠实于原文。允许把公式排版成 LaTeX，但不得改变系数、指数、符号、积分路径或条件；禁止改写、缩写、补全缺失条件。
2. 不得为了套用标准公式而自行添加或删除因子（例如 1/(2πi)）；原文没有的不要加，原文有的要保留。
3. 若题干缺少必要条件（如积分路径 C、变量范围、符号定义），不要猜测，在 warnings 中写明。
4. answer 和 analysis 只能来自原文的答案/解析区；如果原文没有答案区或没有对应答案，留空即可，禁止自行求解或编造，也不要仅因缺少答案而写 warning。
5. 每道题必须返回 source_quote：从原文中逐字摘录对应题干的关键片段，不能用改写后的题干代替。
6. 只有确有疑点才写 warnings；没有疑点时 warnings 必须是空数组 []，不要填写示例文字或泛泛的说明。"""

STRICT_SCHEMA_FIELDS = (
    ',\n      "source_quote": "原文中对应题目的关键片段（逐字摘录）",'
    '\n      "warnings": []'
)

CROSS_PAGE_TEXT_RULE = (
    "跨页/跨段题目规则：如果一道题从上一页/上一段延续到下一页/下一段"
    "（题干、选项或问题被分页/分段），只要本次输入中包含前后连续内容，"
    "就必须合并为同一道题，禁止按页/段截断或拆成两道题；"
    "page_number 填题干起始页，source_quote 可以跨页摘录。"
)

# qwen3-vl-flash supports up to 32K output tokens. The old 8K ceiling
# truncated dense pages in the middle of the JSON array.
VISION_MAX_TOKENS = 32768
TEXT_MAX_TOKENS = 32768


class ModelOutputTooLong(ValueError):
    """The model stopped because its completion budget was exhausted."""


def _strict_prompt_parts(strict_mode: bool) -> tuple[str, str]:
    """Return (extra JSON schema fields, extra prompt rules) for strict mode."""
    if not strict_mode:
        return "", ""
    return STRICT_SCHEMA_FIELDS, "\n" + STRICT_EXTRACTION_RULE


def _build_http_client(timeout: float) -> Optional[httpx.Client]:
    """
    Work around httpx failing on bracketed IPv6 entries like `[::1]` inside NO_PROXY.
    """
    no_proxy = os.environ.get("NO_PROXY") or os.environ.get("no_proxy") or ""
    if "[::1]" in no_proxy:
        os.environ["NO_PROXY"] = no_proxy.replace("[::1]", "::1")
        if "no_proxy" in os.environ:
            os.environ["no_proxy"] = os.environ["no_proxy"].replace("[::1]", "::1")
        return httpx.Client(timeout=timeout)
    return None


def _build_client() -> tuple[OpenAI, dict[str, str]]:
    settings = get_settings()
    api_key = settings.get("api_key", "").strip()
    if not api_key:
        raise ValueError("尚未配置阿里云百炼 API Key，请先在「API 设置」页面填写 API Key。")
    base_url = settings.get("base_url", "https://dashscope.aliyuncs.com/compatible-mode/v1").strip()
    timeout = float(settings.get("timeout_seconds", "90") or 90)
    http_client = _build_http_client(timeout)
    kwargs: dict[str, Any] = {"api_key": api_key, "base_url": base_url, "timeout": timeout}
    if http_client is not None:
        kwargs["http_client"] = http_client
    client = OpenAI(**kwargs)
    return client, settings


def _prefer_jpeg(settings: dict[str, str]) -> bool:
    return settings.get("image_format", "jpeg").strip().lower() != "png"


def _fast_mode_enabled(settings: dict[str, str], override: Optional[bool] = None) -> bool:
    if override is not None:
        return bool(override)
    return settings.get("fast_mode", "1").strip() not in ("0", "false", "False")


def _create_chat_completion(
    client: OpenAI,
    *,
    model: str,
    messages: list[dict[str, Any]],
    temperature: float = 0.1,
    max_tokens: Optional[int] = None,
    fast_mode: bool = False,
):
    """
    Wrapper around chat.completions.create that optionally passes
    `extra_body={"enable_thinking": False}` on Bailian models for faster responses,
    and automatically retries cleanly if the chosen model doesn't support that field.
    """
    kwargs: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": temperature,
    }
    if max_tokens is not None:
        kwargs["max_tokens"] = max_tokens

    if fast_mode:
        try:
            return client.chat.completions.create(
                **kwargs,
                extra_body={"enable_thinking": False},
            )
        except Exception as e:
            err = str(e).lower()
            if any(k in err for k in ("enable_thinking", "unknown", "unsupported", "invalid parameter", "extra_body")):
                return client.chat.completions.create(**kwargs)
            raise
    return client.chat.completions.create(**kwargs)


def _bytes_to_data_url(raw_bytes: bytes, max_side: int = 1200, prefer_jpeg: bool = True) -> str:
    fmt = "JPEG" if prefer_jpeg else "PNG"
    resized, mime = resize_image_bytes(raw_bytes, max_side=max_side, fmt=fmt)
    b64 = base64.b64encode(resized).decode("ascii")
    return f"data:{mime};base64,{b64}"


def _media_url_to_data_url(
    media_url: str,
    max_side: int = 1200,
    prefer_jpeg: bool = True,
) -> Optional[str]:
    if not media_url or not media_url.startswith("/media/"):
        return None
    rel = media_url[len("/media/") :].lstrip("/\\")
    path = (MEDIA_DIR / rel).resolve()
    if not str(path).startswith(str(MEDIA_DIR.resolve())) or not path.exists():
        return None
    if path.suffix.lower() == ".svg":
        return None
    return _bytes_to_data_url(path.read_bytes(), max_side=max_side, prefer_jpeg=prefer_jpeg)


def _extract_json_block(text: str) -> Any:
    """Robustly parse JSON from LLM output (handles markdown code fences)."""
    cleaned = text.strip()

    def _loads(candidate: str) -> Any:
        # Models sometimes forget to double a LaTeX command backslash:
        # "\frac" is technically valid JSON (\f = form feed) but corrupts the
        # formula.  Repair a conservative list of common commands first.
        latex_commands = (
            "frac", "dfrac", "tfrac", "sqrt", "left", "right", "begin", "end",
            "alpha", "beta", "gamma", "delta", "epsilon", "varepsilon", "theta",
            "lambda", "mu", "nu", "pi", "rho", "sigma", "tau", "phi", "varphi",
            "omega", "Omega", "Delta", "Gamma", "Theta", "Lambda", "Sigma",
            "Phi", "Psi", "sum", "prod", "int", "iint", "iiint", "oint", "infty",
            "lim", "to", "cdot", "times", "div", "pm", "mp", "leq", "geq", "neq",
            "approx", "equiv", "sim", "in", "notin", "subset", "cup", "cap",
            "forall", "exists", "partial", "nabla", "mathbf", "mathrm",
            "mathbb", "mathcal", "text", "overline", "underline", "vec", "hat",
            "dot", "tilde", "bar", "quad", "qquad", "ldots", "cdots", "because",
            "therefore", "sin", "cos", "tan", "log", "ln", "exp", "max", "min",
            "arg", "deg", "det", "Re", "Im", "hline", "binom", "cases", "array",
            "matrix", "pmatrix", "bmatrix", "vmatrix", "circ", "angle",
            "leqslant", "geqslant", "triangle", "longrightarrow", "leftarrow",
            "rightarrow", "Leftarrow", "Rightarrow", "leftrightarrow", "not",
            "sim", "propto", "oplus", "otimes", "perp", "parallel", "star",
            "underset", "overset", "underbrace", "overbrace", "uparrow",
            "downarrow", "updownarrow", "Uparrow", "Downarrow", "Updownarrow",
            "upsilon", "Upsilon", "big", "Big", "bigg", "Bigg", "bigl", "bigr",
            "Bigl", "Bigr", "boxed", "boldsymbol", "operatorname", "displaystyle",
            "textstyle", "scriptstyle", "limits", "nolimits", "stackrel",
            "substack", "textbf", "textrm", "textit", "texttt", "textsf",
            "textnormal",
        )
        latex_re = (
            r"(?<!\\)\\(?=(?:" + "|".join(re.escape(c) for c in latex_commands)
            + r")(?![A-Za-z]))"
        )
        repaired = re.sub(latex_re, r"\\\\", candidate)
        # Models sometimes emit LaTeX such as \{ or \_ inside a JSON string.
        # Those are invalid JSON escapes but easy to repair locally.
        repaired = re.sub(r'(?<!\\)\\(?!["\\/bfnrtu])', r"\\\\", repaired)
        # LaTeX commands starting with u (e.g. \underset) otherwise look like
        # a broken JSON unicode escape. Keep valid \uXXXX escapes intact.
        repaired = re.sub(
            r'(?<!\\)\\u(?![0-9a-fA-F]{4})', r"\\\\u", repaired
        )
        for source in (candidate, repaired):
            for strict in (True, False):
                try:
                    return json.loads(source, strict=strict)
                except (json.JSONDecodeError, ValueError):
                    continue
        raise ValueError

    candidates: list[str] = [cleaned]
    for m in re.finditer(r"```(?:json)?\s*([\s\S]*?)```", cleaned, re.IGNORECASE):
        candidates.append(m.group(1).strip())
    for open_ch, close_ch in (("{", "}"), ("[", "]")):
        start = cleaned.find(open_ch)
        end = cleaned.rfind(close_ch)
        if start != -1 and end != -1 and end > start:
            candidates.append(cleaned[start : end + 1])

    for candidate in dict.fromkeys(candidates):
        try:
            return _loads(candidate)
        except ValueError:
            continue
    raise ValueError(
        "模型返回的 JSON 无法解析"
        f"（共 {len(cleaned)} 字，尾部：{cleaned[-160:]}）。"
        f"原始返回前 400 字：\n{cleaned[:400]}"
    )


def list_available_models() -> list[str]:
    """Fetch live available model IDs from the configured OpenAI-compatible endpoint."""
    client, _ = _build_client()
    resp = client.models.list()
    ids = sorted({m.id for m in (resp.data or []) if getattr(m, "id", None)})
    return ids


def test_connection(model_override: Optional[str] = None) -> dict[str, Any]:
    client, settings = _build_client()
    model = (model_override or settings.get("grading_model") or "qwen3-vl-flash").strip()
    resp = _create_chat_completion(
        client,
        model=model,
        messages=[{"role": "user", "content": "请只回复：连接成功"}],
        max_tokens=30,
        temperature=0,
        fast_mode=True,
    )
    reply = (resp.choices[0].message.content or "").strip()
    return {"ok": True, "model": model, "base_url": settings["base_url"], "reply": reply}


def parse_page_image_to_questions(
    page_png_bytes: bytes,
    default_subject: str = "电路",
    page_number: int = 1,
    model_override: Optional[str] = None,
    strict_mode: bool = True,
) -> list[dict[str, Any]]:
    client, settings = _build_client()
    model = (model_override or settings.get("import_model") or "qwen3-vl-flash").strip()
    max_side = max(1400, int(settings.get("max_image_size", "1200") or 1200))
    data_url = _bytes_to_data_url(
        page_png_bytes, max_side=max_side, prefer_jpeg=_prefer_jpeg(settings)
    )

    system_prompt = (
        "你是电子信息工程专业（电路分析、模拟电子技术、数字电子技术、数据结构、信号与系统等）的题库数字化专家。"
        "请仔细识别图片中的每一道题目，准确保留下标、上标、希腊字母、复数、积分、矩阵、二极管/运放符号和代码缩进，"
        "所有数学公式使用 LaTeX（行内用 $...$，独立公式用 $$...$$），代码用 Markdown 代码块包裹。"
        "严格只输出合法 JSON 对象，不要附加任何解释性文字。"
    )

    strict_fields, strict_rules = _strict_prompt_parts(strict_mode)

    user_prompt = f"""这是试卷/题库的第 {page_number} 页，默认学科参考：{default_subject}。
请提取这一页上**所有完整或主要内容在本页的题目**，输出如下 JSON 格式：
{{
  "questions": [
    {{
      "qtype": "single | multi | fill | short | drawing",
      "subject": "电路 / 模电 / 数电 / 数据结构 / 其他",
      "chapter": "识别到的章节或知识点（可空）",
      "difficulty": 2,
      "prompt": "完整题干（不含选项，公式用 $...$，代码用 ```c ... ```）",
      "options": ["A. 选项内容", "B. 选项内容", "C. 选项内容", "D. 选项内容"],
      "answer": "标准答案（单选填单个字母如 A；多选填多个字母如 ABD；填空多空用 || 分隔；若原图无答案则留空字符串）",
      "analysis": "原图自带解析（若无则留空）",
      "rubric": "简答题/画图题的采分点提示（可留空）",
      "diagram_bbox": [ymin, xmin, ymax, xmax],
      "tags": ["标签1"]{strict_fields}
    }}
  ]
}}

要求：
1. `qtype` 判断规则：
   - 单选题 -> `single`
   - 多选题（两个或以上正确选项，或题干要求选出多个）-> `multi`，`answer` 填多个字母如 "ABD"
   - 判断题 -> `single`，`options` 固定为 ["A. 对", "B. 错"]，`answer` 填 A（对/√/正确）或 B（错/×/错误）
   - 填空题 -> `fill`
   - 要求“画出/绘制/作出电路图、等效电路、波形图、波特图、AVL树、哈夫曼树、最小生成树、流程图”的题 -> `drawing`
   - 简答、计算、分析、证明、代码编写题 -> `short`
2. 如果题目配有**电路图、波形图、树/图、表格截图**等图形，请给出紧贴该图（含标注文字）的归一化坐标 `diagram_bbox: [ymin, xmin, ymax, xmax]`（范围 0~1000）；无配图设 `null`。
3. 选项放在 `options` 数组中；非选择题 `options` 设为 `[]`。
4. 如果页面只是封面、目录、空白页或没有任何题目，返回 `{{"questions": []}}`。
5. `answer`、`analysis`、`rubric` 只有在图片中确实出现时才填写；如果原图没有答案或解析，请保持空字符串，**不要自行解题或补写解析**（后续需要时由单独功能生成）。
6. 不要在 JSON 前后添加任何解释文字。
{strict_rules}
"""

    resp = _create_chat_completion(
        client,
        model=model,
        messages=[
            {"role": "system", "content": system_prompt},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_prompt},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            },
        ],
        temperature=0.1,
        # Dense pages can contain far more than 8K tokens of question JSON.
        # The model supports up to 32K output, so keep enough room to finish
        # the whole JSON array instead of truncating it.
        max_tokens=VISION_MAX_TOKENS,
        fast_mode=_fast_mode_enabled(settings),
    )
    raw = resp.choices[0].message.content or "{}"
    finish_reason = getattr(resp.choices[0], "finish_reason", None)
    if finish_reason == "length":
        raise ModelOutputTooLong(
            "模型输出达到长度上限，JSON 被截断。请把解析页码拆小一些后重试。"
        )
    parsed = _extract_json_block(raw)
    if isinstance(parsed, dict):
        items = parsed.get("questions", [])
    elif isinstance(parsed, list):
        items = parsed
    else:
        items = []
    return items if isinstance(items, list) else []


def parse_page_with_context_to_questions(
    page_png_bytes: bytes,
    page_number: int,
    context_pages: list[tuple[int, bytes]],
    default_subject: str = "电路",
    model_override: Optional[str] = None,
    strict_mode: bool = True,
    part_note: str = "",
) -> list[dict[str, Any]]:
    """Extract questions starting on one page, using adjacent pages for context."""
    client, settings = _build_client()
    model = (model_override or settings.get("import_model") or "qwen3-vl-flash").strip()
    max_side = max(1400, int(settings.get("max_image_size", "1200") or 1200))
    current_url = _bytes_to_data_url(
        page_png_bytes, max_side=max_side, prefer_jpeg=_prefer_jpeg(settings)
    )
    context_data = [
        (
            int(pno),
            _bytes_to_data_url(
                png, max_side=max_side, prefer_jpeg=_prefer_jpeg(settings)
            ),
        )
        for pno, png in context_pages
        if int(pno) != int(page_number)
    ]
    previous_context = [(pno, url) for pno, url in context_data if pno < page_number]
    next_context = [(pno, url) for pno, url in context_data if pno > page_number]
    prev_label = "、".join(f"第 {pno} 页" for pno, _ in previous_context) or "无"
    next_label = "、".join(f"第 {pno} 页" for pno, _ in next_context) or "无"

    system_prompt = (
        "你是电子信息工程专业（电路分析、模拟电子技术、数字电子技术、数据结构、信号与系统等）的题库数字化专家。"
        "请仔细识别图片中的每一道题目，准确保留下标、上标、希腊字母、复数、积分、矩阵、二极管/运放符号和代码缩进，"
        "所有数学公式使用 LaTeX（行内用 $...$，独立公式用 $$...$$），代码用 Markdown 代码块包裹。"
        "严格只输出合法 JSON 对象，不要附加任何解释性文字。"
    )

    strict_fields, strict_rules = _strict_prompt_parts(strict_mode)

    user_prompt = f"""这是试卷/题库中连续的几页。当前要提取的是第 {page_number} 页{part_note}；上一页上下文：{prev_label}；后续上下文页：{next_label}。
请只提取**起始页为第 {page_number} 页**的题目，输出如下 JSON 格式：
{{
  "questions": [
    {{
      "qtype": "single | multi | fill | short | drawing",
      "subject": "电路 / 模电 / 数电 / 数据结构 / 其他",
      "chapter": "识别到的章节或知识点（可空）",
      "difficulty": 2,
      "prompt": "完整题干（不含选项，公式用 $...$，代码用 ```c ... ```）",
      "options": ["A. 选项内容", "B. 选项内容", "C. 选项内容", "D. 选项内容"],
      "answer": "标准答案（单选填单个字母如 A；多选填多个字母如 ABD；填空多空用 || 分隔；若原图无答案则留空字符串）",
      "analysis": "原图自带解析（若无则留空）",
      "rubric": "简答题/画图题的采分点提示（可留空）",
      "page_number": 0,
      "diagram_page": 0,
      "diagram_bbox": [ymin, xmin, ymax, xmax],
      "tags": ["标签1"]{strict_fields}
    }}
  ]
}}

要求：
1. `qtype` 判断规则：
   - 单选题 -> `single`
   - 多选题（两个或以上正确选项，或题干要求选出多个）-> `multi`，`answer` 填多个字母如 "ABD"
   - 判断题 -> `single`，`options` 固定为 ["A. 对", "B. 错"]，`answer` 填 A（对/√/正确）或 B（错/×/错误）
   - 填空题 -> `fill`
   - 要求“画出/绘制/作出电路图、等效电路、波形图、波特图、AVL树、哈夫曼树、最小生成树、流程图”的题 -> `drawing`
   - 简答、计算、分析、证明、代码编写题 -> `short`
2. `page_number` 必须填题目真正的起始页。只输出起始页为第 {page_number} 页的题目；不要输出起始于上一页或后续上下文页的题目，它们会由对应页处理。
3. 如果一道题从第 {page_number} 页开始并在后面的上下文页继续（题干、选项、问题或答案被分页），只要上下文页里有连续内容，必须合并成同一道题，禁止按页截断或拆成两道题。合并后的 `page_number` 填 {page_number}，`source_quote` 可以跨页摘录。
4. 如果本页开头是上一页题目的续写（结合上一页上下文可以确认上一页已经开始），不要把它另当新题提取；只提取起始于本页的题目。若题目其实起始于本页，则正常提取。
5. 有配图时，`diagram_page` 填配图所在页码（可以是上下文页），`diagram_bbox` 用紧贴该图的归一化坐标 [ymin, xmin, ymax, xmax]（范围 0~1000）；无配图时 `diagram_page` 为 null，`diagram_bbox` 为 null。
6. 选项放在 `options` 数组中；非选择题 `options` 设为 `[]`。
7. `answer`、`analysis`、`rubric` 只有在图片中确实出现时才填写；如果原图没有答案或解析，请保持空字符串，**不要自行解题或补写解析**（后续需要时由单独功能生成）。
8. 如果题目明显在提供的后续上下文页之后仍有续页，请在 warnings 中注明；不要猜测后面的内容。
9. 不要在 JSON 前后添加任何解释文字。
{strict_rules}
"""

    content: list[dict[str, Any]] = [{"type": "text", "text": user_prompt}]
    for pno, url in previous_context:
        content.append(
            {"type": "text", "text": f"【第 {pno} 页（上一页上下文，用于判断是否续写）】"}
        )
        content.append({"type": "image_url", "image_url": {"url": url}})
    content.append({"type": "text", "text": f"【第 {page_number} 页（当前提取页）】"})
    content.append({"type": "image_url", "image_url": {"url": current_url}})
    for pno, url in next_context:
        content.append(
            {"type": "text", "text": f"【第 {pno} 页（后续上下文，仅用于补全跨页题）】"}
        )
        content.append({"type": "image_url", "image_url": {"url": url}})

    resp = _create_chat_completion(
        client,
        model=model,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": content},
        ],
        temperature=0.1,
        max_tokens=VISION_MAX_TOKENS,
        fast_mode=_fast_mode_enabled(settings),
    )
    raw = resp.choices[0].message.content or "{}"
    finish_reason = getattr(resp.choices[0], "finish_reason", None)
    if finish_reason == "length":
        raise ModelOutputTooLong(
            "模型输出达到长度上限，JSON 被截断。请把解析页码拆小一些后重试。"
        )
    parsed = _extract_json_block(raw)
    if isinstance(parsed, dict):
        items = parsed.get("questions", [])
    elif isinstance(parsed, list):
        items = parsed
    else:
        items = []
    return items if isinstance(items, list) else []


def parse_docx_text_to_questions(
    text: str,
    image_urls: list[str],
    default_subject: str = "电路",
    model_override: Optional[str] = None,
    strict_mode: bool = True,
) -> tuple[list[dict[str, Any]], int]:
    """
    Parse arbitrarily long .docx text in chunks along paragraph boundaries so
    no questions are silently dropped by truncation.
    Returns (questions, chunk_count).
    """
    client, settings = _build_client()
    model = (model_override or settings.get("text_model") or "deepseek-v4.1-flash").strip()
    chunks = chunk_text(text, max_chars=12000)
    if not chunks:
        return [], 0

    system_prompt = (
        "你是电子信息工程专业题库数字化助手。请把用户粘贴的 Word 题库文本拆分为结构化 JSON 题目列表，"
        "公式尽量整理为 LaTeX（$...$），保留文本中的 `[图片: /media/images/...]` 对应关系到 `image_path` 字段。"
        "严格只输出合法 JSON 对象。"
    )

    all_items: list[dict[str, Any]] = []
    strict_fields, strict_rules = _strict_prompt_parts(strict_mode)
    for idx, part in enumerate(chunks, start=1):
        user_prompt = f"""默认学科：{default_subject}（第 {idx}/{len(chunks)} 段）
文档包含以下可用图片 URL（如有）：
{json.dumps(image_urls, ensure_ascii=False)}

请将下方文本提取为题目 JSON（只提取本段中出现的题目，不要遗漏）：
{{
  "questions": [
    {{
      "qtype": "single | multi | fill | short | drawing",
      "subject": "{default_subject}",
      "chapter": "",
      "difficulty": 2,
      "prompt": "题干",
      "options": ["A. ...", "B. ..."],
      "answer": "标准答案（单选填单个字母；多选填多个字母如 ABD；无答案留空）",
      "analysis": "解析（无则留空）",
      "rubric": "",
      "image_path": "若题干附近有 [图片: /media/images/xxx] 则填入该 URL，否则留空",
      "tags": []{strict_fields}
    }}
  ]
}}

{JUDGMENT_JSON_RULE}
{CHOICE_TYPE_RULE}
{CROSS_PAGE_TEXT_RULE}
{strict_rules}

原文（第 {idx}/{len(chunks)} 段）：
{part}
"""
        resp = _create_chat_completion(
            client,
            model=model,
            messages=[
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            temperature=0.1,
            max_tokens=8192,
            fast_mode=_fast_mode_enabled(settings),
        )
        raw = resp.choices[0].message.content or "{}"
        parsed = _extract_json_block(raw)
        if isinstance(parsed, dict):
            items = parsed.get("questions", [])
        elif isinstance(parsed, list):
            items = parsed
        else:
            items = []
        if isinstance(items, list):
            all_items.extend(items)
    return all_items, len(chunks)


def _request_questions_json(
    client: OpenAI,
    model: str,
    settings: dict[str, str],
    system_prompt: str,
    user_prompt: str,
    *,
    max_tokens: int = TEXT_MAX_TOKENS,
) -> list[dict[str, Any]]:
    resp = _create_chat_completion(
        client,
        model=model,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
        temperature=0.1,
        max_tokens=max_tokens,
        fast_mode=_fast_mode_enabled(settings),
    )
    raw = resp.choices[0].message.content or "{}"
    finish_reason = getattr(resp.choices[0], "finish_reason", None)
    if finish_reason == "length":
        raise ModelOutputTooLong(
            "模型输出达到长度上限，JSON 被截断。请缩小解析页码范围后重试。"
        )
    parsed = _extract_json_block(raw)
    if isinstance(parsed, dict):
        items = parsed.get("questions", [])
    elif isinstance(parsed, list):
        items = parsed
    else:
        items = []
    return items if isinstance(items, list) else []


_QUESTION_BOUNDARY_RE = re.compile(
    r"\n(?=\s*(?:\d+[.．、)]|[一二三四五六七八九十]+[、.．]))"
)


def _split_text_piece(text: str) -> tuple[str, str]:
    """Split an overlong text piece preferably at a question boundary."""
    value = text or ""
    if len(value) < 160:
        return "", ""
    midpoint = len(value) // 2
    boundaries = [m.start() for m in _QUESTION_BOUNDARY_RE.finditer(value)]
    cut = min(boundaries, key=lambda p: abs(p - midpoint)) if boundaries else -1
    if cut <= 0:
        cut = value.rfind("\n", 0, midpoint)
    if cut <= 0:
        cut = midpoint
    left = value[:cut].rstrip()
    right = value[cut:].lstrip()
    if not left or not right:
        left, right = value[:midpoint], value[midpoint:]
    return left, right


def _parse_text_chunks(
    text: str,
    default_subject: str,
    *,
    model_override: Optional[str] = None,
    source_label: str = "PDF 题库文本",
    include_page_number: bool = True,
    extra_requirements: str = "",
    strict_mode: bool = True,
    chunk_limit: int = 12000,
) -> tuple[list[dict[str, Any]], int]:
    """Text-only fallback for PDFs whose text layer is good enough."""
    client, settings = _build_client()
    model = (model_override or settings.get("text_model") or "deepseek-v4.1-flash").strip()
    chunks = chunk_text(text, max_chars=max(1000, chunk_limit))
    if not chunks:
        return [], 0

    system_prompt = (
        "你是电子信息工程专业题库数字化助手。"
        f"请把用户提供的{source_label}拆分为结构化 JSON 题目列表，"
        "公式尽量整理为 LaTeX（$...$），严格只输出合法 JSON 对象。"
    )
    page_field = ',\n      "page_number": 0' if include_page_number else ""
    page_rule = (
        "\n原文中的 `[第X页]` 是页码标记，请把题干所在页码填到 `page_number`；没有标记时填 0。"
        if include_page_number
        else ""
    )
    strict_fields, strict_rules = _strict_prompt_parts(strict_mode)

    tasks: list[tuple[str, str]] = []
    for idx, part in enumerate(chunks, start=1):
        prompt = f"""默认学科：{default_subject}（第 {idx}/{len(chunks)} 段）
请将下方文本提取为题目 JSON（只提取本段中出现的题目，不要遗漏）：
{{
  "questions": [
    {{
      "qtype": "single | multi | fill | short | drawing",
      "subject": "{default_subject}",
      "chapter": "",
      "difficulty": 2,
      "prompt": "题干（公式用 $...$，代码用 ```语言 ... ```）",
      "options": ["A. ...", "B. ..."],
      "answer": "标准答案（单选填单个字母；多选填多个字母如 ABD；无答案留空）",
      "analysis": "解析（无则留空）",
      "rubric": "",
      "image_path": "",
      "tags": []{page_field}{strict_fields}
    }}
  ]
}}
{JUDGMENT_JSON_RULE}
{CHOICE_TYPE_RULE}
{CROSS_PAGE_TEXT_RULE}
{strict_rules}
{extra_requirements}{page_rule}

原文（第 {idx}/{len(chunks)} 段）：
{part}
"""
        tasks.append((part, prompt))

    def _run(
        part: str,
        prompt: str,
        call_client: OpenAI,
        call_settings: dict[str, str],
        call_model: str,
    ) -> list[dict[str, Any]]:
        return _request_questions_json(
            call_client,
            call_model,
            call_settings,
            system_prompt,
            prompt,
        )

    def _run_or_split(
        part: str,
        prompt: str,
        call_client: OpenAI,
        call_settings: dict[str, str],
        call_model: str,
    ) -> list[dict[str, Any]]:
        try:
            return _run(part, prompt, call_client, call_settings, call_model)
        except ModelOutputTooLong:
            left, right = _split_text_piece(part)
            if not left or not right:
                raise
            items: list[dict[str, Any]] = []
            for piece in (left, right):
                sub_items, _ = _parse_text_chunks(
                    piece,
                    default_subject,
                    model_override=model_override,
                    source_label=source_label,
                    include_page_number=include_page_number,
                    extra_requirements=extra_requirements,
                    strict_mode=strict_mode,
                    chunk_limit=max(1000, len(piece)),
                )
                items.extend(sub_items)
            return items

    if len(tasks) == 1:
        part, prompt = tasks[0]
        results = [_run_or_split(part, prompt, client, settings, model)]
    else:
        def _run_isolated(task: tuple[str, str]) -> list[dict[str, Any]]:
            part, prompt = task
            # Each concurrent chunk gets its own HTTP client.  SQLite settings
            # are read per call, which is cheap for this local tool.
            own_client, own_settings = _build_client()
            own_model = (
                model_override
                or own_settings.get("text_model")
                or "deepseek-v4.1-flash"
            ).strip()
            return _run_or_split(
                part,
                prompt,
                own_client,
                own_settings,
                own_model,
            )

        with ThreadPoolExecutor(max_workers=min(4, len(tasks))) as executor:
            results = list(executor.map(_run_isolated, tasks))
    all_items: list[dict[str, Any]] = []
    for items in results:
        all_items.extend(items)
    return all_items, len(chunks)


_EXAM_HEADING_RE = re.compile(
    r"(?:考试)?(?:试题|试卷|模拟试题|模拟试卷|练习题|复习题)"
    r"\s*[（(]\s*([^）)\n]{1,12})\s*[）)]"
)

_PAGE_MARKER_RE = re.compile(r"\[第(\d+)页\]")


def _find_page_markers(text: str) -> list[tuple[int, int]]:
    return [(m.start(), int(m.group(1))) for m in _PAGE_MARKER_RE.finditer(text)]


def _page_at_pos(markers: list[tuple[int, int]], pos: int, *, inclusive: bool = True) -> Optional[int]:
    if not markers:
        return None
    page: Optional[int] = None
    for m_pos, pno in markers:
        if (m_pos <= pos) if inclusive else (m_pos < pos):
            page = pno
        else:
            break
    return page if page is not None else markers[0][1]


def _pages_for_span(
    full_text: str,
    markers: list[tuple[int, int]],
    start: int,
    end: int,
    allowed: Optional[set[int]] = None,
) -> list[int]:
    sp = _page_at_pos(markers, start, inclusive=True)
    # Strip trailing page markers that directly introduce the *next* heading
    trimmed = re.sub(r"(?:\s*\[第\d+页\]\s*)+$", "", full_text[start:end])
    effective_end = start + len(trimmed) if trimmed else end
    ep = _page_at_pos(markers, effective_end, inclusive=False)
    if sp is None:
        return []
    if ep is None or ep < sp:
        ep = sp
    pages = list(range(sp, ep + 1))
    if allowed is not None:
        filtered = [p for p in pages if p in allowed]
        if filtered:
            return filtered
    return pages


def extract_exam_sets_with_pages(
    page_texts: list[tuple[int, str]],
    *,
    question_pages_filter: Optional[set[int]] = None,
    answer_pages_filter: Optional[set[int]] = None,
) -> dict[str, Any]:
    """
    Detect mirrored exam headings across PDF pages and return per-set exact
    `question_pages` and `answer_pages` intervals.
    """
    full_text = "\n".join(
        f"[第{int(pno)}页]\n{t or ''}" for pno, t in page_texts
    )
    markers = _find_page_markers(full_text)

    question_heads: list[tuple[int, str, str]] = []
    answer_heads: list[tuple[int, str, str]] = []
    for m in _EXAM_HEADING_RE.finditer(full_text):
        key = re.sub(r"\s+", "", m.group(1))
        title = re.sub(r"\s+", "", m.group(0))
        line_start = full_text.rfind("\n", 0, m.start()) + 1
        after = full_text[m.end() : m.end() + 20]
        if re.match(r"\s*参考答案", after):
            answer_heads.append((line_start, key, title))
        else:
            question_heads.append((line_start, key, title))

    if not question_heads or not answer_heads:
        return {
            "has_exam_pairs": False,
            "sets": [],
            "question_start": None,
            "question_end": None,
            "answer_start": None,
            "answer_end": None,
        }

    # Only use mirrored pairing when answer headings really begin after the question headings.
    if min(pos for pos, _, _ in answer_heads) <= max(pos for pos, _, _ in question_heads):
        return {
            "has_exam_pairs": False,
            "sets": [],
            "question_start": None,
            "question_end": None,
            "answer_start": None,
            "answer_end": None,
        }

    answer_by_key: dict[str, list[int]] = {}
    all_answer_pages: list[int] = []
    for i, (start, key, _) in enumerate(answer_heads):
        end = answer_heads[i + 1][0] if i + 1 < len(answer_heads) else len(full_text)
        pages = _pages_for_span(full_text, markers, start, end, allowed=answer_pages_filter)
        if pages and key not in answer_by_key:
            answer_by_key[key] = pages
        all_answer_pages.extend(pages)

    answer_region_start = answer_heads[0][0]
    sets: list[dict[str, Any]] = []
    all_question_pages: list[int] = []
    for i, (start, key, title) in enumerate(question_heads):
        end = (
            question_heads[i + 1][0]
            if i + 1 < len(question_heads)
            else answer_region_start
        )
        # Skip tiny duplicate headings (e.g., table of contents line)
        if len(full_text[start:end].strip()) < 30:
            continue
        q_pages = _pages_for_span(full_text, markers, start, end, allowed=question_pages_filter)
        if question_pages_filter is not None and not any(
            p in question_pages_filter for p in q_pages
        ):
            continue
        a_pages = answer_by_key.get(key, [])
        if answer_pages_filter is not None:
            a_pages = [p for p in a_pages if p in answer_pages_filter]
        # Avoid accidentally putting an answer page inside question pages when ranges are adjacent
        if a_pages and question_pages_filter is None:
            first_ans_start = answer_heads[0][0]
            first_ans_page = _page_at_pos(markers, first_ans_start, inclusive=True)
            if (
                first_ans_page is not None
                and len(q_pages) > 1
                and q_pages[-1] == first_ans_page
            ):
                # The final question span often includes the page where the
                # shared answer section begins.  That page belongs to the
                # answer section, not to the last question set.
                q_pages = q_pages[:-1]
        all_question_pages.extend(q_pages)
        sets.append(
            {
                "label": key,
                "paper_label": title,
                "question_pages": q_pages,
                "answer_pages": a_pages,
                "matched": bool(a_pages),
            }
        )

    return {
        "has_exam_pairs": bool(sets and any(s["matched"] for s in sets)),
        "sets": sets,
        "question_start": min(all_question_pages) if all_question_pages else None,
        "question_end": max(all_question_pages) if all_question_pages else None,
        "answer_start": min(all_answer_pages) if all_answer_pages else None,
        "answer_end": max(all_answer_pages) if all_answer_pages else None,
    }


def _extract_exam_sets(text: str) -> list[dict[str, str]]:
    """
    Detect mirrored headings such as
      《复变函数》考试试题（一）  ...题目...
      《复变函数》考试试题（一）参考答案 ...答案...
    and pair the question block with its answer block.
    """
    question_heads: list[tuple[int, str]] = []
    answer_heads: list[tuple[int, str]] = []
    for m in _EXAM_HEADING_RE.finditer(text):
        key = re.sub(r"\s+", "", m.group(1))
        after = text[m.end() : m.end() + 20]
        if re.match(r"\s*参考答案", after):
            answer_heads.append((m.start(), key))
        else:
            question_heads.append((m.start(), key))

    if not question_heads or not answer_heads:
        return []
    # Only use this pairing when the answer section really comes after the
    # question section (the common "试卷合集 + 参考答案" layout).
    if min(pos for pos, _ in answer_heads) <= max(pos for pos, _ in question_heads):
        return []

    answer_by_key: dict[str, str] = {}
    for i, (start, key) in enumerate(answer_heads):
        end = answer_heads[i + 1][0] if i + 1 < len(answer_heads) else len(text)
        answer_by_key.setdefault(key, text[start:end].strip())

    answer_region_start = answer_heads[0][0]
    sets: list[dict[str, str]] = []
    for i, (start, key) in enumerate(question_heads):
        end = (
            question_heads[i + 1][0]
            if i + 1 < len(question_heads)
            else answer_region_start
        )
        qtext = text[start:end].strip()
        if len(qtext) < 30:
            continue
        sets.append(
            {
                "label": key,
                "question_text": qtext,
                "answer_text": answer_by_key.get(key, ""),
            }
        )
    return sets


def _parse_exam_pair(
    question_text: str,
    answer_text: str,
    default_subject: str,
    *,
    label: str = "",
    model_override: Optional[str] = None,
    strict_mode: bool = True,
) -> list[dict[str, Any]]:
    """Extract one exam set and merge its later answer/solution block."""
    if not answer_text.strip():
        items, _ = _parse_text_chunks(
            question_text,
            default_subject,
            model_override=model_override,
            source_label="PDF 题库文本（纯文本，无答案区）",
            strict_mode=strict_mode,
        )
        return items

    client, settings = _build_client()
    model = (model_override or settings.get("text_model") or "deepseek-v4.1-flash").strip()
    system_prompt = (
        "你是严谨的高校电子信息工程题库整理助手。"
        "你会拿到同一套试卷的【题目部分】与【参考答案/解析部分】，"
        "请只根据原文把答案和解析核对、配对到题目上，不要编造缺失的答案或解析。"
        "严格只输出合法 JSON 对象。"
    )
    combined_limit = 24000
    q_answer_blocks: list[tuple[str, str]]
    if len(question_text) + len(answer_text) <= combined_limit:
        q_answer_blocks = [(question_text, answer_text)]
    elif len(answer_text) > 18000:
        # An unusually huge answer block: fall back to question-only parsing to
        # avoid overflowing the model context. The user can parse a smaller
        # page range and retry.
        q_answer_blocks = [(question_text, "")]
    else:
        max_q = max(4000, combined_limit - len(answer_text))
        q_chunks = chunk_text(question_text, max_chars=max_q)
        q_answer_blocks = [(chunk, answer_text) for chunk in q_chunks]

    all_items: list[dict[str, Any]] = []
    strict_fields, strict_rules = _strict_prompt_parts(strict_mode)
    for q_part, a_part in q_answer_blocks:
        user_prompt = f"""【试卷/章节】{label}
请只从【题目部分】提取题目，并把【参考答案/解析部分】中对应的答案与解析按题号、题型匹配到每道题。

要求：
1. `answer` 填参考答案中的最终答案；`analysis` 填参考答案中的解题过程/解析。若参考答案只给出最终结果、没有过程，`analysis` 留空，不要自行编造。
2. 不要把参考答案部分里重复出现的题目再提取一遍；答案里出现题号但没有题干的，不要凭空补题干。
3. 题干、选项、公式尽量保留原意并用 LaTeX（$...$）；代码用 Markdown 代码块。
4. 如果某一题在参考答案中找不到对应答案，`answer`、`analysis` 留空。
5. {JUDGMENT_JSON_RULE}
{CHOICE_TYPE_RULE}
6. 严格只输出合法 JSON 对象：
{{
  "questions": [
    {{
      "qtype": "single | multi | fill | short | drawing",
      "subject": "{default_subject}",
      "chapter": "",
      "difficulty": 2,
      "prompt": "题干",
      "options": ["A. ...", "B. ..."],
      "answer": "标准答案",
      "analysis": "参考答案中的解析/解答过程",
      "rubric": "",
      "image_path": "",
      "tags": []{strict_fields}
    }}
  ]
}}
{strict_rules}
{CROSS_PAGE_TEXT_RULE}

【题目部分】
{q_part}

【参考答案/解析部分】
{a_part if a_part else "（未提供）"}
"""
        try:
            all_items.extend(
                _request_questions_json(
                    client,
                    model,
                    settings,
                    system_prompt,
                    user_prompt,
                )
            )
        except ModelOutputTooLong:
            left, right = _split_text_piece(q_part)
            if not left or not right:
                raise
            for sub_question in (left, right):
                all_items.extend(
                    _parse_exam_pair(
                        sub_question,
                        a_part,
                        default_subject,
                        label=label,
                        model_override=model_override,
                        strict_mode=strict_mode,
                    )
                )
    return all_items


def parse_pdf_text_to_questions(
    text: str,
    default_subject: str = "电路",
    model_override: Optional[str] = None,
    strict_mode: bool = True,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """
    Fast local-text import for PDFs.

    If the selected text contains mirrored exam sections ("考试试题（一）" and
    later "考试试题（一）参考答案"), each question block is parsed together with
    its answer block so cross-page answers and analyses are merged correctly.
    Otherwise the text is parsed in chunks.
    """
    sets = _extract_exam_sets(text)
    matched = [s for s in sets if s["answer_text"].strip()]
    if matched:
        def _parse_one(s: dict[str, str]) -> tuple[list[dict[str, Any]], int]:
            if s["answer_text"].strip():
                return (
                    _parse_exam_pair(
                        s["question_text"],
                        s["answer_text"],
                        default_subject,
                        label=s["label"],
                        model_override=model_override,
                        strict_mode=strict_mode,
                    ),
                    0,
                )
            part_items, n = _parse_text_chunks(
                s["question_text"],
                default_subject,
                model_override=model_override,
                source_label="PDF 题库文本（纯文本，无答案区）",
                strict_mode=strict_mode,
            )
            return part_items, n

        if len(sets) == 1:
            results = [_parse_one(sets[0])]
        else:
            with ThreadPoolExecutor(max_workers=min(4, len(sets))) as executor:
                results = list(executor.map(_parse_one, sets))
        items: list[dict[str, Any]] = []
        chunk_count = 0
        for part_items, n in results:
            items.extend(part_items)
            chunk_count += n
        return items, {
            "mode": "exam_pairs",
            "set_count": len(sets),
            "matched_sets": len(matched),
            "chunk_count": chunk_count,
        }

    items, chunk_count = _parse_text_chunks(
        text,
        default_subject,
        model_override=model_override,
        source_label="PDF 题库文本（已提取文本层）",
        include_page_number=True,
        strict_mode=strict_mode,
        extra_requirements=(
            "\n如果答案或解析出现在题目之后的同一段文字、后续页或答案区，"
            "请按题号/题型匹配到对应题目，不要把它们单独提取成新题；"
            "找不到对应答案时请留空，不要自行解题。"
        ),
    )
    return items, {
        "mode": "text_chunks",
        "set_count": 0,
        "matched_sets": 0,
        "chunk_count": chunk_count,
    }


TEXT_ANSWER_MATCH_HINT = (
    "\n如果答案或解析出现在题目之后的同一段文字、后续页或答案区，"
    "请按题号/题型匹配到对应题目，不要把它们单独提取成新题；"
    "找不到对应答案时请留空，不要自行解题。"
)


def prepare_pdf_text_parse_units(text: str) -> list[dict[str, Any]]:
    """Split a text-layer selection into units that can be paused between."""
    sets = _extract_exam_sets(text)
    matched = [s for s in sets if s["answer_text"].strip()]
    if matched:
        units: list[dict[str, Any]] = []
        for s in sets:
            if s["answer_text"].strip():
                units.append(
                    {
                        "kind": "exam_pair",
                        "label": s["label"],
                        "question_text": s["question_text"],
                        "answer_text": s["answer_text"],
                    }
                )
            else:
                units.append(
                    {
                        "kind": "text_set",
                        "label": s["label"],
                        "text": s["question_text"],
                    }
                )
        return units
    return [
        {"kind": "text_chunk", "text": part}
        for part in chunk_text(text, max_chars=12000)
    ]


def parse_pdf_text_parse_unit(
    unit: dict[str, Any],
    default_subject: str,
    model_override: Optional[str] = None,
    strict_mode: bool = True,
) -> list[dict[str, Any]]:
    kind = str(unit.get("kind") or "")
    if kind == "exam_pair":
        return _parse_exam_pair(
            str(unit.get("question_text") or ""),
            str(unit.get("answer_text") or ""),
            default_subject,
            label=str(unit.get("label") or "参考答案"),
            model_override=model_override,
            strict_mode=strict_mode,
        )
    if kind == "text_set":
        items, _ = _parse_text_chunks(
            str(unit.get("text") or ""),
            default_subject,
            model_override=model_override,
            source_label="PDF 题库文本（纯文本，无答案区）",
            strict_mode=strict_mode,
        )
        return items
    items, _ = _parse_text_chunks(
        str(unit.get("text") or ""),
        default_subject,
        model_override=model_override,
        source_label="PDF 题库文本（已提取文本层）",
        include_page_number=True,
        strict_mode=strict_mode,
        extra_requirements=TEXT_ANSWER_MATCH_HINT,
    )
    return items


def _canonical_section(section: str) -> str:
    s = str(section or "").strip().lower()
    if not s:
        return ""
    if "判断" in s:
        return "judge"
    if "填空" in s:
        return "fill"
    if "多选" in s:
        return "multi"
    if "单选" in s or "选择" in s:
        return "single"
    if "证明" in s:
        return "proof"
    if "计算" in s:
        return "calc"
    if "画图" in s or "作图" in s:
        return "drawing"
    if "简答" in s or "解答" in s or "综合" in s or "应用" in s:
        return "short"
    return re.sub(r"^[一二三四五六七八九十\d]+[、.．)\s]+", "", s)


def _extract_int_qnum(value: str) -> Optional[int]:
    m = re.search(r"\d+", str(value or ""))
    if not m:
        return None
    try:
        n = int(m.group(0))
        return n if 1 <= n <= 200 else None
    except ValueError:
        return None


def _detect_missing_question_numbers(
    questions: list[dict[str, Any]],
) -> dict[str, list[int]]:
    """
    Group questions by canonical section name and detect gaps like [8, 9, 10] -> missing [1..7].
    Returns {section_display_name: [missing_nums]}.
    """
    grouped: dict[str, tuple[str, set[int]]] = {}
    for q in questions:
        sec_raw = str(q.get("section") or "").strip()
        canon = _canonical_section(sec_raw)
        num = _extract_int_qnum(str(q.get("question_number") or ""))
        if not canon or num is None:
            continue
        display, nums = grouped.get(canon, (sec_raw or canon, set()))
        nums.add(num)
        grouped[canon] = (display, nums)

    missing: dict[str, list[int]] = {}
    for _, (display, nums) in grouped.items():
        hi = max(nums)
        gaps = [n for n in range(1, hi + 1) if n not in nums]
        if gaps:
            missing[display] = gaps
    return missing


def _normalize_match_key(section: str, question_number: str) -> str:
    sec = _canonical_section(section)
    num = _extract_int_qnum(question_number)
    if num is None:
        raw_num = re.sub(r"[\s、.．()（）:：]+", "", str(question_number or "").lower())
        if not raw_num:
            return ""
        return f"{sec}::{raw_num}" if sec else raw_num
    return f"{sec}::{num}" if sec else str(num)


def _extract_exam_questions_from_single_page(
    *,
    paper_label: str,
    label: str,
    page_number: int,
    page_png_bytes: bytes,
    default_subject: str,
    client: OpenAI,
    model: str,
    settings: dict[str, str],
    strict_mode: bool = True,
    missing_hint: str = "",
) -> list[dict[str, Any]]:
    max_side = max(1400, int(settings.get("max_image_size", "1200") or 1200))
    data_url = _bytes_to_data_url(
        page_png_bytes, max_side=max_side, prefer_jpeg=_prefer_jpeg(settings)
    )
    strict_fields, strict_rules = _strict_prompt_parts(strict_mode)
    extra_hint = f"\n【漏题补全重点】\n{missing_hint}\n" if missing_hint else ""

    system_prompt = (
        "你是极其严谨的电子信息工程/高等数学试卷视觉转录专家。"
        "你的第一任务是**零漏题**：必须按页内顺序逐题提取，绝不能跳题、合并或从中间开始录。"
        "所有公式使用 LaTeX（行内 $...$，独立 $$...$$），严格只输出合法 JSON 对象。"
    )
    user_prompt = f"""当前是第 {page_number} 页，目标试卷是：**「{paper_label or label}」**，默认学科：{default_subject}。
请逐题完整提取这一页上**属于「{paper_label or label}」**的所有题目。
{extra_hint}
严格遵守：
1. **边界过滤**：如果这一页同时包含其他试卷（例如上一套的结尾或下一套的开头），**只提取属于「{paper_label or label}」的题目**，忽略其他试卷。
2. **禁止跳题**：每个大题（判断题、填空题、选择题、计算题、证明题等）都必须从本页出现的**第一个题号开始逐题提取到最后一个题号**，不要跳过任何一题。
3. **填写 `section` 和 `question_number`**：例如 `"section": "二、填空题"`, `"question_number": "1"`。
4. {JUDGMENT_JSON_RULE}
5. {CHOICE_TYPE_RULE}
6. 若本页题目无答案，请把 `answer` 和 `analysis` 留空字符串（答案会在下一步由参考答案页精准配对），**不要自行解题**。
7. 有配图时填 `diagram_bbox: [ymin, xmin, ymax, xmax]`（0~1000），否则 `null`。

输出如下 JSON 对象：
{{
  "questions": [
    {{
      "paper_label": "{paper_label or label}",
      "section": "大题名称（如 一、判断题 / 二、填空题 / 三、计算题 / 四、证明题）",
      "question_number": "题号（如 1 / 2 / 3）",
      "qtype": "single | multi | fill | short | drawing",
      "subject": "{default_subject}",
      "chapter": "",
      "difficulty": 2,
      "prompt": "完整题干（不含选项，公式用 $...$）",
      "options": ["A. ...", "B. ..."],
      "answer": "",
      "analysis": "",
      "rubric": "",
      "page_number": {page_number},
      "diagram_page": null,
      "diagram_bbox": null,
      "tags": []{strict_fields}
    }}
  ]
}}
{strict_rules}
"""
    resp = _create_chat_completion(
        client,
        model=model,
        messages=[
            {"role": "system", "content": system_prompt},
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": user_prompt},
                    {"type": "image_url", "image_url": {"url": data_url}},
                ],
            },
        ],
        temperature=0.0,
        max_tokens=VISION_MAX_TOKENS,
        fast_mode=_fast_mode_enabled(settings),
    )
    raw = resp.choices[0].message.content or "{}"
    finish_reason = getattr(resp.choices[0], "finish_reason", None)
    if finish_reason == "length":
        raise ModelOutputTooLong(f"第 {page_number} 页输出达到长度上限。")
    parsed = _extract_json_block(raw)
    items = parsed.get("questions", []) if isinstance(parsed, dict) else []
    out: list[dict[str, Any]] = []
    for q in items if isinstance(items, list) else []:
        if not isinstance(q, dict):
            continue
        q.setdefault("paper_label", paper_label or label)
        q["page_number"] = page_number
        if q.get("diagram_bbox") and not q.get("diagram_page"):
            q["diagram_page"] = page_number
        out.append(q)
    return out


def _extract_answers_from_images(
    label: str,
    answer_page_images: list[tuple[int, bytes]],
    *,
    client: OpenAI,
    model: str,
    settings: dict[str, str],
) -> list[dict[str, Any]]:
    max_side = max(1200, int(settings.get("max_image_size", "1200") or 1200))
    prefer_jpeg = _prefer_jpeg(settings)
    content: list[dict[str, Any]] = [
        {
            "type": "text",
            "text": f"""以下是试卷「{label}」的参考答案页图片。
请只提取每一道题的最终答案与解题过程，严格输出合法 JSON 对象：
{{
  "answers": [
    {{
      "section": "大题标题或题型（如 一、选择题 / 二、填空题 / 三、计算题，无则留空）",
      "question_number": "题号（如 1 / 2 / 3）",
      "answer": "最终答案（单选填字母如 A；多选如 ABD；填空多空用 || 分隔）",
      "analysis": "参考答案中的完整解题过程（无过程则留空字符串）",
      "page_number": 0
    }}
  ]
}}
要求：
1. 不要编造答案或步骤，严格忠实于图片；无内容返回 {{"answers": []}}。
2. 如果答案页把多个题号写在同一行（例如 `1．×2．√ ３．√ ４．√`），必须拆成多条 answers：每条只放一个题号，绝不允许把 2、3、4 的答案合并进第 1 题的 answer。
3. 判断题的答案请输出 A（√/对/正确）或 B（×/错/错误），不要只写符号。
4. `section` 必须填写所在大题标题；不能因为题目紧凑就留空。不要漏掉任何一个题号。
5. 每条 answer 只写该题自己的最终答案，不能把下一题题号或下一题答案写进去。""",
        }
    ]
    for pno, png in answer_page_images:
        content.append({"type": "text", "text": f"【参考答案页 · 第 {pno} 页】"})
        content.append(
            {
                "type": "image_url",
                "image_url": {
                    "url": _bytes_to_data_url(
                        png, max_side=max_side, prefer_jpeg=prefer_jpeg
                    )
                },
            }
        )
    resp = _create_chat_completion(
        client,
        model=model,
        messages=[
            {
                "role": "system",
                "content": "你是严谨的电子信息工程试卷答案数字化助手，准确识别公式与解答步骤，只输出合法 JSON。",
            },
            {"role": "user", "content": content},
        ],
        temperature=0.1,
        max_tokens=VISION_MAX_TOKENS,
        fast_mode=_fast_mode_enabled(settings),
    )
    raw = resp.choices[0].message.content or "{}"
    finish_reason = getattr(resp.choices[0], "finish_reason", None)
    if finish_reason == "length":
        raise ModelOutputTooLong("答案页输出达到长度上限，JSON 被截断。")
    parsed = _extract_json_block(raw)
    items = parsed.get("answers", []) if isinstance(parsed, dict) else []
    return items if isinstance(items, list) else []


UNMATCHED_ANSWER_WARNING = "未匹配到对应答案，请人工核对。"

_OBJECTIVE_SECTION_KEYS = {"judge", "single", "multi"}
_CN_SECTION_HEADING_ONLY_RE = re.compile(
    r"^[一二三四五六七八九十]+\s*[、.．)）]\s*$"
)
_SECTION_NAME_PREFIX_RE = re.compile(
    r"^(?:判断|选择|填空|计算|证明|解答|简答|应用|综合|画图)题"
)
_CN_SECTION_HEADING_RE = re.compile(
    r"^([一二三四五六七八九十]+)\s*[、.．)）]\s*(.*)$"
)
_OBJECTIVE_ANSWER_RE = re.compile(
    r"(?<!\d)(\d{1,2})\s*[.．、)）]\s*[（(]?\s*"
    r"(正确|错误|对|错|√|×|✓|✗|✔|✘|[A-Fa-f](?:\s*[,，、;；/|]?\s*[A-Fa-f]){0,5})"
    r"\s*[）)]?"
)


def _answer_text_lines(text: str) -> list[str]:
    """Normalize an answer page and join a split Chinese section heading."""
    normalized = unicodedata.normalize("NFKC", text or "")
    raw_lines = [line.strip() for line in normalized.replace("\r", "\n").split("\n")]
    lines: list[str] = []
    index = 0
    while index < len(raw_lines):
        line = raw_lines[index]
        if _CN_SECTION_HEADING_ONLY_RE.match(line):
            next_index = index + 1
            while next_index < len(raw_lines) and not raw_lines[next_index]:
                next_index += 1
            if (
                next_index < len(raw_lines)
                and _SECTION_NAME_PREFIX_RE.match(raw_lines[next_index])
            ):
                line = f"{line}{raw_lines[next_index]}"
                index = next_index
        lines.append(line)
        index += 1
    return lines


def _normalize_objective_answer(section: str, raw: str) -> str:
    value = str(raw or "").strip()
    if not value:
        return ""
    canonical = _canonical_section(section)
    if canonical == "judge":
        truth = truth_value(value)
        if truth is not None:
            return "A" if truth else "B"
    letters = choice_letters(value)
    if letters:
        return letters
    return value.upper()


def _extract_objective_answers_from_lines(
    lines: list[str], section: str, page_number: int
) -> list[dict[str, Any]]:
    if not lines:
        return []
    canonical = _canonical_section(section)
    if canonical not in _OBJECTIVE_SECTION_KEYS:
        return []
    text = "\n".join(lines)
    out: list[dict[str, Any]] = []
    for m in _OBJECTIVE_ANSWER_RE.finditer(text):
        raw_answer = m.group(2)
        answer = _normalize_objective_answer(canonical, raw_answer)
        if not answer:
            continue
        out.append(
            {
                "section": section,
                "question_number": m.group(1),
                "answer": answer,
                "analysis": "",
                "page_number": page_number,
                "answer_source": "text_layer",
            }
        )
    return out


def _parse_answer_text_layer(
    answer_page_texts: list[tuple[int, str]]
) -> list[dict[str, Any]]:
    """Parse compact objective answer keys such as `1.×2.√ 3.√` from PDF text."""
    out: list[dict[str, Any]] = []
    current_section = ""
    current_is_objective = False
    for page_number, text in answer_page_texts:
        buffer: list[str] = []
        for line in _answer_text_lines(text):
            if _CN_SECTION_HEADING_RE.match(line):
                out.extend(
                    _extract_objective_answers_from_lines(
                        buffer, current_section, page_number
                    )
                )
                buffer = []
                current_section = line
                current_is_objective = (
                    _canonical_section(current_section) in _OBJECTIVE_SECTION_KEYS
                )
                continue
            if current_is_objective and line:
                buffer.append(line)
        out.extend(
            _extract_objective_answers_from_lines(
                buffer, current_section, page_number
            )
        )
    return out


def _combine_answer_sources(
    vision_answers: list[dict[str, Any]],
    text_answers: list[dict[str, Any]],
) -> list[dict[str, Any]]:
    """Use text-layer objective keys as authoritative while keeping vision analysis."""
    combined: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for item in vision_answers:
        if not isinstance(item, dict):
            continue
        key = _normalize_match_key(
            str(item.get("section") or ""), str(item.get("question_number") or "")
        )
        if not key:
            continue
        if key not in combined:
            combined[key] = dict(item)
            order.append(key)
    for item in text_answers:
        if not isinstance(item, dict):
            continue
        key = _normalize_match_key(
            str(item.get("section") or ""), str(item.get("question_number") or "")
        )
        if not key:
            continue
        if key in combined:
            existing = combined[key]
            existing["answer"] = str(item.get("answer") or "").strip()
            existing["answer_source"] = "text_layer"
            if not str(existing.get("analysis") or "").strip():
                existing["analysis"] = str(item.get("analysis") or "").strip()
        else:
            combined[key] = dict(item)
            order.append(key)
    return [combined[key] for key in order]


def _add_answer_warning(question: dict[str, Any], message: str) -> None:
    warnings = question.get("warnings")
    if not isinstance(warnings, list):
        warnings = []
    if message not in warnings:
        warnings.append(message)
    question["warnings"] = warnings


def _merge_two_stage_answers(
    questions: list[dict[str, Any]],
    answers: list[dict[str, Any]],
) -> None:
    """Attach answers by section + number; never cross-match different sections."""
    by_full: dict[str, dict[str, Any]] = {}
    by_num: dict[str, list[dict[str, Any]]] = {}
    for a in answers:
        if not isinstance(a, dict):
            continue
        sec = str(a.get("section") or "")
        qnum = str(a.get("question_number") or "")
        fk = _normalize_match_key(sec, qnum)
        nk = _normalize_match_key("", qnum)
        if fk:
            by_full.setdefault(fk, a)
        if nk:
            by_num.setdefault(nk, []).append(a)

    for q in questions:
        if str(q.get("answer") or "").strip():
            q.setdefault("answer_matched", True)
            continue
        q_section = str(q.get("section") or "")
        q_section_canonical = _canonical_section(q_section)
        fk = _normalize_match_key(
            q_section, str(q.get("question_number") or "")
        )
        nk = _normalize_match_key("", str(q.get("question_number") or ""))
        if q_section_canonical:
            # A question with a known section must match that same section.
            # Falling back to a global question number can steal an answer from
            # another section (e.g. judge #5 <- fill #5).
            hit = by_full.get(fk) if fk else None
        else:
            hit = None
            candidates = by_num.get(nk, []) if nk else []
            if (
                len(candidates) == 1
                and not _canonical_section(str(candidates[0].get("section") or ""))
            ):
                hit = candidates[0]
        if hit is not None:
            q["answer"] = str(hit.get("answer") or "").strip()
            if not str(q.get("analysis") or "").strip():
                q["analysis"] = str(hit.get("analysis") or "").strip()
            if hit.get("answer_source"):
                q["answer_source"] = hit["answer_source"]
            q["answer_matched"] = bool(q["answer"])
            if not q["answer_matched"]:
                _add_answer_warning(q, UNMATCHED_ANSWER_WARNING)
        else:
            q["answer_matched"] = False
            _add_answer_warning(q, UNMATCHED_ANSWER_WARNING)


def parse_exam_images_with_vision(
    *,
    label: str,
    paper_label: str,
    question_page_images: list[tuple[int, bytes]],
    answer_page_images: list[tuple[int, bytes]],
    answer_page_texts: Optional[list[tuple[int, str]]] = None,
    default_subject: str = "复变函数",
    model_override: Optional[str] = None,
    strict_mode: bool = True,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """
    Vision-first exam set pairing:
    Sends ONE exam set's question pages together with its matching answer pages
    to the vision model so formulas, diagrams, and answers stay accurately paired.

    Returns (raw_question_dicts, meta_dict).
    """
    if not question_page_images:
        return [], {"mode": "empty", "usage": {}}

    client, settings = _build_client()
    model = (model_override or settings.get("import_model") or "qwen3-vl-flash").strip()
    max_side = max(1400, int(settings.get("max_image_size", "1200") or 1200))
    prefer_jpeg = _prefer_jpeg(settings)
    strict_fields, strict_rules = _strict_prompt_parts(strict_mode)

    q_pages_str = "、".join(f"第{p}页" for p, _ in question_page_images)
    a_pages_str = "、".join(f"第{p}页" for p, _ in answer_page_images) or "无"
    has_answers = bool(answer_page_images)

    system_prompt = (
        "你是电子信息工程专业（电路、模电、数电、数据结构、复变函数等）的试卷视觉数字化专家。"
        "你会同时看到同一套试卷的【题目页】和【参考答案页】图片。"
        "请准确识别题干、公式（LaTeX）、选项、配图位置，并严格按大题标题和题号把【参考答案页】中的答案与解析配对到对应题目上。"
        "严格只输出合法 JSON 对象，不要附加任何解释性文字。"
    )

    user_prompt = f"""【试卷】{paper_label or label}（编号：{label}）
【默认学科】{default_subject}
【题目页】{q_pages_str}
【参考答案页】{a_pages_str}

请只从【题目页】提取所有题目，并把【参考答案页】中对应的答案与解析按大题/题号匹配到每道题，输出如下 JSON 对象：
{{
  "questions": [
    {{
      "paper_label": "{paper_label or label}",
      "section": "大题名称（如 一、选择题 / 二、填空题 / 三、计算题）",
      "question_number": "题号（如 1 / 2 / 3）",
      "qtype": "single | multi | fill | short | drawing",
      "subject": "{default_subject}",
      "chapter": "识别到的章节或知识点（可空）",
      "difficulty": 2,
      "prompt": "完整题干（不含选项，公式用 $...$，代码用 ```c ... ```）",
      "options": ["A. 选项内容", "B. 选项内容"],
      "answer": "匹配到的最终答案（单选填单个字母如 A；多选填多个字母如 ABD；填空多空用 || 分隔；未找到留空）",
      "analysis": "参考答案中的完整解题过程/解析（无过程留空，禁止编造）",
      "rubric": "",
      "answer_matched": true,
      "page_number": 0,
      "diagram_page": null,
      "diagram_bbox": null,
      "tags": []{strict_fields}
    }}
  ]
}}

要求：
1. {JUDGMENT_JSON_RULE}
2. {CHOICE_TYPE_RULE}
3. **严禁把参考答案页里的内容当成新题目提取**；也**严禁按顺序瞎猜配对**。
4. 如果某道题在参考答案页中找不到明确对应答案，请把 `answer` 和 `analysis` 留空、`answer_matched` 设为 `false`，并在 `warnings` 中写明“未匹配到对应答案，请人工核对”。
5. 如果题目本身有**电路图、波形图、复平面图、树/图**等配图，请把 `diagram_page` 设为配图所在的页码整数，`diagram_bbox` 设为归一化坐标 `[ymin, xmin, ymax, xmax]`（范围 0~1000）；无配图时都设为 `null`。
6. `page_number` 填该题题干起始的页码整数（必须来自题目页）。
{strict_rules}
"""

    def _usage_dict(resp: Any) -> dict[str, int]:
        u = getattr(resp, "usage", None)
        if not u:
            return {}
        return {
            "prompt_tokens": int(getattr(u, "prompt_tokens", 0) or 0),
            "completion_tokens": int(getattr(u, "completion_tokens", 0) or 0),
            "total_tokens": int(getattr(u, "total_tokens", 0) or 0),
        }

    # Use high-recall TWO-STAGE extraction by default:
    # 1) Extract questions 1 page at a time (prevents Flash models from skipping middle sections!)
    # 2) Extract answers in small batches (1-2 pages)
    # 3) Pair strictly by canonical (section, question_number) + detect & retry any missing gaps!
    q_items: list[dict[str, Any]] = []
    seen_keys: set[str] = set()

    def _add_unique(items: list[dict[str, Any]]) -> None:
        for q in items:
            if not isinstance(q, dict):
                continue
            mk = _normalize_match_key(
                str(q.get("section") or ""), str(q.get("question_number") or "")
            )
            prompt_k = re.sub(r"\s+", "", str(q.get("prompt") or ""))[:40]
            dedup_k = f"sec:{mk}" if mk else f"p:{prompt_k}"
            if dedup_k in seen_keys:
                continue
            seen_keys.add(dedup_k)
            q_items.append(q)

    for pno, png in question_page_images:
        page_qs = _extract_exam_questions_from_single_page(
            paper_label=paper_label,
            label=label,
            page_number=pno,
            page_png_bytes=png,
            default_subject=default_subject,
            client=client,
            model=model,
            settings=settings,
            strict_mode=strict_mode,
        )
        _add_unique(page_qs)

    # Gap-detection self-check: if a section starts at e.g. #8 or skips #3, retry once!
    missing = _detect_missing_question_numbers(q_items)
    if missing:
        hint_lines = [
            f"- {sec} 疑似漏提取了第 {', '.join(str(n) for n in nums)} 题，请只补提取这些遗漏题目！"
            for sec, nums in missing.items()
        ]
        hint_text = "\n".join(hint_lines)
        for pno, png in question_page_images:
            try:
                recovered = _extract_exam_questions_from_single_page(
                    paper_label=paper_label,
                    label=label,
                    page_number=pno,
                    page_png_bytes=png,
                    default_subject=default_subject,
                    client=client,
                    model=model,
                    settings=settings,
                    strict_mode=strict_mode,
                    missing_hint=hint_text,
                )
                _add_unique(recovered)
            except Exception:
                pass
        # Re-check after retry and attach explicit warnings if any gaps still remain
        remaining = _detect_missing_question_numbers(q_items)
        if remaining and q_items:
            gap_summary = "；".join(
                f"{sec} 缺第 {','.join(str(n) for n in nums)} 题"
                for sec, nums in remaining.items()
            )
            ws = q_items[0].get("warnings")
            if not isinstance(ws, list):
                ws = []
            ws.append(f"本套试卷检测到题号不连续，可能漏题：{gap_summary}，请对照原 PDF 核对。")
            q_items[0]["warnings"] = ws

    # Keep questions sorted cleanly by section appearance + numeric question number
    section_order: dict[str, int] = {}
    for q in q_items:
        cs = _canonical_section(str(q.get("section") or ""))
        if cs not in section_order:
            section_order[cs] = len(section_order)
    q_items.sort(
        key=lambda q: (
            section_order.get(_canonical_section(str(q.get("section") or "")), 99),
            _extract_int_qnum(str(q.get("question_number") or "")) or 999,
        )
    )

    a_items: list[dict[str, Any]] = []
    if answer_page_images:
        # Extract general answers/analysis by vision.  Objective sections are
        # overridden below by the deterministic text-layer answer key.
        for i in range(0, len(answer_page_images), 2):
            batch = answer_page_images[i : i + 2]
            a_items.extend(
                _extract_answers_from_images(
                    label, batch, client=client, model=model, settings=settings
                )
            )
    text_answers = _parse_answer_text_layer(answer_page_texts or [])
    combined_answers = _combine_answer_sources(a_items, text_answers)
    if combined_answers:
        _merge_two_stage_answers(q_items, combined_answers)

    return q_items, {
        "mode": "two_stage_vision_pair",
        "model": model,
        "missing_after_retry": _detect_missing_question_numbers(q_items),
        "text_answer_count": len(text_answers),
        "usage": {},
    }


def review_question_with_context(
    *,
    target_id: str = "",
    target_paper_label: str = "",
    target_section: str = "",
    target_question_number: str = "",
    target_prompt: str = "",
    target_qtype: str = "",
    target_options: Optional[list[str]] = None,
    target_answer: str = "",
    target_analysis: str = "",
    page_images: list[tuple[int, bytes]],
    answer_page_images: Optional[list[tuple[int, bytes]]] = None,
    target_page: int,
    default_subject: str = "电路",
    model_override: Optional[str] = None,
    strict_mode: bool = True,
) -> dict[str, Any]:
    """Targeted AI recheck for one draft question using nearby page images."""
    if not page_images:
        raise ValueError("没有可用于 AI 复查的页面图片。")

    client, settings = _build_client()
    model = (model_override or settings.get("import_model") or "qwen3-vl-flash").strip()
    max_side = max(1400, int(settings.get("max_image_size", "1200") or 1200))
    prefer_jpeg = _prefer_jpeg(settings)
    _, strict_rules = _strict_prompt_parts(strict_mode)
    page_list = "、".join(f"第{p}页" for p, _ in sorted(page_images, key=lambda item: item[0]))
    answer_image_pages = list(answer_page_images or [])
    answer_page_list = "、".join(
        f"第{p}页" for p, _ in sorted(answer_image_pages, key=lambda item: item[0])
    )

    system_prompt = (
        "你是严谨的试卷视觉校对专家。"
        "你只负责补全指定的一道题：必要时跨相邻页合并续写，"
        "绝不重新提取整页，也不要把下一题或上一题的内容混进来。"
        "严格只输出合法 JSON 对象，公式使用 LaTeX。"
    )
    user_prompt = f"""目标试卷：{target_paper_label or '未提供'}
目标大题：{target_section or '未提供'}
目标题号：{target_question_number or '未提供'}
目标题型：{target_qtype or '未提供'}
目标题起始页：第 {target_page} 页
可用页面：{page_list}

当前识别到的目标题题干（可能在页面底部被截断）：
{target_prompt or '（当前题干为空）'}
当前已识别的选项：
{target_options or '（无选项）'}
当前识别到的答案：
{target_answer or '（无答案）'}
当前识别到的解析：
{target_analysis or '（无解析）'}
参考答案页：{answer_page_list or '未提供'}

请只补全这一道题：
1. 从这些相邻页面中学到目标题的完整题干；如果当前题干在页面底部被截断，必须把下一页的续写合并进来，但不要把下一题的内容写进目标题。
2. 保留原有的题型、公式格式和选项；如果题号/大题信息识别正确，请原样返回。
   如果当前已提供选项，必须原样保留，不要因为图片里没有显示选项就报告“无选项内容”。
3. 只输出目标这一道题，不要重新输出其他题目。
4. 如果无法可靠定位或仍无法补全，`complete` 设为 false，并在 `warnings` 说明原因。
5. 严格保持原文，不要改写题干、补条件或添加归一化因子。
6. 如果提供了参考答案页，请只在其中核对/定位目标题的答案和解析：
   - 找到时返回 answer、analysis，并把 answer_matched 设为 true；
   - 找不到时 answer、analysis 留空，answer_matched 设为 false，并写 warning；
   - 只能依据参考答案页，不要自行求解或编造。
   如果没有提供参考答案页，answer/analysis 留空，answer_matched 设为 false。

输出 JSON：
{{
  "question": {{
    "qtype": "single | multi | fill | short | drawing",
    "paper_label": "{target_paper_label}",
    "section": "{target_section}",
    "question_number": "{target_question_number}",
    "prompt": "补全后的完整题干",
    "options": ["A. ...", "B. ..."],
    "answer": "参考答案页中该题的标准答案",
    "analysis": "参考答案页中该题的解析",
    "answer_matched": true,
    "source_quote": "原文片段",
    "warnings": [],
    "complete": true
  }}
}}
{strict_rules}
"""

    content: list[dict[str, Any]] = [{"type": "text", "text": user_prompt}]
    for pno, png in page_images:
        role = "目标题起始页" if pno == target_page else ("上一页" if pno < target_page else "后续页")
        content.append({"type": "text", "text": f"【第 {pno} 页 · {role}】"})
        content.append(
            {
                "type": "image_url",
                "image_url": {
                    "url": _bytes_to_data_url(
                        png, max_side=max_side, prefer_jpeg=prefer_jpeg
                    )
                },
            }
        )
    for pno, png in answer_image_pages:
        content.append({"type": "text", "text": f"【第 {pno} 页 · 参考答案页】"})
        content.append(
            {
                "type": "image_url",
                "image_url": {
                    "url": _bytes_to_data_url(
                        png, max_side=max_side, prefer_jpeg=prefer_jpeg
                    )
                },
            }
        )

    resp = _create_chat_completion(
        client,
        model=model,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": content},
        ],
        temperature=0.0,
        max_tokens=VISION_MAX_TOKENS,
        fast_mode=_fast_mode_enabled(settings),
    )
    raw = resp.choices[0].message.content or "{}"
    finish_reason = getattr(resp.choices[0], "finish_reason", None)
    if finish_reason == "length":
        raise ModelOutputTooLong("AI 复查的输出达到长度上限。")

    parsed = _extract_json_block(raw)
    question = parsed.get("question") if isinstance(parsed, dict) else None
    if not isinstance(question, dict) and isinstance(parsed, dict):
        questions = parsed.get("questions")
        if isinstance(questions, list) and questions:
            question = questions[0]
    if not isinstance(question, dict):
        raise ValueError("AI 复查没有返回目标题目。")
    prompt = str(question.get("prompt") or "").strip()
    if not prompt:
        raise ValueError("AI 复查返回的题干为空。")

    raw_warnings = question.get("warnings")
    if isinstance(raw_warnings, str):
        warnings = [raw_warnings.strip()] if raw_warnings.strip() else []
    elif isinstance(raw_warnings, list):
        warnings = [str(w).strip() for w in raw_warnings if str(w).strip()]
    else:
        warnings = []
    complete_raw = question.get("complete")
    complete = bool(complete_raw) if isinstance(complete_raw, bool) else not warnings
    raw_options = question.get("options")
    if isinstance(raw_options, list) and raw_options:
        options = raw_options
    else:
        options = list(target_options or [])
    has_answer_pages = bool(answer_image_pages)
    if has_answer_pages:
        answer = str(question.get("answer") or "").strip()
        analysis = str(question.get("analysis") or "").strip()
        raw_answer_matched = question.get("answer_matched")
        if isinstance(raw_answer_matched, bool):
            answer_matched = raw_answer_matched
        else:
            answer_matched = bool(answer or analysis)
        if not answer and not analysis:
            answer_matched = False
    else:
        answer = ""
        analysis = ""
        answer_matched = None
    result = {
        "target_id": target_id,
        "qtype": str(question.get("qtype") or target_qtype or "short").strip().lower(),
        "paper_label": str(question.get("paper_label") or target_paper_label or "").strip(),
        "section": str(question.get("section") or target_section or "").strip(),
        "question_number": str(
            question.get("question_number") or target_question_number or ""
        ).strip(),
        "prompt": prompt,
        "options": options if isinstance(options, list) else [],
        "answer": answer,
        "analysis": analysis,
        "answer_matched": answer_matched,
        "source_quote": str(question.get("source_quote") or "").strip(),
        "warnings": warnings,
        "complete": complete,
    }
    return result


def generate_answer_for_question(
    question: dict[str, Any],
    model_override: Optional[str] = None,
    fast_mode_override: Optional[bool] = None,
) -> dict[str, Any]:
    client, settings = _build_client()
    max_side = int(settings.get("max_image_size", "1200") or 1200)
    prefer_jpeg = _prefer_jpeg(settings)
    img_data_url = _media_url_to_data_url(
        question.get("image_path", ""), max_side=max_side, prefer_jpeg=prefer_jpeg
    )
    if model_override and model_override.strip():
        model = model_override.strip()
    else:
        model = (
            settings.get("grading_model", "qwen3-vl-flash").strip()
            if img_data_url
            else settings.get("text_model", "deepseek-v4.1-flash").strip()
        )

    options_str = "\n".join(question.get("options") or [])
    user_text = f"""请为以下电子信息工程专业题目生成准确的标准答案、评分要点与详细解析。
【题型】{question.get("qtype")}
【学科】{question.get("subject")}
【题干】{question.get("prompt")}
{"【选项】\n" + options_str if options_str else ""}

请严格按以下 JSON 格式输出（公式用 LaTeX $...$）：
{{
  "answer": "简洁明确的标准答案（单选填单个字母如 A；多选填多个字母如 ABD；填空多空用 || 分隔）",
  "analysis": "清晰的解题推导过程与关键结论",
  "rubric": "如果是简答或画图题，给出3~5条具体采分点",
  "confidence": "high | medium | low",
  "note": "如果有容易出错的前提或题干可能有歧义/缺图，在此提示"
}}"""

    content: Any
    if img_data_url:
        content = [
            {"type": "text", "text": user_text},
            {"type": "image_url", "image_url": {"url": img_data_url}},
        ]
    else:
        content = user_text

    resp = _create_chat_completion(
        client,
        model=model,
        messages=[
            {
                "role": "system",
                "content": "你是严谨的高校电子信息工程课程助教（擅长电路、模电、数电、数据结构）。请仔细核算每一步推导，避免计算错误。",
            },
            {"role": "user", "content": content},
        ],
        temperature=0.1,
        fast_mode=_fast_mode_enabled(settings, fast_mode_override),
    )
    raw = resp.choices[0].message.content or "{}"
    data = _extract_json_block(raw)
    return {
        "answer": str(data.get("answer", "")).strip(),
        "analysis": str(data.get("analysis", "")).strip(),
        "rubric": str(data.get("rubric", "")).strip(),
        "confidence": str(data.get("confidence", "medium")),
        "note": str(data.get("note", "")).strip(),
        "model": model,
    }


def grade_subjective_submission(
    question: dict[str, Any],
    user_text: str = "",
    drawing_png_bytes: Optional[bytes] = None,
    model_override: Optional[str] = None,
    fast_mode_override: Optional[bool] = None,
) -> dict[str, Any]:
    client, settings = _build_client()
    max_side = int(settings.get("max_image_size", "1200") or 1200)
    prefer_jpeg = _prefer_jpeg(settings)
    model = (model_override or settings.get("grading_model") or "qwen3-vl-flash").strip()

    q_img_url = _media_url_to_data_url(
        question.get("image_path", ""), max_side=max_side, prefer_jpeg=prefer_jpeg
    )
    student_img_url = (
        _bytes_to_data_url(drawing_png_bytes, max_side=max_side, prefer_jpeg=prefer_jpeg)
        if drawing_png_bytes
        else None
    )

    is_drawing = question.get("qtype") == "drawing"
    is_fill = question.get("qtype") == "fill"
    if is_fill:
        rubric_block = question.get("rubric") or "（这是填空题的手写作答：重点核对最终答案；等价表达式、合理符号/单位按正确处理，不因缺少解题过程扣分。）"
    else:
        rubric_block = question.get("rubric") or "（题库未提供细则，请按高校专业课标准合理拆分采分点）"
    qtype_label = "画图题" if is_drawing else ("填空题（手写答案）" if is_fill else "简答/计算/代码题")
    task_note = (
        "- 这是填空题的手写作答：只需核对最终答案是否正确；等价形式、符号顺序、单位或合理近似值应按正确/错误认真判断，不要因为学生没有写出推导过程而扣分。\n"
        if is_fill
        else ""
    )
    ref_answer = question.get("answer") or "（题库未提供参考答案，请先自行准确求解后再对比判分）"

    instruction = f"""请批改学生的作答。你必须严格遵守**“先转录识别 → 再逐点核验 → 最后打分”**的流程：

【学科】{question.get("subject")}
【题型】{qtype_label}
【题干】{question.get("prompt")}
【参考答案】{ref_answer}
【评分细则】{rubric_block}
【学生文字作答】{user_text.strip() or "（无文字作答，请查看手写/画图附件）"}

图片说明：
- {"第1张图为【原题配图】，" if q_img_url else ""}{"附带的最后1张图为【学生数位板作答截图】。" if student_img_url else "本次无学生手写图片。"}
{task_note}

请特别关注：
- 电路/模电题：拓扑连接关系（串并联、接地、节点标号）、运放正负输入端极性、二极管/电流源方向、关键公式符号及单位、波形拐点/幅值/相位。
- 数据结构题：树/图结点值与边方向、指针指向、平衡旋转后的结构、遍历序列、代码边界条件与时间复杂度。
- 对字迹略歪或手绘线条不直要宽容；但对**原理性/拓扑性/符号正负号错误**必须严格指出。

严格只输出合法 JSON 对象：
{{
  "recognized_content": "先客观复述你从学生画图/手写内容中识别到的关键文字、公式、拓扑连接或图形结构（方便学生核对是否看错）",
  "score": 85,
  "max_score": 100,
  "is_correct": true,
  "rubric_breakdown": [
    {{
      "point": "采分点名称",
      "status": "correct | partial | wrong",
      "comment": "简短说明得分/扣分依据"
    }}
  ],
  "mistakes": ["主要错误或遗漏点1", "主要错误2"],
  "feedback": "有针对性的改进建议与知识点提醒",
  "model_solution": "简明正确的参考解答步骤（公式用 LaTeX $...$）"
}}"""

    content: list[dict[str, Any]] = [{"type": "text", "text": instruction}]
    if q_img_url:
        content.append({"type": "text", "text": "【原题配图】如下："})
        content.append({"type": "image_url", "image_url": {"url": q_img_url}})
    if student_img_url:
        content.append({"type": "text", "text": "【学生数位板作答截图】如下："})
        content.append({"type": "image_url", "image_url": {"url": student_img_url}})

    resp = _create_chat_completion(
        client,
        model=model,
        messages=[
            {
                "role": "system",
                "content": (
                    "你是严格但公正的电子信息工程专业课阅卷老师。擅长批改电路分析、模拟电子技术、数据结构的手写解答、填空题答案和手绘图。"
                    "先描述你真正看到的笔迹和图形，不要臆测；输出合法 JSON。"
                ),
            },
            {"role": "user", "content": content},
        ],
        temperature=0.1,
        fast_mode=_fast_mode_enabled(settings, fast_mode_override),
    )
    raw = resp.choices[0].message.content or "{}"
    data = _extract_json_block(raw)
    score = float(data.get("score", 0))
    max_score = float(data.get("max_score", 100) or 100)
    is_correct = bool(data.get("is_correct", score >= max_score * 0.8))
    return {
        "recognized_content": str(data.get("recognized_content", "")).strip(),
        "score": round(score, 1),
        "max_score": round(max_score, 1),
        "is_correct": is_correct,
        "rubric_breakdown": data.get("rubric_breakdown") or [],
        "mistakes": data.get("mistakes") or [],
        "feedback": str(data.get("feedback", "")).strip(),
        "model_solution": str(data.get("model_solution", "")).strip(),
        "model": model,
    }


def appeal_regrade_submission(
    question: dict[str, Any],
    attempt: dict[str, Any],
    user_explanation: str,
    model_override: Optional[str] = None,
    fast_mode_override: Optional[bool] = None,
) -> dict[str, Any]:
    """
    Re-examine a graded submission after the student explains which part was misread.
    Must stay objective: acknowledge real OCR/vision misreads and adjust score fairly,
    but firmly stand by technical errors if the student's clarified answer is still wrong.
    """
    client, settings = _build_client()
    max_side = int(settings.get("max_image_size", "1200") or 1200)
    prefer_jpeg = _prefer_jpeg(settings)
    model = (model_override or settings.get("grading_model") or "qwen3-vl-flash").strip()

    q_img_url = _media_url_to_data_url(
        question.get("image_path", ""), max_side=max_side, prefer_jpeg=prefer_jpeg
    )
    student_img_url = _media_url_to_data_url(
        attempt.get("drawing_path", ""), max_side=max_side, prefer_jpeg=prefer_jpeg
    )

    prev_fb = attempt.get("ai_feedback") or {}
    history = prev_fb.get("appeal_history") or []
    history_lines = []
    for i, turn in enumerate(history[-4:], start=1):
        history_lines.append(
            f"第{i}轮学生说明：{turn.get('user_note', '')}\n"
            f"第{i}轮老师复核回复：{turn.get('reply', '')}（建议得分：{turn.get('suggested_score')}）"
        )
    history_block = "\n".join(history_lines) if history_lines else "（这是学生第一次提出复核）"

    instruction = f"""学生对你刚才的判卷提出了**识别纠错 / 复核请求**。请你**重新仔细查看原图**并客观评判：

【学科】{question.get("subject")}
【题干】{question.get("prompt")}
【参考答案】{question.get("answer") or "（无）"}
【评分细则】{question.get("rubric") or "（按高校专业课标准合理打分）"}
【学生提交的文字作答】{attempt.get("user_answer_text") or "（无文字作答）"}

【你上一次的判卷结果】
- 原得分：{attempt.get("score")} / {attempt.get("max_score", 100)}
- 原识别到的内容：{prev_fb.get("recognized_content", "（无）")}
- 原扣分点：{json.dumps(prev_fb.get("mistakes", []), ensure_ascii=False)}

【历史复核对话】
{history_block}

【学生本轮解释 / 指出的识别错误】
{user_explanation.strip()}

复核原则（非常重要）：
1. **客观核实原图**：如果原图/文字确实支持学生的说法（确实是你看漏了负号、看错下标、看反箭头、误判了连接关系），请坦诚认错、更新 `recognized_content` 并重新公正打分（`accepted_correction: true`）。
2. **绝不盲目顺从**：如果学生在解释后的公式、极性、拓扑结构或思路**本身依然有原理错误**，或与原图明显不符，请明确但温和地指出为什么不能加分/不能判全对（`accepted_correction: false` 或给出合理的中间部分分）。

严格只输出合法 JSON 对象：
{{
  "accepted_correction": true,
  "reply": "直接回应学生的解释：说明你重新核对后确认哪部分看错了（或哪部分依然存在错误）以及调分理由",
  "recognized_content": "修正后的作答识别描述",
  "suggested_score": 90,
  "max_score": 100,
  "suggested_is_correct": true,
  "rubric_breakdown": [
    {{
      "point": "采分点名称",
      "status": "correct | partial | wrong",
      "comment": "复核后的依据"
    }}
  ],
  "mistakes": ["复核后仍存在的错误（若无则空数组 []）"],
  "feedback": "更新后的学习建议"
}}"""

    content: list[dict[str, Any]] = [{"type": "text", "text": instruction}]
    if q_img_url:
        content.append({"type": "text", "text": "【原题配图】："})
        content.append({"type": "image_url", "image_url": {"url": q_img_url}})
    if student_img_url:
        content.append({"type": "text", "text": "【学生数位板作答原图】（请重点重新核对学生指出的位置）："})
        content.append({"type": "image_url", "image_url": {"url": student_img_url}})

    resp = _create_chat_completion(
        client,
        model=model,
        messages=[
            {
                "role": "system",
                "content": (
                    "你是公正、实事求是的电子信息工程专业课阅卷老师。面对学生的复核申诉，"
                    "看错笔迹就爽快承认并重新核分；专业概念仍有错就坚持原则讲清楚。只输出合法 JSON。"
                ),
            },
            {"role": "user", "content": content},
        ],
        temperature=0.1,
        fast_mode=_fast_mode_enabled(settings, fast_mode_override),
    )
    raw = resp.choices[0].message.content or "{}"
    data = _extract_json_block(raw)
    suggested_score = float(data.get("suggested_score", attempt.get("score") or 0))
    max_score = float(data.get("max_score", 100) or 100)
    suggested_is_correct = bool(
        data.get("suggested_is_correct", suggested_score >= max_score * 0.8)
    )

    return {
        "user_note": user_explanation.strip(),
        "accepted_correction": bool(data.get("accepted_correction", False)),
        "reply": str(data.get("reply", "")).strip(),
        "recognized_content": str(data.get("recognized_content", "")).strip(),
        "suggested_score": round(suggested_score, 1),
        "max_score": round(max_score, 1),
        "suggested_is_correct": suggested_is_correct,
        "rubric_breakdown": data.get("rubric_breakdown") or [],
        "mistakes": data.get("mistakes") or [],
        "feedback": str(data.get("feedback", "")).strip(),
        "model": model,
        "created_at": now_iso(),
    }
