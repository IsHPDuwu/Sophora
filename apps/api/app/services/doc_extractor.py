from __future__ import annotations

import io
import posixpath
import re
import zipfile
from typing import Any

from docx import Document
from PIL import Image

CJK_CHAR_RE = re.compile(r"[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]")
ASCII_WORD_RE = re.compile(r"[A-Za-z0-9]+")

# Archive & embedded asset safety limits against ZIP bombs and ZIP slip
MAX_DOCX_BYTES = 50 * 1024 * 1024
MAX_DOCX_ZIP_ENTRIES = 2000
MAX_DOCX_ENTRY_UNCOMPRESSED_BYTES = 64 * 1024 * 1024
MAX_DOCX_XML_ENTRY_BYTES = 32 * 1024 * 1024
MAX_DOCX_TOTAL_UNCOMPRESSED_BYTES = 200 * 1024 * 1024
MAX_EMBEDDED_IMAGES = 100
MAX_EMBEDDED_IMAGE_BYTES = 30 * 1024 * 1024
_ZIP_READ_CHUNK_SIZE = 64 * 1024


def _is_safe_zip_member_name(name: str) -> bool:
    if not name or "\x00" in name or "\\" in name:
        return False
    if name.startswith("/"):
        return False
    parts = name.split("/")
    if any(part == ".." for part in parts):
        return False
    normalized = posixpath.normpath(name)
    if normalized.startswith("/") or normalized == ".." or normalized.startswith("../"):
        return False
    return True


def read_zip_member_bounded(
    zf: zipfile.ZipFile,
    member: str | zipfile.ZipInfo,
    max_bytes: int,
) -> bytes:
    """Read a single ZIP entry while strictly enforcing an uncompressed byte ceiling."""
    chunks: list[bytes] = []
    total = 0
    with zf.open(member, "r") as stream:
        while True:
            chunk = stream.read(min(_ZIP_READ_CHUNK_SIZE, max_bytes - total + 1))
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise ValueError("压缩包内部文件解压体积超限，疑似异常压缩炸弹")
            chunks.append(chunk)
    return b"".join(chunks)


def validate_docx_archive(data: bytes) -> None:
    """Validate that `data` is a safe, well-formed .docx ZIP archive free of ZIP slip / bombs."""
    if not data:
        raise ValueError("上传的 .docx 文件内容为空")
    if len(data) > MAX_DOCX_BYTES:
        raise ValueError("单个 .docx 文稿文件不可超过 50MB")

    try:
        zf = zipfile.ZipFile(io.BytesIO(data), "r")
    except Exception:  # noqa: BLE001
        raise ValueError(
            "无法解析该 .docx 文件，请确认上传的是标准 .docx 格式文档（不支持旧版 .doc 或重命名文件）"
        ) from None

    with zf:
        entries = zf.infolist()
        if len(entries) > MAX_DOCX_ZIP_ENTRIES:
            raise ValueError("该 .docx 文件内部条目数量异常超限，已拒绝解析")

        names: set[str] = set()
        declared_total = 0
        for info in entries:
            name = info.filename
            if not _is_safe_zip_member_name(name):
                raise ValueError("检测到 .docx 压缩包内包含非法路径条目，已拒绝处理")
            names.add(name)

            is_xml = name.lower().endswith((".xml", ".rels"))
            entry_limit = MAX_DOCX_XML_ENTRY_BYTES if is_xml else MAX_DOCX_ENTRY_UNCOMPRESSED_BYTES
            if info.file_size > entry_limit:
                raise ValueError("该 .docx 文件包含体积异常的内部条目，已拒绝解析")
            declared_total += info.file_size
            if declared_total > MAX_DOCX_TOTAL_UNCOMPRESSED_BYTES:
                raise ValueError("该 .docx 文件解压总体积超过安全上限（200MB），已拒绝解析")

        if "word/document.xml" not in names or "[Content_Types].xml" not in names:
            raise ValueError(
                "文件内容不是有效的 Word (.docx) 文档，请使用 Microsoft Word / WPS 另存为 .docx 后重试"
            )

        # Verify actual decompressed byte budget against spoofed ZIP headers
        actual_total = 0
        try:
            for info in entries:
                if info.is_dir():
                    continue
                is_xml = info.filename.lower().endswith((".xml", ".rels"))
                entry_limit = (
                    MAX_DOCX_XML_ENTRY_BYTES if is_xml else MAX_DOCX_ENTRY_UNCOMPRESSED_BYTES
                )
                remaining_budget = MAX_DOCX_TOTAL_UNCOMPRESSED_BYTES - actual_total
                allowed = min(entry_limit, remaining_budget)
                entry_read = 0
                with zf.open(info, "r") as stream:
                    while True:
                        chunk = stream.read(min(_ZIP_READ_CHUNK_SIZE, allowed - entry_read + 1))
                        if not chunk:
                            break
                        entry_read += len(chunk)
                        if entry_read > allowed:
                            raise ValueError(
                                "该 .docx 文件实际解压体积超过安全上限，疑似压缩炸弹"
                            )
                actual_total += entry_read
        except ValueError:
            raise
        except Exception:  # noqa: BLE001
            raise ValueError(
                "无法解压该 .docx 文件内容，文件可能已损坏或加密，请重新另存为标准 .docx 后重试"
            ) from None


def count_editorial_words(text: str) -> int:
    """Count Chinese characters plus English/numeric words."""
    cjk = len(CJK_CHAR_RE.findall(text))
    ascii_words = len(ASCII_WORD_RE.findall(text))
    return cjk + ascii_words


def parse_docx_bytes(
    data: bytes,
    *,
    extract_images: bool = True,
) -> tuple[str, list[dict[str, Any]]]:
    """Extract clean Markdown and optionally embedded media images from a validated .docx file."""
    validate_docx_archive(data)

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
    if extract_images:
        try:
            with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
                for info in zf.infolist():
                    member = info.filename
                    if (
                        info.is_dir()
                        or not member.startswith("word/media/")
                        or not _is_safe_zip_member_name(member)
                    ):
                        continue
                    if len(embedded_images) >= MAX_EMBEDDED_IMAGES:
                        break
                    try:
                        raw_img = read_zip_member_bounded(zf, info, MAX_EMBEDDED_IMAGE_BYTES)
                    except ValueError:
                        continue
                    if not raw_img:
                        continue
                    fname = member.rsplit("/", 1)[-1]
                    if not fname:
                        continue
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
