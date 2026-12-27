"""Lossless PDF master placeholder (`{{PAGE}}`, `{{SECTION}}`, `{{P_ART_XX}}`) replacement engine.

Implements the dual-layer strategy specified in Sophora architecture docs:
  1. Primary Path (pikepdf Native Content Stream Replacement):
     - Parses `/ToUnicode` CMap (1-byte ReportLab subsets, 2-byte Type0 Identity-H InDesign/WeasyPrint subsets)
       and standard WinAnsi/MacRoman/Differences encodings.
     - Scans `Tj`, `TJ`, `'`, `"` operators (including recursively inside Form XObjects, cloning shared forms).
     - When `suppress=True`: cleanly removes placeholder drawing ops from content stream without white masks.
     - When `suppress=False` and all replacement characters exist in the embedded font's reverse CMap:
       rewrites the encoded operand bytes in-place, preserving 100% of preceding CMYK/spot/reversed-white
       color operators, blend modes, font, size, and text transformation matrix.
  2. Fallback Path (Missing Glyphs -> Remove Op + Same-Color ReportLab Overlay):
     - If the subset font lacks required glyphs (e.g. `0-9` missing in a non-master PDF), cleanly strips
       the placeholder token from the content stream (no white rectangle!) and redraws at the exact
       PyMuPDF-extracted baseline coordinate using the inherited color (white stays CMYK `0 0 0 0`,
       dark/black strictly forced to CMYK `K100` `0 0 0 1`).
"""

from __future__ import annotations

import io
import itertools
import logging
import re
from dataclasses import dataclass, field
from typing import Any

import fitz
import pikepdf
from reportlab.lib.colors import CMYKColor
from reportlab.pdfgen import canvas as rl_canvas

logger = logging.getLogger(__name__)

PLACEHOLDER_REGEX = re.compile(r"\{\{(?:PAGE|SECTION|P_ART_\d+)\}\}")

