from __future__ import annotations

import html
import io
import logging
import subprocess
import tempfile
import threading
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pikepdf
import weasyprint
from reportlab.lib.colors import CMYKColor
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas as rl_canvas

from app.core.config import get_settings
from app.services.pdf_placeholder_service import process_page_placeholders

logger = logging.getLogger(__name__)

MM_TO_PT = 72.0 / 25.4
K100_BLACK = CMYKColor(0, 0, 0, 1)
K55_GRAY = CMYKColor(0, 0, 0, 0.55)
K0_WHITE = CMYKColor(0, 0, 0, 0)

_REGISTERED_FONT_NAME: str | None = None
_FONT_LOCK = threading.Lock()


def _ensure_cjk_reportlab_font() -> str:
    """Register a TrueType CJK font for ReportLab (custom sophora fonts first, fallback WQY Zen Hei)."""
    global _REGISTERED_FONT_NAME
    if _REGISTERED_FONT_NAME:
        return _REGISTERED_FONT_NAME

    with _FONT_LOCK:
        if _REGISTERED_FONT_NAME:
            return _REGISTERED_FONT_NAME

        settings = get_settings()
        candidates: list[tuple[Path, int]] = []
        custom_dir = Path(settings.sophora_fonts_dir)
        if custom_dir.exists():
            for ext in ("*.ttf", "*.TTF", "*.ttc", "*.TTC"):
                for p in sorted(custom_dir.glob(ext)):
                    candidates.append((p, 0))

        candidates.extend(
            [
                (Path("/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"), 0),
                (Path("/usr/share/fonts/truetype/wqy/wqy-microhei.ttc"), 0),
                (Path("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"), 0),
            ]
        )

        for font_path, sub_idx in candidates:
            if not font_path.exists():
                continue
            try:
                font_name = "SophoraEditorialCJK"
                if font_path.suffix.lower() == ".ttc":
                    pdfmetrics.registerFont(
                        TTFont(font_name, str(font_path), subfontIndex=sub_idx)
                    )
                else:
                    pdfmetrics.registerFont(TTFont(font_name, str(font_path)))
                _REGISTERED_FONT_NAME = font_name
                logger.info("Registered ReportLab CJK font from %s", font_path)
                return font_name
            except Exception as exc:  # noqa: BLE001
                logger.warning("Skipping ReportLab font candidate %s: %s", font_path, exc)

        _REGISTERED_FONT_NAME = "Helvetica"
        return _REGISTERED_FONT_NAME


def _create_k100_folio_overlay_pdf(
    media_w_pt: float,
    media_h_pt: float,
    trimbox_pt: list[float],
    page_number: int,
    issue_title: str,
    section_name: str,
    inject_running_headers: bool = True,
) -> bytes:
    """Create a single-page transparent PDF overlay with pure CMYK K100 page number & running header."""
    font_name = _ensure_cjk_reportlab_font()
    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(media_w_pt, media_h_pt), initialFontName=font_name)
    c.setFillColor(K100_BLACK)
    c.setStrokeColor(K100_BLACK)

    tx0, ty0, tx1, ty1 = trimbox_pt
    margin_x = 14.0 * MM_TO_PT
    footer_y = ty0 + 10.0 * MM_TO_PT
    header_y = ty1 - 10.5 * MM_TO_PT
    is_recto = (page_number % 2) == 1

    # Running header (pure K100)
    if inject_running_headers:
        c.setFont(font_name, 8.0)
        header_text = section_name if is_recto else issue_title
        if is_recto:
            c.drawRightString(tx1 - margin_x, header_y, header_text)
        else:
            c.drawString(tx0 + margin_x, header_y, header_text)
        c.setLineWidth(0.35)
        c.line(tx0 + margin_x, header_y - 4.0, tx1 - margin_x, header_y - 4.0)

    # Folio page number (pure K100)
    c.setFont(font_name, 9.0)
    folio = f"{page_number:02d}"
    if is_recto:
        c.drawRightString(tx1 - margin_x, footer_y, folio)
    else:
        c.drawString(tx0 + margin_x, footer_y, folio)

    c.showPage()
    c.save()
    return buf.getvalue()


