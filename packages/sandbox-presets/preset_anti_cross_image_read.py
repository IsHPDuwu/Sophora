"""官方预置脚本：防“跨图跳读”版式检测 (preset_anti_cross_image_read)

检测同一段水平阅读的文字行左右两侧同时被居中插图隔断（导致视线需跨越图片跳读）的版式缺陷，
并将违规图片包围盒坐标回传前端高亮框出。

可覆写 params:
  - min_image_width_ratio: 纳入检测的图片最小相对宽度，默认 0.08
  - max_image_width_ratio: 超过该宽度视为通栏大图不判定跳读，默认 0.78
  - min_side_chars: 左右两侧各至少包含的可见字符数，默认 2
"""


def _vertical_overlap_ratio(a_y0, a_y1, b_y0, b_y1):
    overlap = min(a_y1, b_y1) - max(a_y0, b_y0)
    if overlap <= 0:
        return 0.0
    min_h = min(a_y1 - a_y0, b_y1 - b_y0)
    if min_h <= 1e-6:
        return 0.0
    return overlap / min_h


def validate(target, context):
    findings = []
    if target.get("type") != "pdf":
        return findings

    params = context.get("params") or {}
    min_img_w = float(params.get("min_image_width_ratio", 0.08))
    max_img_w = float(params.get("max_image_width_ratio", 0.78))
    min_side_chars = int(params.get("min_side_chars", 2))
    gap_tol = float(params.get("horizontal_tolerance", 0.05))

    for page in target.get("pages", []):
        page_num = page.get("page", 1)
        images = page.get("images", [])
        lines = page.get("text_lines", [])
        if not images or not lines:
            continue

        # 收集所有可见文本片段（span 或 line）
        segments = []
        for line in lines:
            spans = line.get("spans") or []
            if spans:
                for sp in spans:
                    txt = str(sp.get("text") or "").strip()
                    bbox = sp.get("bbox")
                    if txt and bbox and len(bbox) == 4:
                        segments.append(
                            {
                                "text": txt,
                                "bbox": [float(v) for v in bbox],
                                "size": float(sp.get("size") or line.get("font_size") or 10.0),
                            }
                        )
            else:
                txt = str(line.get("text") or "").strip()
                bbox = line.get("bbox")
                if txt and bbox and len(bbox) == 4:
                    segments.append(
                        {
                            "text": txt,
                            "bbox": [float(v) for v in bbox],
                            "size": float(line.get("font_size") or 10.0),
                        }
                    )

        for idx, img in enumerate(images, start=1):
            ib = img.get("bbox")
            if not ib or len(ib) != 4:
                continue
            ix0, iy0, ix1, iy1 = [float(v) for v in ib]
            img_w = ix1 - ix0
            img_h = iy1 - iy0
            if img_w < min_img_w or img_w > max_img_w or img_h < 0.02:
                continue

            # 找出在垂直方向落在图片高度区间内的所有左侧与右侧文本片段
            left_segs = []
            right_segs = []
            for seg in segments:
                sx0, sy0, sx1, sy1 = seg["bbox"]
                if _vertical_overlap_ratio(sy0, sy1, iy0, iy1) < 0.35:
                    continue
                if sx0 < ix0 and sx1 <= ix0 + gap_tol and len(seg["text"]) >= min_side_chars:
                    left_segs.append(seg)
                elif sx1 > ix1 and sx0 >= ix1 - gap_tol and len(seg["text"]) >= min_side_chars:
                    right_segs.append(seg)

            # 检测是否存在同一水平阅读基线左右夹击图片，且属于连续正文（近乎相同字号与行距）
            crossed_pairs = 0
            sample_left = ""
            sample_right = ""
            for lseg in left_segs:
                _, ly0, _, ly1 = lseg["bbox"]
                for rseg in right_segs:
                    _, ry0, _, ry1 = rseg["bbox"]
                    if _vertical_overlap_ratio(ly0, ly1, ry0, ry1) >= 0.45:
                        if abs(lseg["size"] - rseg["size"]) <= 2.5:
                            crossed_pairs += 1
                            if not sample_left:
                                sample_left = lseg["text"][-8:]
                                sample_right = rseg["text"][:8]
                            break

            if crossed_pairs >= 1:
                findings.append(
                    {
                        "level": "ERROR",
                        "page": page_num,
                        "location": f"第 {page_num} 页 · 图 {idx}",
                        "bbox": [ix0, iy0, ix1, iy1],
                        "message": (
                            f"检测到疑似“跨图跳读”排版：插图左右两侧有 {crossed_pairs} 行同行正文"
                            f"（如「…{sample_left}」↔「{sample_right}…」）视线被图片腰斩"
                        ),
                        "suggestion": "请改为先排完左栏再排右栏的独立分栏结构，或将图片靠左/靠右/通栏放置，开启仅上下绕排。",
                    }
                )

    return findings
