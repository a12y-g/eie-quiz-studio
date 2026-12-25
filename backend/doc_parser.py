import io
import time
import uuid
from pathlib import Path
from typing import Any, Optional

import fitz  # PyMuPDF
from PIL import Image
from docx import Document as DocxDocument

from db import IMAGES_DIR, UPLOADS_DIR


def save_upload_file(filename: str, content: bytes) -> Path:
    suffix = Path(filename).suffix.lower() or ".bin"
    safe_name = f"{uuid.uuid4().hex}{suffix}"
    target = UPLOADS_DIR / safe_name
    target.write_bytes(content)
    return target


def get_pdf_page_count(pdf_path: Path) -> int:
    with fitz.open(str(pdf_path)) as doc:
        return len(doc)


def render_pdf_page(pdf_path: Path, page_index: int, zoom: float = 2.0) -> bytes:
    """Render a 0-based PDF page to PNG bytes."""
    with fitz.open(str(pdf_path)) as doc:
        if page_index < 0 or page_index >= len(doc):
            raise ValueError(f"页码超出范围: {page_index + 1} (共 {len(doc)} 页)")
        page = doc.load_page(page_index)
        mat = fitz.Matrix(zoom, zoom)
        pix = page.get_pixmap(matrix=mat, alpha=False)
        return pix.tobytes("png")


def _sample_pdf_page_indices(page_count: int, limit: int = 24) -> list[int]:
    if page_count <= 0:
        return []
    if page_count <= limit:
        return list(range(page_count))
    first = list(range(min(4, page_count)))
    rest = limit - len(first)
    candidates = list(range(4, page_count))
    step = max(1, len(candidates) / float(rest))
    picked = [candidates[min(len(candidates) - 1, int(i * step))] for i in range(rest)]
    return sorted(set(first + picked))


def get_pdf_text_layer_info(pdf_path: Path, limit: int = 24) -> dict[str, Any]:
    """
    Cheap local check whether a PDF has a usable text layer (no OCR / no API).
    Used to offer the fast text-only import path for pure-text question banks.
    """
    with fitz.open(str(pdf_path)) as doc:
        page_count = len(doc)
        indices = _sample_pdf_page_indices(page_count, limit)
        text_pages = 0
        image_pages = 0
        chars = 0
        for idx in indices:
            try:
                page = doc.load_page(idx)
                text = page.get_text("text") or ""
                if len(text.strip()) >= 30:
                    text_pages += 1
                    chars += len(text)
                if page.get_images(full=False):
                    image_pages += 1
            except Exception:
                continue
    sampled = len(indices)
    text_ratio = (text_pages / sampled) if sampled else 0.0
    fast_available = sampled > 0 and text_pages > 0 and text_ratio >= 0.5
    # Raster figures usually mean circuit/waveform/tree diagrams; keep the
    # vision path as the recommended default for those.
    recommended = "text" if fast_available and image_pages == 0 else "vision"
    return {
        "page_count": page_count,
        "sampled_pages": sampled,
        "text_pages": text_pages,
        "image_pages": image_pages,
        "text_chars": chars,
        "is_scanned": sampled > 0 and text_pages == 0,
        "text_fast_available": fast_available,
        "recommended_mode": recommended,
    }


def extract_pdf_pages_text(
    pdf_path: Path,
    start_page: int,
    end_page: int,
) -> list[tuple[int, str]]:
    """Extract selectable page text (1-based, inclusive) from a PDF."""
    with fitz.open(str(pdf_path)) as doc:
        total = len(doc)
        start = max(1, start_page)
        end = min(total, end_page)
        if start > end:
            return []
        return [
            (page_no, doc.load_page(page_no - 1).get_text("text") or "")
            for page_no in range(start, end + 1)
        ]


def crop_normalized_bbox(
    page_png_bytes: bytes,
    bbox: list[float] | tuple[float, float, float, float],
    pad_ratio: float = 0.015,
) -> Optional[str]:
    """
    Crop a region using normalized [ymin, xmin, ymax, xmax] in 0..1000 coordinates.
    Returns relative media URL path like '/media/images/xxx.png'.
    """
    if not bbox or len(bbox) != 4:
        return None
    try:
        ymin, xmin, ymax, xmax = [float(v) for v in bbox]
    except (TypeError, ValueError):
        return None
    if ymax <= ymin or xmax <= xmin:
        return None

    img = Image.open(io.BytesIO(page_png_bytes)).convert("RGB")
    w, h = img.size
    pad_x = int(w * pad_ratio)
    pad_y = int(h * pad_ratio)

    left = max(0, int(w * xmin / 1000.0) - pad_x)
    top = max(0, int(h * ymin / 1000.0) - pad_y)
    right = min(w, int(w * xmax / 1000.0) + pad_x)
    bottom = min(h, int(h * ymax / 1000.0) + pad_y)

    if right - left < 24 or bottom - top < 24:
        return None

    cropped = img.crop((left, top, right, bottom))
    fname = f"crop_{uuid.uuid4().hex[:12]}.png"
    out_path = IMAGES_DIR / fname
    cropped.save(out_path, format="PNG", optimize=True)
    return f"/media/images/{fname}"


