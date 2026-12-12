"""官方预置脚本：图像精度与印刷色彩检查 (preset_image_cmyk_dpi)

检查页面位图有效 DPI（默认 ≥ 300）、拦截 RGB 图像及正文四色黑文字。
可覆写 params:
  - min_dpi: 最小允许有效 DPI，默认 300
  - forbid_rgb: 是否禁止 RGB 图像，默认 True
  - check_rich_black: 是否检测正文四色黑，默认 True
"""


def validate(target, context):
    findings = []
    if target.get("type") != "pdf":
        return findings

    params = context.get("params") or {}
    min_dpi = float(params.get("min_dpi", 300))
    forbid_rgb = bool(params.get("forbid_rgb", True))
    check_rich_black = bool(params.get("check_rich_black", True))

    for page in target.get("pages", []):
        page_num = page.get("page", 1)

        for idx, img in enumerate(page.get("images", []), start=1):
            dpi = float(img.get("effective_dpi") or 0.0)
            bbox = img.get("bbox")
            cs = str(img.get("colorspace") or "Unknown")
            pw = img.get("pixel_width", 0)
            ph = img.get("pixel_height", 0)

            if dpi > 0 and dpi < min_dpi:
                findings.append(
                    {
                        "level": "ERROR",
                        "page": page_num,
                        "location": f"第 {page_num} 页 · 图 {idx}",
                        "bbox": bbox,
                        "message": (
                            f"图片有效分辨率过低：{dpi:.0f} DPI（要求 ≥ {min_dpi:.0f} DPI，"
                            f"原始像素 {pw}×{ph}）"
                        ),
                        "suggestion": "请从《排版素材包》替换原始高清图片，或缩小图片在版面中的缩放比例。",
                    }
                )

            if forbid_rgb and img.get("is_rgb"):
                findings.append(
                    {
                        "level": "ERROR",
                        "page": page_num,
                        "location": f"第 {page_num} 页 · 图 {idx}",
                        "bbox": bbox,
                        "message": f"检测到非印刷色彩空间图片（{cs}），需转换为 CMYK 或灰度",
                        "suggestion": "请在 Photoshop 或 InDesign 导出配置（颜色转换至目标 CMYK）中完成转色。",
                    }
                )

        if check_rich_black:
            for item in page.get("rich_black_texts", []):
                snippet = str(item.get("text") or "")[:24]
                tac = item.get("tac_percent")
                findings.append(
                    {
                        "level": "WARNING",
                        "page": page_num,
                        "location": f"第 {page_num} 页 · 正文色彩",
                        "bbox": item.get("bbox"),
                        "message": (
                            f"检测到疑似四色黑正文文字「{snippet}」"
                            + (f"（总墨量 {tac:.0f}%）" if tac else "")
                        ),
                        "suggestion": "正文小号黑字请强制使用单色黑 K100 (C0 M0 Y0 K100)，防止印刷套准重影。",
                    }
                )

    return findings