def _overlay_pdf_page(target_pdf: pikepdf.Pdf, page_index: int, overlay_bytes: bytes) -> None:
    """Stamp a single-page transparent overlay PDF onto target_pdf.pages[page_index] losslessly."""
    with pikepdf.open(io.BytesIO(overlay_bytes)) as ov_pdf:
        target_page = target_pdf.pages[page_index]
        ov_page = ov_pdf.pages[0]
        target_page.add_overlay(ov_page)


def render_auto_toc_pdf(
    publication_name: str,
    issue_name: str,
    issue_code: str,
    toc_entries: list[dict[str, Any]],
    page_width_mm: float,
    page_height_mm: float,
    bleed_mm: float,
    expected_pages: int = 1,
) -> bytes:
    """Render publication-grade TOC PDF via WeasyPrint using device-cmyk(0,0,0,1) K100 black and exact print boxes."""
    full_w_mm = page_width_mm + 2.0 * bleed_mm
    full_h_mm = page_height_mm + 2.0 * bleed_mm
    pad_top_mm = bleed_mm + 20.0
    pad_side_mm = bleed_mm + 18.0
    pad_bottom_mm = bleed_mm + 18.0

    grouped_html: list[str] = []
    last_section: str | None = None
    for entry in toc_entries:
        sec = html.escape(str(entry.get("section_name") or ""))
        title = html.escape(str(entry.get("title") or sec))
        author = html.escape(str(entry.get("author") or ""))
        start_pg = int(entry.get("start_page") or 1)
        if sec != last_section:
            grouped_html.append(f'<div class="sec-heading">{sec}</div>')
            last_section = sec
        author_span = f'<span class="author">／{author}</span>' if author else ""
        grouped_html.append(
            f"""
            <div class="toc-row">
              <div class="toc-main">
                <span class="title">{title}</span>{author_span}
              </div>
              <div class="toc-dots"></div>
              <div class="toc-page">{start_pg:02d}</div>
            </div>
            """
        )

    if not grouped_html:
        grouped_html.append('<div class="empty">本期尚未挂载可收录目录的正文栏目。</div>')

    doc_html = f"""<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<style>
  @page {{
    size: {full_w_mm:.2f}mm {full_h_mm:.2f}mm;
    margin: {pad_top_mm:.2f}mm {pad_side_mm:.2f}mm {pad_bottom_mm:.2f}mm {pad_side_mm:.2f}mm;
  }}
  body {{
    font-family: "Noto Serif CJK SC", "WenQuanYi Zen Hei", serif;
    font-weight: 400;
    color: device-cmyk(0, 0, 0, 1);
    margin: 0;
    padding: 0;
    line-height: 1.55;
  }}
  .masthead {{
    border-bottom: 1.5pt solid device-cmyk(0, 0, 0, 1);
    padding-bottom: 6mm;
    margin-bottom: 9mm;
    display: flex;
    justify-content: space-between;
    align-items: flex-end;
  }}
  .masthead-left .kicker {{
    font-size: 8.5pt;
    letter-spacing: 0.18em;
    text-transform: uppercase;
    margin-bottom: 2mm;
  }}
  .masthead-left h1 {{
    font-size: 24pt;
    font-weight: 700;
    margin: 0;
    letter-spacing: 0.12em;
  }}
  .masthead-right {{
    text-align: right;
    font-size: 9pt;
    letter-spacing: 0.08em;
  }}
  .sec-heading {{
    font-size: 9.5pt;
    font-weight: 700;
    letter-spacing: 0.15em;
    margin-top: 6mm;
    margin-bottom: 2.5mm;
    padding-bottom: 1mm;
    border-bottom: 0.5pt solid device-cmyk(0, 0, 0, 0.5);
  }}
  .toc-row {{
    display: flex;
    align-items: baseline;
    margin: 2.2mm 0;
    font-size: 10.5pt;
  }}
  .toc-main {{
    flex: 0 1 auto;
    padding-right: 3mm;
  }}
  .toc-main .title {{
    font-weight: 700;
  }}
  .toc-main .author {{
    font-size: 9pt;
    margin-left: 2mm;
  }}
  .toc-dots {{
    flex: 1 1 auto;
    border-bottom: 0.6pt dotted device-cmyk(0, 0, 0, 0.6);
    margin: 0 2mm;
    min-width: 10mm;
  }}
  .toc-page {{
    flex: 0 0 auto;
    font-size: 10.5pt;
    font-weight: 700;
    min-width: 8mm;
    text-align: right;
  }}
  .empty {{
    font-size: 10pt;
    margin-top: 10mm;
  }}
</style>
</head>
<body>
  <div class="masthead">
    <div class="masthead-left">
      <div class="kicker">CONTENTS · {html.escape(publication_name)}</div>
      <h1>目 录</h1>
    </div>
    <div class="masthead-right">
      <div>{html.escape(issue_name)}</div>
      <div>{html.escape(issue_code)}</div>
    </div>
  </div>
  {"".join(grouped_html)}
</body>
</html>
"""
    raw_pdf = weasyprint.HTML(string=doc_html).write_pdf()

    # Enforce exact TrimBox / BleedBox and pad/trim to expected_pages if needed
    out_buf = io.BytesIO()
    bleed_pt = bleed_mm * MM_TO_PT
    trim_x0 = bleed_pt
    trim_y0 = bleed_pt
    trim_x1 = (bleed_mm + page_width_mm) * MM_TO_PT
    trim_y1 = (bleed_mm + page_height_mm) * MM_TO_PT
    full_w_pt = full_w_mm * MM_TO_PT
    full_h_pt = full_h_mm * MM_TO_PT

    with pikepdf.open(io.BytesIO(raw_pdf)) as pdf:
        while len(pdf.pages) < max(1, expected_pages):
            pdf.add_blank_page(page_size=(full_w_pt, full_h_pt))
        for p in pdf.pages:
            p.MediaBox = pikepdf.Array([0, 0, full_w_pt, full_h_pt])
            p.BleedBox = pikepdf.Array([0, 0, full_w_pt, full_h_pt])
            p.TrimBox = pikepdf.Array([trim_x0, trim_y0, trim_x1, trim_y1])
        pdf.save(out_buf)

    return out_buf.getvalue()


