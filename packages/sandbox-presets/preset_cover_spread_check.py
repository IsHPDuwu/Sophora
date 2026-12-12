"""官方预置脚本：跨页外封与书脊尺寸校验 (preset_cover_spread_check)

专为外封跨页大展开（封四 + 书脊 + 封一）设计：
校验跨页总净宽是否严格等于 2 * 单页净宽 + 书脊厚度，且高度与四边出血达标。
"""


def validate(target, context):
    findings = []
    if target.get("type") != "pdf":
        return findings

    params = context.get("params") or {}
    single_w = float(params.get("page_width_mm", context.get("page_width_mm") or 210.0))
    single_h = float(params.get("page_height_mm", context.get("page_height_mm") or 297.0))
    spine_w = float(params.get("spine_width_mm", context.get("spine_width_mm") or 0.0))
    min_bleed = float(params.get("min_bleed_mm", context.get("bleed_mm") or 3.0))
    tol = float(params.get("tolerance_mm", 1.0))

    cover_pos = context.get("cover_position") or "FULL_SPREAD"
    if cover_pos != "FULL_SPREAD":
        # 单页外封按单页尺寸校验
        expected_w = single_w
        label = f"单页外封({cover_pos})"
    else:
        expected_w = 2.0 * single_w + spine_w
        label = f"跨页外封(2×{single_w:.1f} + 书脊{spine_w:.1f}mm)"

    for page in target.get("pages", []):
        page_num = page.get("page", 1)
        trim_w = float(page.get("trim_width_mm") or page.get("width_mm") or 0.0)
        trim_h = float(page.get("trim_height_mm") or page.get("height_mm") or 0.0)

        if abs(trim_w - expected_w) > tol or abs(trim_h - single_h) > tol:
            findings.append(
                {
                    "level": "ERROR",
                    "page": page_num,
                    "location": f"第 {page_num} 页（{label}）",
                    "bbox": [0.01, 0.01, 0.99, 0.99],
                    "message": (
                        f"外封净尺寸不符：当前 {trim_w:.1f}×{trim_h:.1f}mm，"
                        f"期望 {expected_w:.1f}×{single_h:.1f}mm"
                    ),
                    "suggestion": (
                        f"请核对刊期书脊厚度（当前配置 {spine_w:.1f}mm），调整跨页封面画板宽度为 "
                        f"{expected_w:.1f}mm 并重新导出。"
                    ),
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
                        "location": f"第 {page_num} 页（外封）",
                        "bbox": [0.0, 0.0, 1.0, 1.0],
                        "message": f"外封出血位不足（要求 ≥ {min_bleed:.1f}mm）：{'、'.join(short_sides)}",
                        "suggestion": "外封四边必须完整包含出血，避免裁切露白边。",
                    }
                )

    return findings
