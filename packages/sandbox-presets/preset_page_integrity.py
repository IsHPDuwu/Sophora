"""官方预置脚本：页数核对与空白页检测 (preset_page_integrity)

核对实际页数与坑位分配页数是否一致，可选奇偶校验，并检测疑似空白页。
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
    require_even = bool(params.get("require_even_pages", False))
    blank_var = float(params.get("blank_variance_threshold", 2.0))

    pages = target.get("pages", [])
    actual_pages = int(target.get("page_count") or len(pages))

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
        page_num = page.get("page", 1)
        variance = float(page.get("pixel_variance", 999.0))
        chars = int(page.get("text_char_count", 0))
        images = page.get("images", [])

        if variance < blank_var and chars == 0 and len(images) == 0:
            findings.append(
                {
                    "level": "WARNING",
                    "page": page_num,
                    "location": f"第 {page_num} 页",
                    "bbox": [0.05, 0.05, 0.95, 0.95],
                    "message": f"检测到疑似空白页（无文本与图像，像素方差 {variance:.2f}）",
                    "suggestion": "请确认该页是否为有意留白，否则请删除多余空白页后重新导出。",
                }
            )

    return findings
