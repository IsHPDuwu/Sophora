"""官方预置脚本：内芯尺寸与出血规范 (preset_geometry_bleed)

检查页面 TrimBox 净尺寸与刊期设定是否一致，以及四边出血位是否达到最小要求（默认 3mm）。
可覆写 params:
  - tolerance_mm: 尺寸容差，默认 1.0
  - min_bleed_mm: 最小出血值，默认读取 context.bleed_mm (3.0)
"""


def validate(target, context):
    findings = []
    if target.get("type") != "pdf":
        return findings

    # 若当前坑位是跨页外封，交由 preset_cover_spread_check 处理
    if context.get("slot_type") == "cover" and context.get("cover_position") == "FULL_SPREAD":
        return findings

    params = context.get("params") or {}
    expected_w = float(params.get("page_width_mm", context.get("page_width_mm") or 210.0))
    expected_h = float(params.get("page_height_mm", context.get("page_height_mm") or 297.0))
    min_bleed = float(params.get("min_bleed_mm", context.get("bleed_mm") or 3.0))
    tol = float(params.get("tolerance_mm", 1.0))

    for page in target.get("pages", []):
        page_num = page.get("page", 1)
        trim_w = float(page.get("trim_width_mm") or page.get("width_mm") or 0.0)
        trim_h = float(page.get("trim_height_mm") or page.get("height_mm") or 0.0)

        if abs(trim_w - expected_w) > tol or abs(trim_h - expected_h) > tol:
            findings.append(
                {
                    "level": "ERROR",
                    "page": page_num,
                    "location": f"第 {page_num} 页",
                    "bbox": [0.01, 0.01, 0.99, 0.99],
                    "message": (
                        f"页面净尺寸不符：当前 {trim_w:.1f}×{trim_h:.1f}mm，"
                        f"期望 {expected_w:.1f}×{expected_h:.1f}mm（允许误差 ±{tol:.1f}mm）"
                    ),
                    "suggestion": "请在排版软件中按刊期母版净尺寸重新设置页面并导出含 TrimBox/BleedBox 的印刷 PDF。",
                }
            )

        bleed = page.get("bleed_margins_mm") or {}
        if min_bleed > 0:
            short_sides = []
            for side_key, side_label in [
                ("left", "左"),
                ("right", "右"),
                ("top", "上"),
                ("bottom", "下"),
            ]:
                val = float(bleed.get(side_key, 0.0))
                if val + 0.3 < min_bleed:
                    short_sides.append(f"{side_label}侧 {val:.1f}mm")

            if short_sides:
                findings.append(
                    {
                        "level": "ERROR",
                        "page": page_num,
                        "location": f"第 {page_num} 页",
                        "bbox": [0.0, 0.0, 1.0, 1.0],
                        "message": f"出血位不足（要求 ≥ {min_bleed:.1f}mm）：{'、'.join(short_sides)}",
                        "suggestion": "导出 PDF 时请勾选“使用文档出血设置”（至少 3mm），并确保背景元素延伸至出血线。",
                    }
                )

    return findings
