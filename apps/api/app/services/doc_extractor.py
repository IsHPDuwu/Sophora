from __future__ import annotations

import io
import re
import zipfile
from typing import Any

from docx import Document
from PIL import Image

CJK_CHAR_RE = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]")
ASCII_WORD_RE = re.compile(r"[A-Za-z0-9]+")


def count_editorial_words(text: str) -> int:
    """Count Chinese characters plus English/numeric words."""
    cjk = len(CJK_CHAR_RE.findall(text))
    ascii_words = len(ASCII_WORD_RE.findall(text))
    return cjk + ascii_words


def parse_docx_bytes(data: bytes) -> tuple[str, list[dict[str, Any]]]:
    """Extract clean Markdown and embedded media images from a .docx file."""
    doc = Document(io.BytesIO(data))
    md_lines: list[str] = []
    for para in doc.paragraphs:
        txt = para.text.strip()
        if not txt:
            continue
        style_name = (para.style.name or "").lower() if para.style else ""
        if "heading 1" in style_name or "title" in style_name:
            md_lines.append(f"# {txt}")
        elif "heading 2" in style_name:
            md_lines.append(f"## {txt}")
        elif "heading 3" in style_name:
            md_lines.append(f"### {txt}")
        else:
            md_lines.append(txt)

    clean_md = "\n\n".join(md_lines)

    # Extract embedded images from word/media/ inside the docx zip
    embedded_images: list[dict[str, Any]] = []
    try:
        with zipfile.ZipFile(io.BytesIO(data)) as zf:
            for member in zf.namelist():
                if member.startswith("word/media/") and not member.endswith("/"):
                    raw_img = zf.read(member)
                    fname = member.rsplit("/", 1)[-1]
                    meta = inspect_image_bytes(raw_img, fname)
                    meta["raw_bytes"] = raw_img
                    embedded_images.append(meta)
    except Exception:  # noqa: BLE001
        pass

    return clean_md, embedded_images


def inspect_image_bytes(data: bytes, filename: str) -> dict[str, Any]:
    width, height, mode = 0, 0, "UNKNOWN"
    try:
        with Image.open(io.BytesIO(data)) as img:
            width, height = img.size
            mode = img.mode
    except Exception:  # noqa: BLE001
        pass
    return {
        "filename": filename,
        "width": width,
        "height": height,
        "long_edge": max(width, height),
        "short_edge": min(width, height),
        "mode": mode,
        "file_size": len(data),
    }


def build_doc_preflight_target(
    clean_markdown: str,
    attachments_meta: list[dict[str, Any]],
    filename: str = "submission.md",
) -> dict[str, Any]:
    paragraphs: list[dict[str, Any]] = []
    raw_paras = [p.strip() for p in re.split(r"\n\s*\n", clean_markdown) if p.strip()]
    for idx, p in enumerate(raw_paras, start=1):
        paragraphs.append(
            {
                "index": idx,
                "text": p,
                "word_count": count_editorial_words(p),
            }
        )

    images = []
    for att in attachments_meta or []:
        w = int(att.get("width") or 0)
        h = int(att.get("height") or 0)
        images.append(
            {
                "filename": att.get("filename", ""),
                "width": w,
                "height": h,
                "long_edge": max(w, h),
                "short_edge": min(w, h),
                "mode": att.get("mode", "UNKNOWN"),
                "file_size": int(att.get("file_size") or 0),
                "caption": att.get("caption", ""),
            }
        )

    total_words = count_editorial_words(clean_markdown)
    return {
        "type": "doc",
        "filename": filename,
        "word_count": total_words,
        "char_count_no_spaces": len(re.sub(r"\s+", "", clean_markdown)),
        "paragraph_count": len(paragraphs),
        "paragraphs": paragraphs,
        "full_text": clean_markdown,
        "images": images,
    }
