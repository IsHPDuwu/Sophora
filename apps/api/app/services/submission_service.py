from __future__ import annotations

import io
import json
import mimetypes
import re
import zipfile
from datetime import UTC, datetime
from typing import Any
from uuid import uuid4

from sqlalchemy.ext.asyncio import AsyncSession

from app.core.storage import get_storage
from app.models.submissions import Submission, SubmissionVersion
from app.services.doc_extractor import (
    count_editorial_words,
    inspect_image_bytes,
    parse_docx_bytes,
)


def safe_filename(name: str) -> str:
    cleaned = re.sub(r"[^\w.\-\u4e00-\u9fff]+", "_", (name or "").strip())
    # Strip leading dots/underscores and collapse repeated dots to avoid "." / ".." / hidden paths
    cleaned = re.sub(r"\.{2,}", ".", cleaned).lstrip("._-")
    if not cleaned or cleaned in {".", ".."}:
        return "file.bin"
    if len(cleaned) > 160:
        stem, dot, ext = cleaned.rpartition(".")
        if dot and 0 < len(ext) <= 16:
            cleaned = f"{stem[: 160 - len(ext) - 1]}.{ext}"
        else:
            cleaned = cleaned[:160]
    return cleaned or "file.bin"


def _bounded_submission_key(prefix: str, fname: str, max_len: int = 250) -> str:
    avail = max(16, max_len - len(prefix))
    if len(fname) <= avail:
        return f"{prefix}{fname}"
    stem, dot, ext = fname.rpartition(".")
    if dot and 0 < len(ext) <= 16 and avail > len(ext) + 2:
        return f"{prefix}{stem[: avail - len(ext) - 1]}.{ext}"
    return f"{prefix}{fname[:avail]}"


def is_valid_submission_key(submission_id: str, key: str | None) -> bool:
    if not key or not isinstance(key, str):
        return False
    if ".." in key or "\\" in key or key.startswith("/"):
        return False
    return key.startswith(f"submissions/{submission_id}/")


def ingest_submission_files(
    submission_id: str,
    version_num: int,
    manuscript_bytes: bytes | None,
    manuscript_filename: str | None,
    raw_markdown: str | None,
    image_files: list[tuple[str, bytes, str]],
) -> tuple[str | None, str, int, list[dict[str, Any]]]:
    """Store uploaded source manuscript & original images in sophora-drafts and return parsed metadata."""
    storage = get_storage()
    source_file_key: str | None = None
    clean_markdown = (raw_markdown or "").strip()
    attachments_meta: list[dict[str, Any]] = []

    if manuscript_bytes and manuscript_filename:
        sname = safe_filename(manuscript_filename)
        lower_sname = sname.lower()
        source_file_key = _bounded_submission_key(
            f"submissions/{submission_id}/v{version_num}/", sname
        )
        if lower_sname.endswith(".docx"):
            ctype = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        elif lower_sname.endswith(".doc"):
            ctype = "application/msword"
        else:
            ctype = "text/markdown; charset=utf-8"
        storage.put_bytes(storage.bucket_drafts, source_file_key, manuscript_bytes, ctype)

        if lower_sname.endswith(".docx"):
            parsed_md, embedded_images = parse_docx_bytes(manuscript_bytes)
            if not clean_markdown:
                clean_markdown = parsed_md
            for idx, emb in enumerate(embedded_images, start=1):
                img_name = safe_filename(emb["filename"])
                img_key = _bounded_submission_key(
                    f"submissions/{submission_id}/v{version_num}/embedded_{idx:02d}_{uuid4().hex[:6]}_",
                    img_name,
                )
                raw_img = emb.pop("raw_bytes", b"")
                if raw_img:
                    guessed_ct = mimetypes.guess_type(img_name)[0] or "image/png"
                    storage.put_bytes(storage.bucket_drafts, img_key, raw_img, guessed_ct)
                    attachments_meta.append(
                        {
                            "filename": img_name,
                            "file_key": img_key,
                            "width": emb.get("width", 0),
                            "height": emb.get("height", 0),
                            "mode": emb.get("mode", "UNKNOWN"),
                            "file_size": emb.get("file_size", len(raw_img)),
                            "caption": "",
                        }
                    )
        elif not lower_sname.endswith(".doc"):
            if not clean_markdown:
                clean_markdown = manuscript_bytes.decode("utf-8", errors="replace").strip()

    for idx, (orig_name, img_bytes, content_type) in enumerate(image_files, start=1):
        if not img_bytes:
            continue
        iname = safe_filename(orig_name)
        img_key = _bounded_submission_key(
            f"submissions/{submission_id}/v{version_num}/img_{idx:02d}_{uuid4().hex[:6]}_",
            iname,
        )
        storage.put_bytes(
            storage.bucket_drafts,
            img_key,
            img_bytes,
            content_type or "application/octet-stream",
        )
        meta = inspect_image_bytes(img_bytes, iname)
        attachments_meta.append(
            {
                "filename": iname,
                "file_key": img_key,
                "width": meta["width"],
                "height": meta["height"],
                "mode": meta["mode"],
                "file_size": meta["file_size"],
                "caption": "",
            }
        )

    word_count = count_editorial_words(clean_markdown)
    return source_file_key, clean_markdown, word_count, attachments_meta


