from __future__ import annotations

import io
import re
import zipfile
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime

from lxml import etree

from app.services.doc_extractor import (
    MAX_DOCX_ENTRY_UNCOMPRESSED_BYTES,
    MAX_DOCX_XML_ENTRY_BYTES,
    read_zip_member_bounded,
    validate_docx_archive,
)

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships"
CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types"
XML_NS = "http://www.w3.org/XML/1998/namespace"

COMMENTS_REL_TYPE = (
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"
)
COMMENTS_CONTENT_TYPE = (
    "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"
)

W = f"{{{W_NS}}}"
R = f"{{{R_NS}}}"
XML_SPACE = f"{{{XML_NS}}}space"

WS_RE = re.compile(r"\s+")
INVALID_XML_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def _sanitize_xml_text(text: str) -> str:
    return INVALID_XML_CTRL_RE.sub("", text or "")


def _parse_xml_safe(xml_bytes: bytes) -> etree._Element:
    parser = etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        dtd_validation=False,
        load_dtd=False,
        huge_tree=False,
    )
    return etree.fromstring(xml_bytes, parser=parser)


@dataclass(frozen=True)
class WordCommentInput:
    author_name: str
    comment_text: str
    created_at: datetime
    paragraph_index: int | None = None
    quote_text: str | None = None
    is_resolved: bool = False


def _norm_ws(text: str) -> str:
    return WS_RE.sub("", text or "").strip()


def _paragraph_text(p_el: etree._Element) -> str:
    parts = [t.text for t in p_el.iter(f"{W}t") if t.text]
    return "".join(parts).strip()


def _make_initials(author: str) -> str:
    cleaned = (author or "编").strip()
    if not cleaned:
        return "编"
    return cleaned[:2].upper()


def _format_comment_lines(item: WordCommentInput) -> list[str]:
    lines: list[str] = []
    header_bits: list[str] = []
    if item.is_resolved:
        header_bits.append("【已销项】")
    if item.paragraph_index:
        header_bits.append(f"[第 {item.paragraph_index} 段]")
    if item.quote_text and item.quote_text.strip():
        header_bits.append(f"引文：「{item.quote_text.strip()}」")
    if header_bits:
        lines.append(" ".join(header_bits))

    body_lines = (item.comment_text or "").splitlines() or [""]
    lines.extend(body_lines)
    return lines


def _pick_target_paragraph(
    item: WordCommentInput,
    body_non_empty: list[etree._Element],
    all_non_empty: list[etree._Element],
    body_el: etree._Element,
) -> etree._Element:
    norm_quote = _norm_ws(item.quote_text or "")

    # 1. If paragraph_index is given and matches quote_text (or quote_text is absent), honor it directly
    if item.paragraph_index and item.paragraph_index >= 1 and body_non_empty:
        idx = min(item.paragraph_index - 1, len(body_non_empty) - 1)
        candidate = body_non_empty[idx]
        if not norm_quote or norm_quote in _norm_ws(_paragraph_text(candidate)):
            return candidate

    # 2. Quote substring match across body paragraphs, then across all paragraphs (e.g., table cells)
    if norm_quote:
        for p in body_non_empty:
            if norm_quote in _norm_ws(_paragraph_text(p)):
                return p
        for p in all_non_empty:
            if norm_quote in _norm_ws(_paragraph_text(p)):
                return p

    # 3. Paragraph index fallback even when quote didn't match verbatim
    if item.paragraph_index and item.paragraph_index >= 1 and body_non_empty:
        idx = min(item.paragraph_index - 1, len(body_non_empty) - 1)
        return body_non_empty[idx]

    # 4. First available non-empty paragraph
    if body_non_empty:
        return body_non_empty[0]
    if all_non_empty:
        return all_non_empty[0]

    # 5. Degenerate empty document fallback: insert a paragraph before sectPr
    p_new = etree.Element(f"{W}p")
    sect_pr = body_el.find(f"{W}sectPr")
    if sect_pr is not None:
        body_el.insert(body_el.index(sect_pr), p_new)
    else:
        body_el.append(p_new)
    return p_new


