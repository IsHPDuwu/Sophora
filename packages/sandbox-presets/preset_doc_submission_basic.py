"""官方预置脚本：上游投稿基础体检 (preset_doc_submission_basic)

检查上游文稿的纯文字字数区间、原始配图分辨率下限及占位符遗漏。
可覆写 params:
  - min_words: 最低字数，默认 300
  - max_words: 最高字数，默认 15000
  - min_image_long_edge: 原始配图长边最低像素，默认 1200
"""

import re


PLACEHOLDER_PATTERN = re.compile(
    r"(TODO|TBD|FIXME|待补充?|【待[^】]{0,12}】|\{\{[^}]{1,40}\}\}|XXX{1,})",
    re.IGNORECASE,
)


def validate(target, context):
    findings = []
    if target.get("type") != "doc":
        return findings

    params = context.get("params") or {}
    min_words = int(params.get("min_words", 300))
    max_words = int(params.get("max_words", 15000))
    min_long_edge = int(params.get("min_image_long_edge", 1200))

    word_count = int(target.get("word_count") or 0)
    if word_count < min_words:
        findings.append(
            {
                "level": "WARNING",
                "page": None,
                "location": "全文字数",
                "bbox": None,
                "message": f"稿件字数偏少：当前 {word_count} 字（建议 ≥ {min_words} 字）",
                "suggestion": "请核实是否上传了完整定稿文本，避免仅包含提纲或摘要。",
            }
        )
    elif word_count > max_words:
        findings.append(
            {
                "level": "WARNING",
                "page": None,
                "location": "全文字数",
                "bbox": None,
                "message": f"稿件字数超出上限：当前 {word_count} 字（建议 ≤ {max_words} 字）",
                "suggestion": "请与责编沟通删减篇幅或拆分连载，以免排版爆页。",
            }
        )

    for img in target.get("images", []):
        fname = str(img.get("filename") or "未命名图片")
        w = int(img.get("width") or 0)
        h = int(img.get("height") or 0)
        long_edge = max(w, h)
        if long_edge > 0 and long_edge < min_long_edge:
            findings.append(
                {
                    "level": "ERROR",
                    "page": None,
                    "location": f"配图 · {fname}",
                    "bbox": None,
                    "message": (
                        f"配图分辨率不足：{w}×{h}px（长边 {long_edge}px < 要求 {min_long_edge}px，"
                        "疑似微信压缩图或网页缩略图）"
                    ),
                    "suggestion": "请重新提供相机/设计原图（非微信直接转发的压缩图），以确保 300 DPI 印刷清晰度。",
                }
            )

    for para in target.get("paragraphs", []):
        pidx = para.get("index", 1)
        text = str(para.get("text") or "")
        matches = PLACEHOLDER_PATTERN.findall(text)
        if matches:
            unique_hits = sorted(set(matches))[:5]
            findings.append(
                {
                    "level": "WARNING",
                    "page": None,
                    "location": f"第 {pidx} 段",
                    "bbox": None,
                    "message": f"检测到疑似未替换占位符：{'、'.join(unique_hits)}",
                    "suggestion": "请在定稿前补全实际内容并移除临时占位标记。",
                }
            )

    return findings
