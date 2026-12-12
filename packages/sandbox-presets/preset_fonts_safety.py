"""官方预置脚本：字体嵌入与黑名单检查 (preset_fonts_safety)

拦截未嵌入子集的字体及印刷黑名单字体。
可覆写 params:
  - blacklist: 禁用字体关键字列表（不区分大小写）
"""


DEFAULT_BLACKLIST = [
    "comicsans",
    "microsoftyahei",
    "msyh",
    "simhei",
    "calibri",
    "arial",
]


def validate(target, context):
    findings = []
    if target.get("type") != "pdf":
        return findings

    params = context.get("params") or {}
    blacklist = [str(x).lower() for x in params.get("blacklist", DEFAULT_BLACKLIST)]

    for page in target.get("pages", []):
        page_num = page.get("page", 1)
        seen_unembedded = set()
        seen_blacklisted = set()

        for font in page.get("fonts", []):
            name = str(font.get("name") or "")
            base_name = str(font.get("base_name") or name)
            embedded = bool(font.get("embedded", False))

            if not embedded and base_name not in seen_unembedded:
                seen_unembedded.add(base_name)
                findings.append(
                    {
                        "level": "ERROR",
                        "page": page_num,
                        "location": f"第 {page_num} 页",
                        "bbox": None,
                        "message": f"检测到未嵌入字体：{base_name}",
                        "suggestion": "请使用 PDF/X-4 预设导出或勾选“全部嵌入字体子集”，避免印厂 RIP 缺字乱码。",
                    }
                )

            lower_name = base_name.lower().replace(" ", "").replace("-", "")
            for bad in blacklist:
                if bad and bad in lower_name and base_name not in seen_blacklisted:
                    seen_blacklisted.add(base_name)
                    findings.append(
                        {
                            "level": "WARNING",
                            "page": page_num,
                            "location": f"第 {page_num} 页",
                            "bbox": None,
                            "message": f"使用了非规范/黑名单字体：{base_name}",
                            "suggestion": "请从《公共视觉资产库》下载刊物官方授权字体替换后再导出。",
                        }
                    )
                    break

    return findings