def backfill_toc_placeholders_pdf(
    source_toc_pdf_bytes: bytes,
    toc_entries: list[dict[str, Any]],
) -> bytes:
    """Mode B: Replace {{P_ART_XX}} placeholders in designer TOC PDF via lossless content-stream
    replacement (preserving original font/color/background) with same-color ReportLab fallback."""
    mapping: dict[str, str] = {}
    for entry in toc_entries:
        code = str(entry.get("placeholder_code") or "")
        pg = f"{int(entry.get('start_page') or 1):02d}"
        if code:
            mapping[f"{{{{{code}}}}}"] = pg

    if not mapping:
        return source_toc_pdf_bytes

    font_name = _ensure_cjk_reportlab_font()
    with pikepdf.open(io.BytesIO(source_toc_pdf_bytes)) as src:
        num_pages = len(src.pages)
    page_maps = {p_idx: dict(mapping) for p_idx in range(num_pages)}
    replaced_bytes, _stats = process_page_placeholders(
        pdf_bytes=source_toc_pdf_bytes,
        page_token_maps=page_maps,
        fallback_font_name=font_name,
    )
    return replaced_bytes


def _create_placeholder_blank_page_pdf(
    page_width_mm: float,
    page_height_mm: float,
    bleed_mm: float,
    label: str,
    count: int = 1,
) -> bytes:
    """Create K100 placeholder pages if an unapproved/empty slot is force-included."""
    font_name = _ensure_cjk_reportlab_font()
    full_w_pt = (page_width_mm + 2.0 * bleed_mm) * MM_TO_PT
    full_h_pt = (page_height_mm + 2.0 * bleed_mm) * MM_TO_PT
    bleed_pt = bleed_mm * MM_TO_PT

    raw_buf = io.BytesIO()
    c = rl_canvas.Canvas(raw_buf, pagesize=(full_w_pt, full_h_pt), initialFontName=font_name)
    for i in range(max(1, count)):
        c.setFillColor(K55_GRAY)
        c.setFont(font_name, 12)
        c.drawCentredString(full_w_pt / 2.0, full_h_pt / 2.0, f"[{label} · 第 {i + 1} 页待补稿]")
        c.showPage()
    c.save()

    out_buf = io.BytesIO()
    with pikepdf.open(io.BytesIO(raw_buf.getvalue())) as pdf:
        for p in pdf.pages:
            p.MediaBox = pikepdf.Array([0, 0, full_w_pt, full_h_pt])
            p.BleedBox = pikepdf.Array([0, 0, full_w_pt, full_h_pt])
            p.TrimBox = pikepdf.Array(
                [bleed_pt, bleed_pt, full_w_pt - bleed_pt, full_h_pt - bleed_pt]
            )
        pdf.save(out_buf)
    return out_buf.getvalue()