# Common Adobe Glyph List names needed for standard simple-font /Differences decoding
_ADOBE_GLYPH_MAP: dict[str, str] = {
    "space": " ",
    "braceleft": "{",
    "braceright": "}",
    "underscore": "_",
    "hyphen": "-",
    "period": ".",
    "comma": ",",
    "colon": ":",
    "slash": "/",
    "zero": "0",
    "one": "1",
    "two": "2",
    "three": "3",
    "four": "4",
    "five": "5",
    "six": "6",
    "seven": "7",
    "eight": "8",
    "nine": "9",
    **{ch: ch for ch in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"},
}


def rgb_to_print_cmyk(r: int, g: int, b: int) -> tuple[float, float, float, float]:
    """Convert 8-bit RGB color from PyMuPDF into print-safe CMYK obeying the K100 pure-black rule."""
    # Reversed white / near-white (including warm paper white on dark covers)
    if r >= 242 and g >= 242 and b >= 242:
        return (0.0, 0.0, 0.0, 0.0)
    # Near-black neutral -> strictly pure CMYK K100 (never 4-color rich black!)
    if max(r, g, b) <= 45 and (max(r, g, b) - min(r, g, b)) <= 18:
        return (0.0, 0.0, 0.0, 1.0)
    # Neutral gray -> K-only gray
    if (max(r, g, b) - min(r, g, b)) <= 12:
        k_val = round(1.0 - (r / 255.0), 3)
        return (0.0, 0.0, 0.0, max(0.0, min(1.0, k_val)))

    rf, gf, bf = r / 255.0, g / 255.0, b / 255.0
    k = 1.0 - max(rf, gf, bf)
    if k >= 0.999:
        return (0.0, 0.0, 0.0, 1.0)
    c = (1.0 - rf - k) / (1.0 - k)
    m = (1.0 - gf - k) / (1.0 - k)
    y = (1.0 - bf - k) / (1.0 - k)
    return (round(c, 3), round(m, 3), round(y, 3), round(k, 3))


def extract_page_placeholders(fitz_page: fitz.Page, raw_dict: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Extract `{{PAGE}}`, `{{SECTION}}`, `{{P_ART_XX}}` placeholder coordinates, baseline, and original color."""
    pw = float(fitz_page.rect.width) if fitz_page.rect.width > 0 else 1.0
    ph = float(fitz_page.rect.height) if fitz_page.rect.height > 0 else 1.0
    text_dict = raw_dict if raw_dict is not None else fitz_page.get_text("dict")

    # Collect all spans for accurate color, font, size, and baseline origin lookup
    spans: list[dict[str, Any]] = []
    found_tokens: set[str] = set()
    for block in text_dict.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            line_str = "".join(sp.get("text", "") for sp in line.get("spans", []))
            for m in PLACEHOLDER_REGEX.finditer(line_str):
                found_tokens.add(m.group(0))
            for sp in line.get("spans", []):
                st = sp.get("text", "")
                if not st:
                    continue
                for m in PLACEHOLDER_REGEX.finditer(st):
                    found_tokens.add(m.group(0))
                spans.append(sp)

    if not found_tokens:
        return []

    results: list[dict[str, Any]] = []
    for token in sorted(found_tokens):
        rects = fitz_page.search_for(token)
        for rect in rects:
            # Find best overlapping span to inherit exact baseline origin, font size, and original color
            best_span: dict[str, Any] | None = None
            best_area = 0.0
            for sp in spans:
                sb = fitz.Rect(sp.get("bbox", [0, 0, 0, 0]))
                inter = rect & sb
                if not inter.is_empty:
                    area = float(inter.width * inter.height)
                    if area > best_area:
                        best_area = area
                        best_span = sp

            if best_span is not None:
                color_int = int(best_span.get("color", 0))
                r = (color_int >> 16) & 0xFF
                g = (color_int >> 8) & 0xFF
                b = color_int & 0xFF
                font_name = str(best_span.get("font") or "")
                font_size = float(best_span.get("size") or max(8.0, rect.height * 0.85))
                origin = best_span.get("origin")
                origin_pt = (
                    [round(float(rect.x0), 2), round(float(origin[1]), 2)]
                    if origin and len(origin) == 2
                    else [round(float(rect.x0), 2), round(float(rect.y1 - rect.height * 0.15), 2)]
                )
            else:
                r, g, b = 0, 0, 0
                font_name = ""
                font_size = max(8.0, float(rect.height) * 0.85)
                origin_pt = [round(float(rect.x0), 2), round(float(rect.y1 - rect.height * 0.15), 2)]

            cmyk = rgb_to_print_cmyk(r, g, b)
            results.append(
                {
                    "token": token,
                    "bbox": [
                        round(max(0.0, min(1.0, rect.x0 / pw)), 4),
                        round(max(0.0, min(1.0, rect.y0 / ph)), 4),
                        round(max(0.0, min(1.0, rect.x1 / pw)), 4),
                        round(max(0.0, min(1.0, rect.y1 / ph)), 4),
                    ],
                    "rect_pt": [
                        round(float(rect.x0), 2),
                        round(float(rect.y0), 2),
                        round(float(rect.x1), 2),
                        round(float(rect.y1), 2),
                    ],
                    "origin_pt": origin_pt,
                    "font": font_name,
                    "font_size": round(font_size, 2),
                    "color_rgb": [r, g, b],
                    "color_cmyk": list(cmyk),
                    "is_white": cmyk == (0.0, 0.0, 0.0, 0.0),
                }
            )
    return results


def _decode_utf16_hex(hex_str: str) -> str:
    raw = bytes.fromhex(hex_str)
    if len(raw) % 2 == 1:
        raw = b"\x00" + raw
    try:
        return raw.decode("utf-16-be")
    except Exception:  # noqa: BLE001
        return raw.decode("latin-1", errors="ignore")


class FontCodec:
    """Bidirectional PDF font byte <-> Unicode codec parsed from /ToUnicode CMap & /Encoding."""

    def __init__(
        self,
        code_to_str: dict[bytes, str],
        str_to_code: dict[str, bytes],
        code_lengths: list[int],
        is_cid: bool = False,
    ) -> None:
        self.code_to_str = code_to_str
        self.str_to_code = str_to_code
        self.code_lengths = sorted(set(code_lengths) or {1}, reverse=True)
        self.is_cid = is_cid

    @classmethod
    def from_pdf_font(cls, font_obj: pikepdf.Object) -> FontCodec:
        code_to_str: dict[bytes, str] = {}
        str_to_code: dict[str, bytes] = {}
        code_lengths: set[int] = set()
        is_cid = False

        if not isinstance(font_obj, pikepdf.Dictionary):
            return cls._simple_fallback("cp1252")

        subtype = str(font_obj.get("/Subtype", ""))
        if subtype == "/Type0":
            is_cid = True

        # 1. Parse /ToUnicode CMap (authoritative for subset TrueType & Type0 CID fonts!)
        to_uni = font_obj.get("/ToUnicode")
        if to_uni is not None and isinstance(to_uni, pikepdf.Stream):
            try:
                cmap_text = to_uni.read_bytes().decode("latin-1", errors="ignore")
                cls._parse_tounicode_cmap(cmap_text, code_to_str, str_to_code, code_lengths)
            except Exception as exc:  # noqa: BLE001
                logger.debug("ToUnicode CMap parse warning: %s", exc)

        # 2. For simple non-CID fonts without ToUnicode, fall back to /Encoding + /Differences
        if not code_to_str and not is_cid:
            cls._load_simple_encoding(font_obj, code_to_str, str_to_code, code_lengths)

        if not code_to_str and not is_cid:
            return cls._simple_fallback("cp1252")

        return cls(
            code_to_str=code_to_str,
            str_to_code=str_to_code,
            code_lengths=list(code_lengths) or ([2] if is_cid else [1]),
            is_cid=is_cid,
        )

    @classmethod
    def _simple_fallback(cls, py_encoding: str) -> FontCodec:
        c2s: dict[bytes, str] = {}
        s2c: dict[str, bytes] = {}
        for b in range(32, 127):
            raw = bytes([b])
            ch = raw.decode(py_encoding, errors="ignore")
            if ch:
                c2s[raw] = ch
                s2c.setdefault(ch, raw)
        return cls(c2s, s2c, [1], is_cid=False)

    @staticmethod
    def _parse_tounicode_cmap(
        cmap_text: str,
        code_to_str: dict[bytes, str],
        str_to_code: dict[str, bytes],
        code_lengths: set[int],
    ) -> None:
        # Parse codespacerange to know valid byte widths
        for block in re.findall(r"begincodespacerange(.*?)endcodespacerange", cmap_text, flags=re.S):
            for start_hex, _end_hex in re.findall(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", block):
                if len(start_hex) % 2 == 0 and len(start_hex) > 0:
                    code_lengths.add(len(start_hex) // 2)

        # Parse bfchar entries: <srcHex> <dstHex>
        for block in re.findall(r"beginbfchar(.*?)endbfchar", cmap_text, flags=re.S):
            for src_hex, dst_hex in re.findall(r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", block):
                if len(src_hex) % 2 != 0:
                    src_hex = "0" + src_hex
                raw = bytes.fromhex(src_hex)
                text = _decode_utf16_hex(dst_hex)
                if text:
                    code_to_str[raw] = text
                    code_lengths.add(len(raw))
                    str_to_code.setdefault(text, raw)

        # Parse bfrange entries:
        # Form A: <start> <end> <dstStart>
        # Form B: <start> <end> [<dst1> <dst2> ...]
        for block in re.findall(r"beginbfrange(.*?)endbfrange", cmap_text, flags=re.S):
            # Form B first
            for start_hex, end_hex, arr_body in re.findall(
                r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[(.*?)\]", block, flags=re.S
            ):
                width = max(1, (len(start_hex) + 1) // 2)
                s_int = int(start_hex, 16)
                e_int = int(end_hex, 16)
                dsts = re.findall(r"<([0-9A-Fa-f]+)>", arr_body)
                for offset, dst_hex in enumerate(dsts):
                    code_val = s_int + offset
                    if code_val > e_int:
                        break
                    try:
                        raw = code_val.to_bytes(width, "big")
                    except OverflowError:
                        break
                    text = _decode_utf16_hex(dst_hex)
                    if text:
                        code_to_str[raw] = text
                        code_lengths.add(width)
                        str_to_code.setdefault(text, raw)

            # Form A
            for start_hex, end_hex, dst_hex in re.findall(
                r"<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>", block
            ):
                width = max(1, (len(start_hex) + 1) // 2)
                s_int = int(start_hex, 16)
                e_int = int(end_hex, 16)
                dst_len = max(2, (len(dst_hex) + 1) // 2)
                dst_int = int(dst_hex, 16)
                # Guard against malformed huge ranges
                span = min(e_int - s_int + 1, 4096)
                for offset in range(span):
                    try:
                        raw = (s_int + offset).to_bytes(width, "big")
                        u_bytes = (dst_int + offset).to_bytes(dst_len, "big")
                    except OverflowError:
                        break
                    try:
                        text = u_bytes.decode("utf-16-be")
                    except Exception:  # noqa: BLE001
                        continue
                    if text:
                        code_to_str[raw] = text
                        code_lengths.add(width)
                        str_to_code.setdefault(text, raw)

    @staticmethod
    def _load_simple_encoding(
        font_obj: pikepdf.Dictionary,
        code_to_str: dict[bytes, str],
        str_to_code: dict[str, bytes],
        code_lengths: set[int],
    ) -> None:
        enc = font_obj.get("/Encoding")
        base_name = "/WinAnsiEncoding"
        diffs = None
        if isinstance(enc, pikepdf.Name):
            base_name = str(enc)
        elif isinstance(enc, pikepdf.Dictionary):
            if "/BaseEncoding" in enc:
                base_name = str(enc["/BaseEncoding"])
            diffs = enc.get("/Differences")

        py_enc = "mac_roman" if "MacRoman" in base_name else "cp1252"
        for b in range(32, 256):
            raw = bytes([b])
            try:
                ch = raw.decode(py_enc)
            except Exception:  # noqa: BLE001
                continue
            code_to_str[raw] = ch
            str_to_code.setdefault(ch, raw)
        code_lengths.add(1)

        if diffs is not None and isinstance(diffs, pikepdf.Array):
            cur_code = 0
            for item in diffs:
                if isinstance(item, int):
                    cur_code = int(item)
                elif isinstance(item, pikepdf.Name):
                    gname = str(item).lstrip("/")
                    ch = _ADOBE_GLYPH_MAP.get(gname)
                    if ch and 0 <= cur_code <= 255:
                        raw = bytes([cur_code])
                        code_to_str[raw] = ch
                        str_to_code[ch] = raw
                    cur_code += 1

    def decode(self, raw: bytes) -> str:
        out: list[str] = []
        i = 0
        n = len(raw)
        while i < n:
            matched = False
            for length in self.code_lengths:
                if i + length <= n:
                    chunk = raw[i : i + length]
                    ch = self.code_to_str.get(chunk)
                    if ch is not None:
                        out.append(ch)
                        i += length
                        matched = True
                        break
            if not matched:
                # Advance by smallest code length
                step = self.code_lengths[-1] if self.code_lengths else 1
                i += step
        return "".join(out)

    def encode(self, text: str) -> bytes | None:
        """Encode Unicode string into exact PDF font bytes. Returns None if ANY char lacks a glyph."""
        parts: list[bytes] = []
        for ch in text:
            code = self.str_to_code.get(ch)
            if code is None:
                return None
            parts.append(code)
        return b"".join(parts)


def _load_resource_fonts(resources: pikepdf.Object | None) -> dict[str, FontCodec]:
    fonts: dict[str, FontCodec] = {}
    if not isinstance(resources, pikepdf.Dictionary):
        return fonts
    font_dict = resources.get("/Font")
    if not isinstance(font_dict, pikepdf.Dictionary):
        return fonts
    for name, font_obj in font_dict.items():
        try:
            fonts[str(name)] = FontCodec.from_pdf_font(font_obj)
        except Exception as exc:  # noqa: BLE001
            logger.debug("Skipping font %s codec init: %s", name, exc)
    return fonts


def _decode_text_op(op_name: str, operands: list[Any], codec: FontCodec) -> str:
    if op_name in {"Tj", "'"} and operands and isinstance(operands[0], pikepdf.String):
        return codec.decode(bytes(operands[0]))
    if op_name == '"' and len(operands) >= 3 and isinstance(operands[2], pikepdf.String):
        return codec.decode(bytes(operands[2]))
    if op_name == "TJ" and operands and isinstance(operands[0], pikepdf.Array):
        return "".join(
            codec.decode(bytes(elem)) for elem in operands[0] if isinstance(elem, pikepdf.String)
        )
    return ""


def _rebuild_text_op(
    op_name: str,
    operands: list[Any],
    encoded_bytes: bytes,
) -> tuple[list[Any], pikepdf.Operator]:
    if op_name == "Tj":
        return ([pikepdf.String(encoded_bytes)], pikepdf.Operator("Tj"))
    if op_name == "'":
        return ([pikepdf.String(encoded_bytes)], pikepdf.Operator("'"))
    if op_name == '"':
        return ([operands[0], operands[1], pikepdf.String(encoded_bytes)], pikepdf.Operator('"'))
    # TJ -> emit clean single-element array or Tj (using TJ array keeps semantics identical)
    return ([pikepdf.Array([pikepdf.String(encoded_bytes)])], pikepdf.Operator("TJ"))


@dataclass
class PlaceholderReplaceStats:
    found_tokens: set[str] = field(default_factory=set)
    native_replaced: int = 0
    removed_only: int = 0
    fallback_tokens: list[tuple[str, str]] = field(default_factory=list)  # (token, target_text)


_XOBJ_CLONE_COUNTER = itertools.count(1)
_MAX_XOBJ_DEPTH = 8


def _rewrite_content_stream(
    owner: pikepdf.Page | pikepdf.Stream,
    resources: pikepdf.Object | None,
    token_map: dict[str, str],  # token -> replacement string ("" means remove / suppress!)
    pdf: pikepdf.Pdf,
    stats: PlaceholderReplaceStats,
    visited_xobjs: set[tuple[int, int]],
    depth: int = 0,
) -> bool:
    """Parse and rewrite `Tj`/`TJ` instructions in `owner` (and nested Form XObjects). Returns True if modified."""
    fonts = _load_resource_fonts(resources)
    try:
        instructions = list(pikepdf.parse_content_stream(owner))
    except Exception as exc:  # noqa: BLE001
        logger.debug("Content stream parse failed: %s", exc)
        return False

    xobj_dict = (
        resources.get("/XObject")
        if isinstance(resources, pikepdf.Dictionary)
        else None
    )

    tokens_sorted = sorted(token_map.keys(), key=len, reverse=True)
    current_codec: FontCodec | None = None
    new_instructions: list[tuple[list[Any], pikepdf.Operator]] = []
    modified = False

    i = 0
    total_ops = len(instructions)
    while i < total_ops:
        operands, operator = instructions[i]
        op_name = str(operator)

        if op_name == "Tf" and operands:
            fname = str(operands[0])
            current_codec = fonts.get(fname)
            new_instructions.append((operands, operator))
            i += 1
            continue

        # Recursively handle Form XObjects invoked via `Do` (clone if mutated so shared forms don't bleed across pages)
        if (
            op_name == "Do"
            and operands
            and depth < _MAX_XOBJ_DEPTH
            and isinstance(xobj_dict, pikepdf.Dictionary)
        ):
            xname = str(operands[0])
            xobj = xobj_dict.get(xname)
            if (
                isinstance(xobj, pikepdf.Stream)
                and str(xobj.get("/Subtype", "")) == "/Form"
            ):
                objgen = xobj.objgen
                already_seen = objgen != (0, 0) and objgen in visited_xobjs
                if not already_seen:
                    x_res = xobj.get("/Resources") or resources
                    peek_stats = PlaceholderReplaceStats()
                    try:
                        raw_form_bytes = xobj.read_bytes()
                    except Exception as exc:  # noqa: BLE001
                        logger.debug("Skipping unreadable Form XObject %s: %s", xname, exc)
                        raw_form_bytes = None
                    if raw_form_bytes is not None:
                        # Create an independent indirect stream copy within the same PDF so shared Form XObjects never bleed across pages
                        form_copy = pikepdf.Stream(pdf, raw_form_bytes)
                        for k, v in xobj.items():
                            if k not in {"/Length", "/Filter", "/DecodeParms"}:
                                form_copy[k] = v
                        sub_visited = set(visited_xobjs)
                        if objgen != (0, 0):
                            sub_visited.add(objgen)
                        if _rewrite_content_stream(
                            form_copy,
                            x_res,
                            token_map,
                            pdf,
                            peek_stats,
                            sub_visited,
                            depth=depth + 1,
                        ):
                            # Attach cloned Form XObject under a guaranteed collision-free unique name
                            if isinstance(resources, pikepdf.Dictionary):
                                if "/XObject" not in resources:
                                    resources["/XObject"] = pikepdf.Dictionary()
                                target_xobjs = resources["/XObject"]
                                new_xname = pikepdf.Name(f"{xname}_sp{next(_XOBJ_CLONE_COUNTER)}")
                                while new_xname in target_xobjs:
                                    new_xname = pikepdf.Name(
                                        f"{xname}_sp{next(_XOBJ_CLONE_COUNTER)}"
                                    )
                                target_xobjs[new_xname] = form_copy
                                new_instructions.append(([new_xname], operator))
                                modified = True
                                stats.found_tokens.update(peek_stats.found_tokens)
                                stats.native_replaced += peek_stats.native_replaced
                                stats.removed_only += peek_stats.removed_only
                                stats.fallback_tokens.extend(peek_stats.fallback_tokens)
                                i += 1
                                continue
            new_instructions.append((operands, operator))
            i += 1
            continue

        if op_name in {"Tj", "TJ", "'", '"'} and current_codec is not None:
            decoded = _decode_text_op(op_name, operands, current_codec)

            # Support placeholders split across consecutive Tj/TJ ops in the same BT..ET block (e.g. `({{) Tj (PAGE) Tj (}}) Tj`)
            merged_indices = [i]
            combined_text = decoded
            if "{{" in decoded and not any(t in decoded for t in tokens_sorted):
                look = i + 1
                temp_text = decoded
                temp_indices = [i]
                while look < total_ops and len(temp_indices) < 8:
                    l_ops, l_op = instructions[look]
                    l_name = str(l_op)
                    if l_name in {"ET", "Tf", "BT", "Q", "q"}:
                        break
                    if l_name in {"Tj", "TJ"}:
                        part = _decode_text_op(l_name, l_ops, current_codec)
                        temp_text += part
                        temp_indices.append(look)
                        if any(t in temp_text for t in tokens_sorted):
                            combined_text = temp_text
                            merged_indices = temp_indices
                            break
                    elif l_name not in {"Tc", "Tw", "Tz", "TL", "Ts"}:
                        break
                    look += 1

            matched_tokens = [t for t in tokens_sorted if t in combined_text]
            if matched_tokens:
                modified = True
                for t in matched_tokens:
                    stats.found_tokens.add(t)

                # Apply all matched replacements on combined_text
                replaced_text = combined_text
                all_suppressed = True
                for t in matched_tokens:
                    repl = token_map[t]
                    if repl != "":
                        all_suppressed = False
                    replaced_text = replaced_text.replace(t, repl)

                if replaced_text == "":
                    # Cleanly drop the drawing op(s) completely — zero white box!
                    stats.removed_only += 1
                else:
                    # Try Path 1: Native in-place font CMap encoding!
                    encoded = current_codec.encode(replaced_text)
                    if encoded is not None:
                        new_instructions.append(_rebuild_text_op(op_name, operands, encoded))
                        if all_suppressed:
                            stats.removed_only += 1
                        else:
                            stats.native_replaced += 1
                    else:
                        # Path 2 Fallback: Strip the token(s) cleanly from the content stream
                        # and record fallback redraw for ReportLab same-color overlay!
                        stripped_text = combined_text
                        for t in matched_tokens:
                            stripped_text = stripped_text.replace(t, "")
                            if token_map[t] != "":
                                stats.fallback_tokens.append((t, token_map[t]))

                        if stripped_text.strip():
                            rem_encoded = current_codec.encode(stripped_text)
                            if rem_encoded is not None:
                                new_instructions.append(
                                    _rebuild_text_op(op_name, operands, rem_encoded)
                                )
                        stats.removed_only += 1

                # Preserve any non-text state ops between merged indices, skip merged text ops
                last_idx = merged_indices[-1]
                for k in range(i + 1, last_idx + 1):
                    if k not in merged_indices:
                        new_instructions.append(instructions[k])
                i = last_idx + 1
                continue

        new_instructions.append((operands, operator))
        i += 1

    if modified:
        new_stream_bytes = pikepdf.unparse_content_stream(new_instructions)
        if isinstance(owner, pikepdf.Page):
            owner.Contents = pdf.make_stream(new_stream_bytes)
        else:
            owner.write(new_stream_bytes)
    return modified


def _build_fallback_overlay_pdf(
    media_w_pt: float,
    media_h_pt: float,
    draws: list[dict[str, Any]],
    font_name: str,
) -> bytes:
    """Create a transparent ReportLab overlay redrawing fallback tokens in their inherited CMYK color."""
    buf = io.BytesIO()
    c = rl_canvas.Canvas(buf, pagesize=(media_w_pt, media_h_pt), initialFontName=font_name)
    for item in draws:
        cmyk = item["color_cmyk"]
        c.setFillColor(CMYKColor(cmyk[0], cmyk[1], cmyk[2], cmyk[3]))
        font_size = max(6.0, min(48.0, float(item["font_size"])))
        c.setFont(font_name, font_size)
        # Convert PyMuPDF top-left baseline origin (ox, oy) to ReportLab bottom-left (x, y)
        rl_x = float(item["origin_x"])
        rl_y = media_h_pt - float(item["origin_y"])
        c.drawString(rl_x, rl_y, str(item["text"]))
    c.showPage()
    c.save()
    return buf.getvalue()


def process_page_placeholders(
    pdf_bytes: bytes,
    page_token_maps: dict[int, dict[str, str]],
    fallback_font_name: str,
) -> tuple[bytes, dict[int, PlaceholderReplaceStats]]:
    """Apply lossless `pikepdf` content-stream placeholder replacement (+ ReportLab same-color fallback)
    across specified 0-based page indices of a PDF.

    `page_token_maps`: `{page_idx: {"{{PAGE}}": "06", "{{SECTION}}": "风物志"}}`
      (pass `""` as replacement value to cleanly remove/suppress the token without white masks).
    """
    if not page_token_maps:
        return pdf_bytes, {}

    # Pre-extract PyMuPDF placeholder coordinates & original colors BEFORE mutating streams
    # (only needed if Path 2 fallback triggers on any page, fast in C!)
    fitz_placeholders_by_page: dict[int, list[dict[str, Any]]] = {}
    fdoc = fitz.open(stream=pdf_bytes, filetype="pdf")
    try:
        for p_idx in page_token_maps:
            if 0 <= p_idx < len(fdoc):
                fitz_placeholders_by_page[p_idx] = extract_page_placeholders(fdoc[p_idx])
    finally:
        fdoc.close()

    stats_by_page: dict[int, PlaceholderReplaceStats] = {}
    out_buf = io.BytesIO()

    with pikepdf.open(io.BytesIO(pdf_bytes)) as pdf:
        for p_idx, token_map in page_token_maps.items():
            if not (0 <= p_idx < len(pdf.pages)) or not token_map:
                continue
            page = pdf.pages[p_idx]
            stats = PlaceholderReplaceStats()
            _rewrite_content_stream(
                owner=page,
                resources=page.get("/Resources"),
                token_map=token_map,
                pdf=pdf,
                stats=stats,
                visited_xobjs=set(),
            )
            stats_by_page[p_idx] = stats

            # Path 2 Fallback: If any token lacked glyphs in embedded subset font, redraw cleanly
            # in its exact PyMuPDF baseline coordinate + inherited CMYK color (NO white mask!)
            if stats.fallback_tokens:
                mb = [float(v) for v in page.MediaBox]
                media_w = abs(mb[2] - mb[0])
                media_h = abs(mb[3] - mb[1])
                ph_list = list(fitz_placeholders_by_page.get(p_idx, []))
                draws: list[dict[str, Any]] = []
                for tok, repl_text in stats.fallback_tokens:
                    match_idx = next(
                        (idx for idx, item in enumerate(ph_list) if item["token"] == tok),
                        None,
                    )
                    if match_idx is not None:
                        meta = ph_list.pop(match_idx)
                        draws.append(
                            {
                                "text": repl_text,
                                "origin_x": meta["origin_pt"][0],
                                "origin_y": meta["origin_pt"][1],
                                "font_size": meta["font_size"],
                                "color_cmyk": meta["color_cmyk"],
                            }
                        )
                if draws:
                    ov_bytes = _build_fallback_overlay_pdf(
                        media_w_pt=media_w,
                        media_h_pt=media_h,
                        draws=draws,
                        font_name=fallback_font_name,
                    )
                    with pikepdf.open(io.BytesIO(ov_bytes)) as ov_pdf:
                        page.add_overlay(ov_pdf.pages[0])

        pdf.save(out_buf)

    return out_buf.getvalue(), stats_by_page