def try_convert_word_to_pdf_windows(word_path: Path) -> Optional[Path]:
    """
    Try converting .doc/.docx to .pdf using installed Microsoft Word via COM (pywin32).
    Returns None cleanly if Word or pywin32 is not installed.
    """
    try:
        import pythoncom  # type: ignore
        import win32com.client  # type: ignore
    except ImportError:
        return None

    pdf_out = word_path.with_suffix(".converted.pdf")
    pythoncom.CoInitialize()
    word = None
    try:
        word = win32com.client.DispatchEx("Word.Application")
        word.Visible = False
        word.DisplayAlerts = 0
        doc = word.Documents.Open(str(word_path.resolve()), ReadOnly=True)
        # 17 = wdFormatPDF
        doc.SaveAs(str(pdf_out.resolve()), FileFormat=17)
        doc.Close(False)
        if pdf_out.exists() and pdf_out.stat().st_size > 0:
            return pdf_out
        return None
    except Exception:
        return None
    finally:
        if word is not None:
            try:
                word.Quit()
            except Exception:
                pass
        pythoncom.CoUninitialize()


def extract_docx_blocks(docx_path: Path) -> dict[str, Any]:
    """
    Fallback parser for .docx when PDF conversion isn't available.
    Extracts text paragraphs, tables, and embedded images in document order.
    """
    doc = DocxDocument(str(docx_path))
    texts: list[str] = []
    saved_images: list[str] = []

    # Save embedded images from document relationships
    rel_to_url: dict[str, str] = {}
    for rel_id, rel in doc.part.rels.items():
        if "image" in rel.reltype:
            blob = rel.target_part.blob
            ext = Path(rel.target_part.partname).suffix.lower() or ".png"
            if ext not in (".png", ".jpg", ".jpeg", ".bmp", ".gif", ".webp"):
                ext = ".png"
            fname = f"docx_{uuid.uuid4().hex[:10]}{ext}"
            out_path = IMAGES_DIR / fname
            out_path.write_bytes(blob)
            url = f"/media/images/{fname}"
            rel_to_url[rel_id] = url
            saved_images.append(url)

    # Walk body elements to keep approximate paragraph/image ordering
    ns_blip = "{http://schemas.openxmlformats.org/drawingml/2006/main}blip"
    ns_embed = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}embed"

    for p in doc.paragraphs:
        line = p.text.strip()
        img_refs = []
        for blip in p._element.iter(ns_blip):
            rid = blip.get(ns_embed)
            if rid and rid in rel_to_url:
                img_refs.append(rel_to_url[rid])
        if line:
            texts.append(line)
        for url in img_refs:
            texts.append(f"[图片: {url}]")

    for table in doc.tables:
        rows_txt = []
        for row in table.rows:
            cells = [c.text.strip().replace("\n", " ") for c in row.cells]
            rows_txt.append(" | ".join(cells))
        if rows_txt:
            texts.append("\n".join(rows_txt))

    return {
        "text": "\n".join(texts),
        "images": saved_images,
    }


def cleanup_stale_uploads(
    max_age_hours: float = 24.0,
    keep_names: Optional[set[str]] = None,
) -> int:
    """Remove temporary upload files older than max_age_hours.

    ``keep_names`` protects source files that imported questions still
    reference, so long-lived bank questions remain available for AI review.
    """
    cutoff = time.time() - max_age_hours * 3600.0
    removed = 0
    for p in UPLOADS_DIR.glob("*"):
        if not p.is_file():
            continue
        if keep_names and p.name in keep_names:
            continue
        try:
            if p.stat().st_mtime < cutoff:
                p.unlink(missing_ok=True)
                removed += 1
        except OSError:
            pass
    return removed


def chunk_text(text: str, max_chars: int = 12000) -> list[str]:
    """Split long document text along line boundaries so no content is silently dropped."""
    cleaned = (text or "").strip()
    if not cleaned:
        return []
    if len(cleaned) <= max_chars:
        return [cleaned]
    chunks: list[str] = []
    cur_lines: list[str] = []
    cur_len = 0
    for line in cleaned.splitlines():
        line_len = len(line) + 1
        if cur_lines and cur_len + line_len > max_chars:
            chunks.append("\n".join(cur_lines))
            cur_lines = []
            cur_len = 0
        # If a single line is itself huge, slice it safely
        if len(line) > max_chars:
            for start in range(0, len(line), max_chars):
                chunks.append(line[start : start + max_chars])
        else:
            cur_lines.append(line)
            cur_len += line_len
    if cur_lines:
        chunks.append("\n".join(cur_lines))
    return chunks


def resize_image_bytes(raw_bytes: bytes, max_side: int = 1400, fmt: str = "PNG") -> tuple[bytes, str]:
    """Resize image preserving aspect ratio so long edge <= max_side."""
    img = Image.open(io.BytesIO(raw_bytes))
    if img.mode in ("RGBA", "LA", "P"):
        bg = Image.new("RGB", img.size, (255, 255, 255))
        if img.mode == "P":
            img = img.convert("RGBA")
        bg.paste(img, mask=img.split()[-1] if "A" in img.mode else None)
        img = bg
    elif img.mode != "RGB":
        img = img.convert("RGB")

    w, h = img.size
    longest = max(w, h)
    if longest > max_side:
        scale = max_side / float(longest)
        img = img.resize((int(w * scale), int(h * scale)), Image.Resampling.LANCZOS)

    buf = io.BytesIO()
    if fmt.upper() == "JPEG":
        img.save(buf, format="JPEG", quality=88, optimize=True)
        return buf.getvalue(), "image/jpeg"
    img.save(buf, format="PNG", optimize=True)
    return buf.getvalue(), "image/png"