def _crop_page_to_trimbox(page: pikepdf.Page) -> None:
    if "/TrimBox" in page:
        tb = [float(v) for v in page.TrimBox]
        page.MediaBox = pikepdf.Array(tb)
        page.CropBox = pikepdf.Array(tb)


def _split_full_spread_cover_to_c1_c4(
    spread_pdf_bytes: bytes,
    single_w_mm: float,
    single_h_mm: float,
    bleed_mm: float,
) -> tuple[bytes, bytes]:
    """Split a FULL_SPREAD cover (C4 + spine + C1) into cropped single-page C1 (right) and C4 (left) for digital reader."""
    single_w_pt = single_w_mm * MM_TO_PT
    single_h_pt = single_h_mm * MM_TO_PT

    c1_buf = io.BytesIO()
    c4_buf = io.BytesIO()
    with pikepdf.open(io.BytesIO(spread_pdf_bytes)) as src:
        if len(src.pages) == 0:
            raise ValueError("跨页外封 PDF 不包含任何有效页面")
        first_page = src.pages[0]
        tb = (
            [float(v) for v in first_page.TrimBox]
            if "/TrimBox" in first_page
            else [float(v) for v in first_page.MediaBox]
        )
        tx0, ty0, tx1, ty1 = tb
        # C4 is on the left side of the spread
        c4_box = [tx0, ty0, min(tx1, tx0 + single_w_pt), min(ty1, ty0 + single_h_pt)]
        # C1 is on the right side of the spread
        c1_box = [max(tx0, tx1 - single_w_pt), ty0, tx1, min(ty1, ty0 + single_h_pt)]

        with pikepdf.Pdf.new() as c1_pdf:
            c1_pdf.pages.append(first_page)
            c1_pdf.pages[0].MediaBox = pikepdf.Array(c1_box)
            c1_pdf.pages[0].CropBox = pikepdf.Array(c1_box)
            c1_pdf.save(c1_buf)

        with pikepdf.Pdf.new() as c4_pdf:
            c4_pdf.pages.append(first_page)
            c4_pdf.pages[0].MediaBox = pikepdf.Array(c4_box)
            c4_pdf.pages[0].CropBox = pikepdf.Array(c4_box)
            c4_pdf.save(c4_buf)

    return c1_buf.getvalue(), c4_buf.getvalue()


def compress_digital_pdf_with_ghostscript(raw_digital_pdf: bytes) -> bytes:
    """Use Ghostscript to downsample images to 150 DPI sRGB and optimize digital reader PDF."""
    with tempfile.TemporaryDirectory(prefix="sophora-gs-") as tmpdir:
        in_path = Path(tmpdir) / "input.pdf"
        out_path = Path(tmpdir) / "output.pdf"
        in_path.write_bytes(raw_digital_pdf)

        cmd = [
            "gs",
            "-dSAFER",
            "-sDEVICE=pdfwrite",
            "-dCompatibilityLevel=1.6",
            "-dNOPAUSE",
            "-dQUIET",
            "-dBATCH",
            "-dUseCropBox=true",
            "-dColorConversionStrategy=/sRGB",
            "-dProcessColorModel=/DeviceRGB",
            "-dDownsampleColorImages=true",
            "-dColorImageDownsampleType=/Bicubic",
            "-dColorImageResolution=150",
            "-dDownsampleGrayImages=true",
            "-dGrayImageDownsampleType=/Bicubic",
            "-dGrayImageResolution=150",
            "-dDownsampleMonoImages=true",
            "-dMonoImageResolution=300",
            "-dCompressFonts=true",
            "-dSubsetFonts=true",
            f"-sOutputFile={out_path}",
            str(in_path),
        ]
        try:
            res = subprocess.run(cmd, capture_output=True, timeout=180, check=False)
        except (subprocess.TimeoutExpired, OSError) as exc:
            logger.warning("Ghostscript compression unavailable/timed out, using raw PDF: %s", exc)
            return raw_digital_pdf
        if res.returncode == 0 and out_path.exists() and out_path.stat().st_size > 0:
            return out_path.read_bytes()
        logger.warning(
            "Ghostscript compression fallback (rc=%s): %s",
            res.returncode,
            res.stderr.decode("utf-8", errors="replace")[:300],
        )
        return raw_digital_pdf


