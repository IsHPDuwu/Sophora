from __future__ import annotations

import io
import logging
import math
from typing import Any

import fitz  # PyMuPDF
import pikepdf
from PIL import Image, ImageStat

from app.core.storage import get_storage
from app.services.pdf_placeholder_service import extract_page_placeholders

logger = logging.getLogger(__name__)

PT_TO_MM = 25.4 / 72.0


def _box_to_mm(box: list[float]) -> list[float]:
    return [round(float(v) * PT_TO_MM, 2) for v in box]


def _extract_pikepdf_boxes(pdf_bytes: bytes) -> list[dict[str, Any]]:
    """Use pikepdf to read exact PDF MediaBox, TrimBox, and BleedBox in points."""
    boxes_per_page: list[dict[str, Any]] = []
    with pikepdf.open(io.BytesIO(pdf_bytes)) as pdf:
        for page in pdf.pages:
            mediabox = [float(x) for x in page.MediaBox]
            has_trim = "/TrimBox" in page
            has_bleed = "/BleedBox" in page
            trimbox = [float(x) for x in page.TrimBox] if has_trim else list(mediabox)
            bleedbox = [float(x) for x in page.BleedBox] if has_bleed else list(mediabox)

            # Inspect content stream for explicit 4-color CMYK rich-black text fill operators
            rich_black_found: list[dict[str, Any]] = []
            try:
                in_text = False
                current_cmyk: tuple[float, float, float, float] | None = None
                cmyk_stack: list[tuple[float, float, float, float] | None] = []
                for operands, operator in pikepdf.parse_content_stream(page):
                    op = str(operator)
                    if op == "q":
                        cmyk_stack.append(current_cmyk)
                    elif op == "Q":
                        current_cmyk = cmyk_stack.pop() if cmyk_stack else None
                    elif op == "BT":
                        in_text = True
                    elif op == "ET":
                        in_text = False
                    elif op == "k" and len(operands) == 4:
                        current_cmyk = tuple(float(v) for v in operands)  # type: ignore[assignment]
                    elif op in {"g", "rg"}:
                        current_cmyk = None
                    elif in_text and op in {"Tj", "TJ", "'", '"'} and current_cmyk is not None:
                        c, m, y, k_val = current_cmyk
                        chromatic = sum(1 for ch in (c, m, y) if ch > 0.05)
                        tac = (c + m + y + k_val) * 100.0
                        if chromatic >= 2 and k_val >= 0.4 and tac >= 180.0:
                            snippet = ""
                            if op in {"Tj", "'"} and operands:
                                snippet = str(operands[0])[:30]
                            elif op == '"' and len(operands) >= 3:
                                snippet = str(operands[2])[:30]
                            elif op == "TJ" and operands:
                                snippet = " ".join(
                                    str(x) for x in operands[0] if isinstance(x, pikepdf.String)
                                )[:30]
                            rich_black_found.append(
                                {
                                    "text": snippet or "(四色黑文本)",
                                    "cmyk": [round(v, 3) for v in current_cmyk],
                                    "tac_percent": round(tac, 1),
                                    "bbox": None,
                                }
                            )
                            if len(rich_black_found) >= 10:
                                break
            except Exception:  # noqa: BLE001
                pass

            boxes_per_page.append(
                {
                    "mediabox": mediabox,
                    "trimbox": trimbox,
                    "bleedbox": bleedbox,
                    "has_explicit_trimbox": has_trim,
                    "has_explicit_bleedbox": has_bleed,
                    "rich_black_texts": rich_black_found,
                }
            )
    return boxes_per_page


def _compute_bleed_margins(
    mediabox: list[float],
    trimbox: list[float],
    bleedbox: list[float],
    has_trim: bool,
    has_bleed: bool,
) -> dict[str, float]:
    if not has_trim and not has_bleed:
        return {"left": 0.0, "right": 0.0, "top": 0.0, "bottom": 0.0}
    outer = bleedbox if has_bleed else mediabox
    left = max(0.0, (trimbox[0] - outer[0]) * PT_TO_MM)
    bottom = max(0.0, (trimbox[1] - outer[1]) * PT_TO_MM)
    right = max(0.0, (outer[2] - trimbox[2]) * PT_TO_MM)
    top = max(0.0, (outer[3] - trimbox[3]) * PT_TO_MM)
    return {
        "left": round(left, 2),
        "right": round(right, 2),
        "top": round(top, 2),
        "bottom": round(bottom, 2),
    }