async def build_locked_asset_bundle(
    db: AsyncSession,
    submission: Submission,
    version: SubmissionVersion,
    issue_code: str = "POOL",
) -> str:
    """Create immutable 《排版素材包》 ZIP in sophora-archive at packages/{issue_code}/{submission_id}/locked_bundle.zip."""
    storage = get_storage()
    buf = io.BytesIO()

    metadata = {
        "submission_id": str(submission.id),
        "title": submission.title,
        "subtitle": submission.subtitle,
        "author_name": submission.author_name,
        "author_contact": submission.author_contact,
        "version_num": version.version_num,
        "word_count": version.word_count,
        "locked_at": datetime.now(UTC).isoformat(),
        "attachments": [
            {
                "filename": att.get("filename"),
                "width": att.get("width"),
                "height": att.get("height"),
                "mode": att.get("mode"),
                "caption": att.get("caption", ""),
            }
            for att in (version.attachments_meta or [])
        ],
    }

    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        header_md = f"# {submission.title}\n"
        if submission.subtitle:
            header_md += f"## {submission.subtitle}\n"
        header_md += f"\n> 作者：{submission.author_name} · 字数：{version.word_count} · 定稿版本：v{version.version_num}\n\n---\n\n"
        zf.writestr("manuscript.md", (header_md + version.clean_markdown).encode("utf-8"))
        zf.writestr(
            "metadata.json",
            json.dumps(metadata, ensure_ascii=False, indent=2).encode("utf-8"),
        )

        # Include original manuscript file if present
        sub_id_str = str(submission.id)
        if (
            version.source_file_key
            and is_valid_submission_key(sub_id_str, version.source_file_key)
            and storage.object_exists(storage.bucket_drafts, version.source_file_key)
        ):
            orig_name = safe_filename(version.source_file_key.rsplit("/", 1)[-1])
            raw_src = storage.get_bytes(storage.bucket_drafts, version.source_file_key)
            zf.writestr(f"source/{orig_name}", raw_src)

        # Include all original high-res images
        used_names: set[str] = set()
        for att in version.attachments_meta or []:
            fkey = att.get("file_key")
            if not is_valid_submission_key(sub_id_str, str(fkey) if fkey else None):
                continue
            base_fname = safe_filename(str(att.get("filename") or "image.bin"))
            fname = base_fname
            suffix = 1
            while fname in used_names:
                stem, dot, ext = base_fname.rpartition(".")
                fname = f"{stem}_{suffix}.{ext}" if dot else f"{base_fname}_{suffix}"
                suffix += 1
            if storage.object_exists(storage.bucket_drafts, str(fkey)):
                used_names.add(fname)
                img_bytes = storage.get_bytes(storage.bucket_drafts, str(fkey))
                zf.writestr(f"images/{fname}", img_bytes)

    safe_code = safe_filename(issue_code or "POOL")
    bundle_key = f"packages/{safe_code}/{submission.id}/locked_bundle.zip"
    storage.put_bytes(
        storage.bucket_archive,
        bundle_key,
        buf.getvalue(),
        content_type="application/zip",
    )

    submission.status = "text_locked"
    submission.asset_package_key = bundle_key
    await db.commit()
    return bundle_key