@dataclass
class SlotAssemblyInput:
    slot_id: str
    section_name: str
    slot_type: str  # cover | front_matter | toc | article
    cover_position: str | None
    expected_pages: int
    count_page_number: bool
    suppress_page_number: bool
    include_in_toc: bool
    title: str | None
    author: str | None
    pdf_bytes: bytes | None
    delivery_structure_mode: str = "standard"


def _slice_cond_cover_spread_pdf(pdf_bytes: bytes, include_p2_cover: bool) -> bytes:
    """Losslessly slice a `p1_blank_p2_cond_cover` single-file PDF via pikepdf.

    - Always strips P1 (index 0 blank placeholder).
    - If `include_p2_cover` is True (even start page): keeps P2..Pn (indices 1..N-1).
    - If `include_p2_cover` is False (odd start page): skips P2 and keeps P3..Pn (indices 2..N-1).
    """
    out_buf = io.BytesIO()
    with pikepdf.open(io.BytesIO(pdf_bytes)) as src:
        total = len(src.pages)
        if total == 0:
            raise ValueError("条件跨页 PDF 不包含任何有效页面")
        if include_p2_cover:
            start_idx = 1 if total >= 2 else 0
        else:
            start_idx = 2 if total >= 3 else (1 if total >= 2 else 0)
        with pikepdf.Pdf.new() as sliced:
            sliced.pages.extend(src.pages[start_idx:])
            sliced.save(out_buf)
    return out_buf.getvalue()


@dataclass
class AssemblyOutput:
    cover_print_pdf: bytes | None
    inner_print_pdf: bytes
    digital_reader_pdf: bytes
    toc_snapshot: list[dict[str, Any]]