def _ensure_comments_relationship(rels_bytes: bytes | None) -> bytes:
    if rels_bytes:
        rels_root = _parse_xml_safe(rels_bytes)
    else:
        rels_root = etree.Element(f"{{{REL_NS}}}Relationships", nsmap={None: REL_NS})

    for rel in rels_root.findall(f"{{{REL_NS}}}Relationship"):
        if rel.get("Type") == COMMENTS_REL_TYPE:
            return etree.tostring(
                rels_root, xml_declaration=True, encoding="UTF-8", standalone=True
            )

    max_rid = 0
    for rel in rels_root.findall(f"{{{REL_NS}}}Relationship"):
        rid = rel.get("Id") or ""
        m = re.match(r"^rId(\d+)$", rid)
        if m:
            max_rid = max(max_rid, int(m.group(1)))

    new_rel = etree.SubElement(rels_root, f"{{{REL_NS}}}Relationship")
    new_rel.set("Id", f"rId{max_rid + 1}")
    new_rel.set("Type", COMMENTS_REL_TYPE)
    new_rel.set("Target", "comments.xml")
    return etree.tostring(rels_root, xml_declaration=True, encoding="UTF-8", standalone=True)


def _ensure_comments_content_type(ct_bytes: bytes) -> bytes:
    ct_root = _parse_xml_safe(ct_bytes)
    for ov in ct_root.findall(f"{{{CT_NS}}}Override"):
        if (ov.get("PartName") or "").lower() == "/word/comments.xml":
            return etree.tostring(
                ct_root, xml_declaration=True, encoding="UTF-8", standalone=True
            )

    ov = etree.SubElement(ct_root, f"{{{CT_NS}}}Override")
    ov.set("PartName", "/word/comments.xml")
    ov.set("ContentType", COMMENTS_CONTENT_TYPE)
    return etree.tostring(ct_root, xml_declaration=True, encoding="UTF-8", standalone=True)