def extract_pdf_metadata_and_thumbnails(
    pdf_bytes: bytes,
    delivery_id: str | None = None,
    upload_thumbnails: bool = True,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Extract standardized PDF preflight target metadata and optionally render WebP thumbnails."""
    pikepdf_boxes = _extract_pikepdf_boxes(pdf_bytes)
    storage = get_storage() if (upload_thumbnails and delivery_id) else None

    doc = fitz.open(stream=pdf_bytes, filetype="pdf")
    pages_data: list[dict[str, Any]] = []
    thumbnails_meta: list[dict[str, Any]] = []

    try:
        for idx in range(len(doc)):
            page = doc[idx]
            page_num = idx + 1
            rect = page.rect
            pw_pt = float(rect.width) if rect.width > 0 else 1.0
            ph_pt = float(rect.height) if rect.height > 0 else 1.0

            box_info = (
                pikepdf_boxes[idx]
                if idx < len(pikepdf_boxes)
                else {
                    "mediabox": [0.0, 0.0, pw_pt, ph_pt],
                    "trimbox": [0.0, 0.0, pw_pt, ph_pt],
                    "bleedbox": [0.0, 0.0, pw_pt, ph_pt],
                    "has_explicit_trimbox": False,
                    "has_explicit_bleedbox": False,
                    "rich_black_texts": [],
                }
            )
            mb = box_info["mediabox"]
            tb = box_info["trimbox"]
            bb = box_info["bleedbox"]

            trim_w_mm = round(abs(tb[2] - tb[0]) * PT_TO_MM, 2)
            trim_h_mm = round(abs(tb[3] - tb[1]) * PT_TO_MM, 2)
            bleed_margins = _compute_bleed_margins(
                mb,
                tb,
                bb,
                box_info["has_explicit_trimbox"],
                box_info["has_explicit_bleedbox"],
            )

            # 1. Extract text lines & spans with normalized [0, 1] coordinates
            text_lines: list[dict[str, Any]] = []
            text_char_count = 0
            raw_dict = page.get_text("dict")
            for b_idx, block in enumerate(raw_dict.get("blocks", [])):
                if block.get("type") != 0:
                    continue
                for line in block.get("lines", []):
                    lb = line.get("bbox", [0, 0, 0, 0])
                    spans_out: list[dict[str, Any]] = []
                    line_texts: list[str] = []
                    sizes: list[float] = []
                    for sp in line.get("spans", []):
                        stext = sp.get("text", "")
                        sb = sp.get("bbox", lb)
                        sz = float(sp.get("size", 10.0))
                        # Ignore sub-0.5pt hidden master glyph-retention anchors (e.g. 0.1pt "0123456789")
                        if sz < 0.5:
                            continue
                        color_int = int(sp.get("color", 0))
                        r = (color_int >> 16) & 0xFF
                        g = (color_int >> 8) & 0xFF
                        b = color_int & 0xFF
                        if stext.strip():
                            text_char_count += len(stext.strip())
                            line_texts.append(stext)
                            sizes.append(sz)
                            spans_out.append(
                                {
                                    "text": stext,
                                    "bbox": [
                                        round(max(0.0, min(1.0, sb[0] / pw_pt)), 4),
                                        round(max(0.0, min(1.0, sb[1] / ph_pt)), 4),
                                        round(max(0.0, min(1.0, sb[2] / pw_pt)), 4),
                                        round(max(0.0, min(1.0, sb[3] / ph_pt)), 4),
                                    ],
                                    "font": sp.get("font", ""),
                                    "size": round(sz, 2),
                                    "color_rgb": [r, g, b],
                                }
                            )
                    if spans_out:
                        text_lines.append(
                            {
                                "block_id": b_idx,
                                "text": "".join(line_texts),
                                "bbox": [
                                    round(max(0.0, min(1.0, lb[0] / pw_pt)), 4),
                                    round(max(0.0, min(1.0, lb[1] / ph_pt)), 4),
                                    round(max(0.0, min(1.0, lb[2] / pw_pt)), 4),
                                    round(max(0.0, min(1.0, lb[3] / ph_pt)), 4),
                                ],
                                "bbox_pt": [round(float(v), 2) for v in lb],
                                "font_size": round(sum(sizes) / len(sizes), 2),
                                "spans": spans_out,
                            }
                        )

            # 1b. Extract master placeholders ({{PAGE}}, {{SECTION}}, {{P_ART_XX}}) with bbox & original color
            placeholders_out = extract_page_placeholders(page, raw_dict=raw_dict)

            # 2. Extract images with effective DPI & colorspace
            images_out: list[dict[str, Any]] = []
            for img in page.get_image_info(xrefs=True):
                ib = img.get("bbox") or [0, 0, 0, 0]
                iw_pt = max(1e-3, float(ib[2] - ib[0]))
                ih_pt = max(1e-3, float(ib[3] - ib[1]))
                px_w = int(img.get("width", 0))
                px_h = int(img.get("height", 0))
                dpi_x = px_w / (iw_pt / 72.0) if px_w > 0 else 0.0
                dpi_y = px_h / (ih_pt / 72.0) if px_h > 0 else 0.0
                eff_dpi = min(dpi_x, dpi_y) if (dpi_x > 0 and dpi_y > 0) else max(dpi_x, dpi_y)
                cs_name = str(img.get("cs-name") or "")
                cs_comps = int(img.get("colorspace") or 0)
                is_cmyk = ("cmyk" in cs_name.lower()) or cs_comps == 4
                is_rgb = ("rgb" in cs_name.lower()) or (cs_comps == 3 and not is_cmyk)

                images_out.append(
                    {
                        "xref": img.get("xref", 0),
                        "bbox": [
                            round(max(0.0, min(1.0, ib[0] / pw_pt)), 4),
                            round(max(0.0, min(1.0, ib[1] / ph_pt)), 4),
                            round(max(0.0, min(1.0, ib[2] / pw_pt)), 4),
                            round(max(0.0, min(1.0, ib[3] / ph_pt)), 4),
                        ],
                        "bbox_pt": [round(float(v), 2) for v in ib],
                        "pixel_width": px_w,
                        "pixel_height": px_h,
                        "effective_dpi_x": round(dpi_x, 1),
                        "effective_dpi_y": round(dpi_y, 1),
                        "effective_dpi": round(eff_dpi, 1),
                        "colorspace": cs_name or f"Components({cs_comps})",
                        "is_cmyk": is_cmyk,
                        "is_rgb": is_rgb,
                    }
                )

            # 3. Extract fonts with embedded status
            fonts_out: list[dict[str, Any]] = []
            for f in page.get_fonts(full=True):
                # (xref, ext, type, basefont, name, encoding, referencer)
                ext = str(f[1] or "n/a")
                ftype = str(f[2] or "")
                raw_name = str(f[3] or f[4] or "Unknown")
                is_subset = "+" in raw_name and len(raw_name.split("+", 1)[0]) == 6
                base_name = raw_name.split("+", 1)[1] if is_subset else raw_name
                embedded = ext.lower() != "n/a"
                fonts_out.append(
                    {
                        "name": raw_name,
                        "base_name": base_name,
                        "embedded": embedded,
                        "subset": is_subset,
                        "type": ftype,
                    }
                )

            # 4. Render thumbnail & compute pixel variance for blank-page detection
            # Cap longest thumbnail dimension at 2400px to guard against giant-page OOM
            max_edge_in = max(pw_pt, ph_pt) / 72.0
            render_dpi = 120
            if max_edge_in > 0 and max_edge_in * render_dpi > 2400:
                render_dpi = max(24, int(2400 / max_edge_in))

            pix = page.get_pixmap(dpi=render_dpi, alpha=False)
            pil_img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
            try:
                with pil_img.convert("L") as gray_img:
                    gray_stat = ImageStat.Stat(gray_img)
                    pixel_variance = round(float(gray_stat.var[0]), 3) if gray_stat.var else 0.0

                if storage and delivery_id:
                    buf = io.BytesIO()
                    pil_img.save(buf, format="WEBP", quality=82, method=4)
                    thumb_key = f"thumbnails/{delivery_id}/page_{page_num:03d}.webp"
                    storage.put_bytes(
                        storage.bucket_cache,
                        thumb_key,
                        buf.getvalue(),
                        content_type="image/webp",
                    )
                    thumbnails_meta.append(
                        {
                            "page": page_num,
                            "key": thumb_key,
                            "url": storage.public_cache_url(thumb_key),
                            "width": pil_img.width,
                            "height": pil_img.height,
                        }
                    )
            finally:
                pil_img.close()
                pix = None

            pages_data.append(
                {
                    "page": page_num,
                    "width_mm": round(pw_pt * PT_TO_MM, 2),
                    "height_mm": round(ph_pt * PT_TO_MM, 2),
                    "mediabox_mm": _box_to_mm(mb),
                    "trimbox_mm": _box_to_mm(tb),
                    "bleedbox_mm": _box_to_mm(bb),
                    "trim_width_mm": trim_w_mm,
                    "trim_height_mm": trim_h_mm,
                    "bleed_margins_mm": bleed_margins,
                    "has_explicit_trimbox": box_info["has_explicit_trimbox"],
                    "has_explicit_bleedbox": box_info["has_explicit_bleedbox"],
                    "width_pt": round(pw_pt, 2),
                    "height_pt": round(ph_pt, 2),
                    "pixel_variance": pixel_variance,
                    "text_char_count": text_char_count,
                    "text_lines": text_lines,
                    "placeholders": placeholders_out,
                    "images": images_out,
                    "fonts": fonts_out,
                    "rich_black_texts": box_info["rich_black_texts"],
                }
            )
    finally:
        doc.close()

    target_data = {
        "type": "pdf",
        "page_count": len(pages_data),
        "pages": pages_data,
    }
    return target_data, thumbnails_meta


def estimate_pages_from_words(word_count: int, chars_per_page: int = 1200) -> int:
    if word_count <= 0:
        return 1
    return max(1, math.ceil(word_count / chars_per_page))