def assemble_issue_pdfs(
    publication_name: str,
    issue_name: str,
    issue_code: str,
    page_width_mm: float,
    page_height_mm: float,
    bleed_mm: float,
    toc_mode: str,
    slots: list[SlotAssemblyInput],
    inject_running_headers: bool = True,
    progress_cb: Callable[[str], None] | None = None,
) -> AssemblyOutput:
    """Assemble dual-track print & digital PDFs losslessly with pikepdf, ReportLab K100, WeasyPrint, and Ghostscript."""
    if progress_cb:
        progress_cb("正在推算全刊连续页码与目录快照...")

    cover_slots = [s for s in slots if s.slot_type == "cover"]
    inner_slots = [s for s in slots if s.slot_type != "cover"]

    # 1. Measure actual page counts (respecting conditional P1/P2 spread slicing) & build TOC snapshot
    raw_pdf_page_counts: dict[str, int] = {}
    for s in inner_slots:
        if s.pdf_bytes and not (s.slot_type == "toc" and toc_mode == "auto_render"):
            with pikepdf.open(io.BytesIO(s.pdf_bytes)) as p:
                raw_pdf_page_counts[s.slot_id] = len(p.pages)

    def _compute_inner_layout(
        toc_page_overrides: dict[str, int] | None = None,
    ) -> tuple[
        dict[str, int],
        dict[str, bool | None],
        dict[str, int | None],
        list[dict[str, Any]],
    ]:
        page_counts: dict[str, int] = {}
        inc_p2_map: dict[str, bool | None] = {}
        start_pages: dict[str, int | None] = {}
        toc_rows: list[dict[str, Any]] = []
        running_page = 1
        art_index = 0

        for s in inner_slots:
            is_cond_spread = (
                s.slot_type == "article"
                and s.delivery_structure_mode == "p1_blank_p2_cond_cover"
                and s.count_page_number
            )
            include_p2: bool | None = (running_page % 2 == 0) if is_cond_spread else None
            inc_p2_map[s.slot_id] = include_p2

            if s.slot_type == "toc" and (toc_mode == "auto_render" or not s.pdf_bytes):
                override = (toc_page_overrides or {}).get(s.slot_id)
                cnt = max(1, override if override is not None else s.expected_pages)
            elif s.slot_id in raw_pdf_page_counts:
                raw_n = raw_pdf_page_counts[s.slot_id]
                if is_cond_spread:
                    if include_p2:
                        cnt = max(1, raw_n - 1) if raw_n >= 2 else max(1, raw_n)
                    else:
                        cnt = (
                            max(1, raw_n - 2)
                            if raw_n >= 3
                            else max(1, raw_n - 1 if raw_n >= 2 else raw_n)
                        )
                else:
                    cnt = max(1, raw_n)
            else:
                base = max(1, s.expected_pages)
                cnt = (base + 1) if include_p2 else base

            page_counts[s.slot_id] = cnt

            if s.count_page_number:
                start_pages[s.slot_id] = running_page
                if s.include_in_toc:
                    art_index += 1
                    toc_rows.append(
                        {
                            "index": art_index,
                            "placeholder_code": f"P_ART_{art_index:02d}",
                            "slot_id": s.slot_id,
                            "section_name": s.section_name,
                            "title": s.title or s.section_name,
                            "author": s.author or "",
                            "start_page": running_page,
                            "page_count": cnt,
                            "delivery_structure_mode": s.delivery_structure_mode,
                            "includes_p2_cover": include_p2,
                        }
                    )
                running_page += cnt
            else:
                start_pages[s.slot_id] = None

        return page_counts, inc_p2_map, start_pages, toc_rows

    slot_page_counts, slot_include_p2, slot_start_pages, toc_snapshot = _compute_inner_layout()

    # Pre-render auto TOC slots and reconcile page numbers if WeasyPrint overflows expected_pages
    auto_toc_bytes_by_slot: dict[str, bytes] = {}
    toc_overflow_overrides: dict[str, int] = {}
    for s in inner_slots:
        if s.slot_type == "toc" and (toc_mode == "auto_render" or not s.pdf_bytes):
            rendered = render_auto_toc_pdf(
                publication_name=publication_name,
                issue_name=issue_name,
                issue_code=issue_code,
                toc_entries=toc_snapshot,
                page_width_mm=page_width_mm,
                page_height_mm=page_height_mm,
                bleed_mm=bleed_mm,
                expected_pages=s.expected_pages,
            )
            auto_toc_bytes_by_slot[s.slot_id] = rendered
            with pikepdf.open(io.BytesIO(rendered)) as tpdf:
                actual_toc_pages = len(tpdf.pages)
            if actual_toc_pages != slot_page_counts.get(s.slot_id):
                toc_overflow_overrides[s.slot_id] = actual_toc_pages

    if toc_overflow_overrides:
        logger.info(
            "Auto TOC page count exceeded expected_pages (%s); recomputing pagination & TOC",
            toc_overflow_overrides,
        )
        slot_page_counts, slot_include_p2, slot_start_pages, toc_snapshot = _compute_inner_layout(
            toc_overflow_overrides
        )
        for s in inner_slots:
            if s.slot_id in auto_toc_bytes_by_slot:
                auto_toc_bytes_by_slot[s.slot_id] = render_auto_toc_pdf(
                    publication_name=publication_name,
                    issue_name=issue_name,
                    issue_code=issue_code,
                    toc_entries=toc_snapshot,
                    page_width_mm=page_width_mm,
                    page_height_mm=page_height_mm,
                    bleed_mm=bleed_mm,
                    expected_pages=slot_page_counts.get(s.slot_id, s.expected_pages),
                )

    # 2. Build 01_Inner_Body.pdf losslessly with pikepdf + native {{PAGE}}/{{SECTION}} replacement + K100 fallback
    if progress_cb:
        progress_cb("正在无损拼合内芯版面并原色回填母版 {{PAGE}} 页码占位符...")

    fallback_font_name = _ensure_cjk_reportlab_font()
    outline_entries: list[tuple[str, int]] = []  # (title, 0-based page index in inner_pdf)

    inner_print_buf = io.BytesIO()
    with pikepdf.Pdf.new() as inner_pdf:
        for s in inner_slots:
            if s.slot_type == "toc":
                if s.slot_id in auto_toc_bytes_by_slot:
                    slot_bytes = auto_toc_bytes_by_slot[s.slot_id]
                else:
                    slot_bytes = backfill_toc_placeholders_pdf(s.pdf_bytes or b"", toc_snapshot)
            elif s.pdf_bytes:
                inc_p2 = slot_include_p2.get(s.slot_id)
                if inc_p2 is not None:
                    slot_bytes = _slice_cond_cover_spread_pdf(s.pdf_bytes, include_p2_cover=inc_p2)
                else:
                    slot_bytes = s.pdf_bytes
            else:
                slot_bytes = _create_placeholder_blank_page_pdf(
                    page_width_mm=page_width_mm,
                    page_height_mm=page_height_mm,
                    bleed_mm=bleed_mm,
                    label=s.title or s.section_name,
                    count=slot_page_counts.get(s.slot_id, s.expected_pages),
                )

            # Dual-layer native {{PAGE}} / {{SECTION}} placeholder replacement (or clean content-stream removal if suppressed)
            start_pg = slot_start_pages.get(s.slot_id)
            with pikepdf.open(io.BytesIO(slot_bytes)) as count_pdf:
                slot_num_pages = len(count_pdf.pages)

            page_token_maps: dict[int, dict[str, str]] = {}
            for offset in range(slot_num_pages):
                if s.suppress_page_number or start_pg is None:
                    # Suppressed / front-matter / TOC: cleanly remove any {{PAGE}} / {{SECTION}} from content stream
                    page_token_maps[offset] = {"{{PAGE}}": "", "{{SECTION}}": ""}
                else:
                    page_token_maps[offset] = {
                        "{{PAGE}}": f"{start_pg + offset:02d}",
                        "{{SECTION}}": s.section_name,
                    }

            slot_bytes, ph_stats = process_page_placeholders(
                pdf_bytes=slot_bytes,
                page_token_maps=page_token_maps,
                fallback_font_name=fallback_font_name,
            )

            start_idx_in_pdf = len(inner_pdf.pages)
            if s.include_in_toc:
                bm_title = f"{s.section_name} · {s.title}" if s.title else s.section_name
                outline_entries.append((bm_title, start_idx_in_pdf))
            elif s.slot_type == "toc":
                outline_entries.append(("目录", start_idx_in_pdf))

            with pikepdf.open(io.BytesIO(slot_bytes)) as src:
                num_pages = len(src.pages)
                inner_pdf.pages.extend(src.pages)

            # For legacy pages WITHOUT any {{PAGE}} master placeholder, optionally stamp pure K100 corner folio
            if not s.suppress_page_number and start_pg is not None:
                for offset in range(num_pages):
                    st = ph_stats.get(offset)
                    if st and "{{PAGE}}" in st.found_tokens:
                        continue  # Already handled natively in-place (or same-color fallback)!
                    pdf_page_idx = start_idx_in_pdf + offset
                    page_obj = inner_pdf.pages[pdf_page_idx]
                    mb = [float(v) for v in page_obj.MediaBox]
                    tb = (
                        [float(v) for v in page_obj.TrimBox]
                        if "/TrimBox" in page_obj
                        else list(mb)
                    )
                    ov_bytes = _create_k100_folio_overlay_pdf(
                        media_w_pt=abs(mb[2] - mb[0]),
                        media_h_pt=abs(mb[3] - mb[1]),
                        trimbox_pt=[tb[0] - mb[0], tb[1] - mb[1], tb[2] - mb[0], tb[3] - mb[1]],
                        page_number=start_pg + offset,
                        issue_title=f"{publication_name} · {issue_code}",
                        section_name=s.section_name,
                        inject_running_headers=inject_running_headers,
                    )
                    _overlay_pdf_page(inner_pdf, pdf_page_idx, ov_bytes)

        if len(inner_pdf.pages) == 0:
            blank = _create_placeholder_blank_page_pdf(
                page_width_mm, page_height_mm, bleed_mm, "空刊期占位页", 1
            )
            with pikepdf.open(io.BytesIO(blank)) as bpdf:
                inner_pdf.pages.extend(bpdf.pages)

        # Write Outline bookmarks into inner print PDF
        with inner_pdf.open_outline() as outline:
            for bm_title, page_idx in outline_entries:
                if 0 <= page_idx < len(inner_pdf.pages):
                    outline.root.append(pikepdf.OutlineItem(bm_title, page_idx))

        inner_pdf.save(inner_print_buf)
    inner_print_bytes = inner_print_buf.getvalue()

    # 3. Build 00_Cover_Spread.pdf (Print track)
    if progress_cb:
        progress_cb("正在封装独立跨页外封印刷文件...")

    cover_print_bytes: bytes | None = None
    cover_by_pos: dict[str, bytes] = {}
    for cs in cover_slots:
        if cs.pdf_bytes:
            pos = (cs.cover_position or "FULL_SPREAD").upper()
            # Cleanly strip any accidental {{PAGE}}/{{SECTION}} master placeholders on cover pages
            with pikepdf.open(io.BytesIO(cs.pdf_bytes)) as csrc:
                c_maps = {idx: {"{{PAGE}}": "", "{{SECTION}}": ""} for idx in range(len(csrc.pages))}
            cleaned_cover, _ = process_page_placeholders(
                pdf_bytes=cs.pdf_bytes,
                page_token_maps=c_maps,
                fallback_font_name=fallback_font_name,
            )
            cover_by_pos[pos] = cleaned_cover

    if "FULL_SPREAD" in cover_by_pos:
        cover_print_bytes = cover_by_pos["FULL_SPREAD"]
    elif cover_by_pos:
        cbuf = io.BytesIO()
        with pikepdf.Pdf.new() as cover_pdf:
            for pos_key in ("C1", "C2", "C3", "C4"):
                if pos_key in cover_by_pos:
                    with pikepdf.open(io.BytesIO(cover_by_pos[pos_key])) as cp:
                        cover_pdf.pages.extend(cp.pages)
            cover_pdf.save(cbuf)
        cover_print_bytes = cbuf.getvalue()

    # 4. Build Digital_Reader_{issue_code}.pdf (C1/C2 + cropped inner + C3/C4 -> Ghostscript 150 DPI -> Bookmarks)
    if progress_cb:
        progress_cb("正在生成电子传阅一体化版（裁出血 + 150 DPI 压缩 + 全刊书签）...")

    front_cover_pages = 0

    c1_bytes = cover_by_pos.get("C1")
    c2_bytes = cover_by_pos.get("C2")
    c3_bytes = cover_by_pos.get("C3")
    c4_bytes = cover_by_pos.get("C4")

    if not c1_bytes and not c4_bytes and "FULL_SPREAD" in cover_by_pos:
        try:
            c1_bytes, c4_bytes = _split_full_spread_cover_to_c1_c4(
                cover_by_pos["FULL_SPREAD"],
                single_w_mm=page_width_mm,
                single_h_mm=page_height_mm,
                bleed_mm=bleed_mm,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("Failed splitting FULL_SPREAD cover: %s", exc)

    raw_digital_buf = io.BytesIO()
    with pikepdf.Pdf.new() as digital_raw:
        for front_bytes in (c1_bytes, c2_bytes):
            if front_bytes:
                with pikepdf.open(io.BytesIO(front_bytes)) as fp:
                    for p in fp.pages:
                        _crop_page_to_trimbox(p)
                    front_cover_pages += len(fp.pages)
                    digital_raw.pages.extend(fp.pages)

        with pikepdf.open(io.BytesIO(inner_print_bytes)) as ip:
            for p in ip.pages:
                _crop_page_to_trimbox(p)
            digital_raw.pages.extend(ip.pages)

        for back_bytes in (c3_bytes, c4_bytes):
            if back_bytes:
                with pikepdf.open(io.BytesIO(back_bytes)) as bp:
                    for p in bp.pages:
                        _crop_page_to_trimbox(p)
                    digital_raw.pages.extend(bp.pages)

        digital_raw.save(raw_digital_buf)

    compressed_digital = compress_digital_pdf_with_ghostscript(raw_digital_buf.getvalue())

    # Re-attach clean Outline bookmarks onto the compressed digital reader PDF
    final_digital_buf = io.BytesIO()
    with pikepdf.open(io.BytesIO(compressed_digital)) as dpdf:
        with dpdf.open_outline() as outline:
            if front_cover_pages > 0:
                outline.root.append(pikepdf.OutlineItem("封面", 0))
            for bm_title, inner_idx in outline_entries:
                target_idx = front_cover_pages + inner_idx
                if 0 <= target_idx < len(dpdf.pages):
                    outline.root.append(pikepdf.OutlineItem(bm_title, target_idx))
            if c4_bytes and len(dpdf.pages) > 1:
                outline.root.append(pikepdf.OutlineItem("封底", len(dpdf.pages) - 1))
        dpdf.save(final_digital_buf)

    return AssemblyOutput(
        cover_print_pdf=cover_print_bytes,
        inner_print_pdf=inner_print_bytes,
        digital_reader_pdf=final_digital_buf.getvalue(),
        toc_snapshot=toc_snapshot,
    )