def inject_comments_into_docx(
    docx_bytes: bytes,
    comments: Iterable[WordCommentInput],
) -> bytes:
    """Inject native OOXML Word comments into an existing .docx without altering original styling."""
    comment_list = list(comments)
    if not comment_list:
        return docx_bytes

    validate_docx_archive(docx_bytes)

    in_buf = io.BytesIO(docx_bytes)
    with zipfile.ZipFile(in_buf, "r") as zf:
        entries = zf.infolist()
        name_set = {info.filename for info in entries}

        if "word/document.xml" not in name_set:
            raise ValueError("无效的 .docx 文件：缺少 word/document.xml")
        if "[Content_Types].xml" not in name_set:
            raise ValueError("无效的 .docx 文件：缺少 [Content_Types].xml")

        doc_root = _parse_xml_safe(
            read_zip_member_bounded(zf, "word/document.xml", MAX_DOCX_XML_ENTRY_BYTES)
        )
        body_el = doc_root.find(f"{W}body")
        if body_el is None:
            raise ValueError("无效的 .docx 文件：缺少 w:body")

        # Load or create word/comments.xml
        if "word/comments.xml" in name_set:
            comments_root = _parse_xml_safe(
                read_zip_member_bounded(zf, "word/comments.xml", MAX_DOCX_XML_ENTRY_BYTES)
            )
        else:
            comments_root = etree.Element(
                f"{W}comments",
                nsmap={"w": W_NS, "r": R_NS},
            )

        # Find highest existing comment ID across comments.xml and document.xml
        max_cid = -1
        for el in comments_root.findall(f"{W}comment"):
            raw_id = el.get(f"{W}id")
            if raw_id and raw_id.lstrip("-").isdigit():
                max_cid = max(max_cid, int(raw_id))
        for tag in (f"{W}commentRangeStart", f"{W}commentRangeEnd", f"{W}commentReference"):
            for el in doc_root.iter(tag):
                raw_id = el.get(f"{W}id")
                if raw_id and raw_id.lstrip("-").isdigit():
                    max_cid = max(max_cid, int(raw_id))
        next_cid = max_cid + 1

        # Build paragraph indices matching doc_extractor.parse_docx_bytes (direct non-empty body <w:p>)
        body_non_empty = [
            p for p in body_el.findall(f"{W}p") if _paragraph_text(p)
        ]
        all_non_empty = [
            p for p in body_el.iter(f"{W}p") if _paragraph_text(p)
        ]

        for item in comment_list:
            cid = str(next_cid)
            next_cid += 1

            target_p = _pick_target_paragraph(item, body_non_empty, all_non_empty, body_el)

            # Insert commentRangeStart right after <w:pPr> (OOXML requires w:pPr to remain child 0)
            p_pr = target_p.find(f"{W}pPr")
            insert_pos = (target_p.index(p_pr) + 1) if p_pr is not None else 0
            start_el = etree.Element(f"{W}commentRangeStart")
            start_el.set(f"{W}id", cid)
            target_p.insert(insert_pos, start_el)

            # Append commentRangeEnd + reference run at end of target paragraph
            end_el = etree.SubElement(target_p, f"{W}commentRangeEnd")
            end_el.set(f"{W}id", cid)

            ref_run = etree.SubElement(target_p, f"{W}r")
            ref_rpr = etree.SubElement(ref_run, f"{W}rPr")
            ref_style = etree.SubElement(ref_rpr, f"{W}rStyle")
            ref_style.set(f"{W}val", "CommentReference")
            ref_el = etree.SubElement(ref_run, f"{W}commentReference")
            ref_el.set(f"{W}id", cid)

            # Add <w:comment> entry into word/comments.xml
            c_el = etree.SubElement(comments_root, f"{W}comment")
            c_el.set(f"{W}id", cid)
            clean_author = _sanitize_xml_text(item.author_name or "编辑部") or "编辑部"
            c_el.set(f"{W}author", clean_author)
            dt = item.created_at
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=UTC)
            c_el.set(f"{W}date", dt.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"))
            c_el.set(f"{W}initials", _make_initials(clean_author))

            for line in _format_comment_lines(item):
                cp = etree.SubElement(c_el, f"{W}p")
                cr = etree.SubElement(cp, f"{W}r")
                ct = etree.SubElement(cr, f"{W}t")
                ct.set(XML_SPACE, "preserve")
                ct.text = _sanitize_xml_text(line)

        new_doc_bytes = etree.tostring(
            doc_root, xml_declaration=True, encoding="UTF-8", standalone=True
        )
        new_comments_bytes = etree.tostring(
            comments_root, xml_declaration=True, encoding="UTF-8", standalone=True
        )
        rels_path = "word/_rels/document.xml.rels"
        new_rels_bytes = _ensure_comments_relationship(
            read_zip_member_bounded(zf, rels_path, MAX_DOCX_XML_ENTRY_BYTES)
            if rels_path in name_set
            else None
        )
        new_ct_bytes = _ensure_comments_content_type(
            read_zip_member_bounded(zf, "[Content_Types].xml", MAX_DOCX_XML_ENTRY_BYTES)
        )

        out_buf = io.BytesIO()
        replaced = {
            "word/document.xml": new_doc_bytes,
            "word/comments.xml": new_comments_bytes,
            rels_path: new_rels_bytes,
            "[Content_Types].xml": new_ct_bytes,
        }
        written: set[str] = set()

        with zipfile.ZipFile(out_buf, "w", compression=zipfile.ZIP_DEFLATED) as out_zf:
            for info in entries:
                fname = info.filename
                if fname in replaced:
                    out_zf.writestr(fname, replaced[fname])
                    written.add(fname)
                else:
                    out_zf.writestr(
                        info,
                        read_zip_member_bounded(zf, info, MAX_DOCX_ENTRY_UNCOMPRESSED_BYTES),
                    )
                    written.add(fname)
            for fname, payload in replaced.items():
                if fname not in written:
                    out_zf.writestr(fname, payload)

    return out_buf.getvalue()
