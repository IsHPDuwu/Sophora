"""官方预置脚本：页数核对与空白页检测 (preset_page_integrity)

核对实际页数与坑位分配页数是否一致，兼容“含 P1 留空 + P2 条件过渡封面 + P3 起正文”跨页特化交稿规范，
可选奇偶校验，并检测疑似空白页。
可覆写 params:
  - require_even_pages: 是否要求总页数为偶数，默认 False
  - blank_variance_threshold: 空白页像素方差阈值，默认 2.0
"""


def validate(target, context):
    findings = []
    if target.get("type") != "pdf":
        return findings

    params = context.get("params") or {}
    expected_pages = context.get("expected_pages")
    structure_mode = context.get("delivery_structure_mode") or "standard"
    require_even = bool(params.get("require_even_pages", False))
    blank_var = float(params.get("blank_variance_threshold", 2.0))

    pages = target.get("pages", [])
    actual_pages = int(target.get("page_count") or len(pages))

    if structure_mode == "p1_blank_p2_cond_cover":
        if actual_pages < 3:
            findings.append(
                {
                    "level": "ERROR",
                    "page": 1,
                    "location": "跨页结构核验",
                    "bbox": None,
                    "message": f"跨页特化交稿（P1 留空 + P2 过渡封面 + P3 起正文）至少需 3 页，当前仅 {actual_pages} 页",
                    "suggestion": "请按规范导出完整单份 PDF：P1 留空占位、P2 放置左页过渡封面、P3 起排正文。",
                }
            )
        elif expected_pages and int(expected_pages) > 0:
            expected_raw = int(expected_pages) + 2
            if actual_pages != expected_raw:
                findings.append(
                    {
                        "level": "ERROR",
                        "page": 1,
                        "location": "全篇页数",
                        "bbox": None,
                        "message": f"实际总页数（{actual_pages} 页）与跨页交稿规范不符：正文 {expected_pages}P + P1 留空 + P2 过渡封面，应共 {expected_raw} 页",
                        "suggestion": "请核对是否遗漏 P1 占位页或 P2 过渡封面，或联系主编调整该坑位正文基础页数。",
                    }
                )
    else:
        if expected_pages and int(expected_pages) > 0 and actual_pages != int(expected_pages):
            findings.append(
                {
                    "level": "ERROR",
                    "page": 1,
                    "location": "全篇页数",
                    "bbox": None,
                    "message": f"实际页数（{actual_pages} 页）与坑位分配页数（{expected_pages} 页）不一致",
                    "suggestion": "请调整排版页数以匹配落版规划，或联系主编修改该坑位预计占页数。",
                }
            )

        if require_even and actual_pages % 2 != 0:
            findings.append(
                {
                    "level": "WARNING",
                    "page": actual_pages,
                    "location": "全篇页数",
                    "bbox": None,
                    "message": f"当前总页数为奇数（{actual_pages} 页），可能导致跨页落版错位",
                    "suggestion": "请确认是否需要增补页面或与相邻栏目配平对页。",
                }
            )

    for page in pages:
        page_num = int(page.get("page", 1))
        variance = float(page.get("pixel_variance", 999.0))
        chars = int(page.get("text_char_count", 0))
        images = page.get("images", [])
        is_blank = variance < blank_var and chars == 0 and len(images) == 0

        if structure_mode == "p1_blank_p2_cond_cover" and page_num == 1:
            if not is_blank:
                findings.append(
                    {
                        "level": "WARNING",
                        "page": 1,
                        "location": "第 1 页（P1 占位页）",
                        "bbox": [0.05, 0.05, 0.95, 0.95],
                        "message": "跨页交稿模式下第 1 页（P1）在合刊时会被自动剥离，检测到页面存在文本或图像",
                        "suggestion": "请确认未误将过渡封面或正文内容排在 P1；P1 应留空，P2 为左页过渡封面，P3 起排正文。",
                    }
                )
            continue

        if is_blank:
            label = "第 2 页（P2 过渡封面）" if (structure_mode == "p1_blank_p2_cond_cover" and page_num == 2) else f"第 {page_num} 页"
            findings.append(
                {
                    "level": "WARNING",
                    "page": page_num,
                    "location": label,
                    "bbox": [0.05, 0.05, 0.95, 0.95],
                    "message": f"检测到疑似空白页（无文本与图像，像素方差 {variance:.2f}）",
                    "suggestion": "请确认该页是否为有意留白，否则请补充内容或删除多余空白页后重新导出。",
                }
            )

    return findings
