from __future__ import annotations

from typing import Any
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.preflight import PreflightProfile, PreflightRule
from app.services.sandbox_runner import execute_rule_in_sandbox


async def run_profile_on_target(
    db: AsyncSession,
    target_type: str,
    target: dict[str, Any],
    base_context: dict[str, Any],
    profile_id: UUID | None = None,
    slot_type: str | None = None,
) -> tuple[list[dict[str, Any]], bool]:
    """Execute all bound rules in a PreflightProfile (or sensible builtin defaults) via Docker sandbox."""
    rules_to_run: list[tuple[PreflightRule, str | None, dict[str, Any]]] = []

    if profile_id is not None:
        profile = await db.get(PreflightProfile, profile_id)
        if profile and profile.rules_binding:
            rule_ids = [UUID(str(item["rule_id"])) for item in profile.rules_binding if item.get("rule_id")]
            if rule_ids:
                db_rules = (
                    await db.execute(select(PreflightRule).where(PreflightRule.id.in_(rule_ids)))
                ).scalars().all()
                rule_map = {r.id: r for r in db_rules}
                for binding in profile.rules_binding:
                    rid = UUID(str(binding["rule_id"]))
                    rule = rule_map.get(rid)
                    if rule:
                        rules_to_run.append(
                            (rule, binding.get("severity"), binding.get("params") or {})
                        )

    if not rules_to_run:
        # Fallback to official builtin presets matching target_type & slot_type
        builtin_rules = (
            await db.execute(
                select(PreflightRule)
                .where(
                    PreflightRule.is_builtin.is_(True),
                    PreflightRule.target_type == target_type,
                )
                .order_by(PreflightRule.code.asc())
            )
        ).scalars().all()
        for rule in builtin_rules:
            if target_type == "pdf":
                if slot_type == "cover" and rule.code == "preset_geometry_bleed":
                    continue
                if slot_type != "cover" and rule.code == "preset_cover_spread_check":
                    continue
            rules_to_run.append((rule, None, {}))

    all_findings: list[dict[str, Any]] = []
    has_error = False

    for rule, severity_override, params in rules_to_run:
        ctx = dict(base_context)
        ctx["params"] = params
        res = execute_rule_in_sandbox(rule.script_code, target, ctx)

        if not res.ok:
            has_error = True
            err_msg = "; ".join(res.ast_errors) if res.ast_errors else (res.runtime_error or "规则执行失败")
            all_findings.append(
                {
                    "rule_code": rule.code,
                    "rule_name": rule.name,
                    "level": "ERROR",
                    "page": None,
                    "location": "沙箱引擎",
                    "bbox": None,
                    "message": f"规则 [{rule.name}] 执行异常：{err_msg}",
                    "suggestion": "请检查该预检脚本代码或联系主编修复规则。",
                }
            )
            continue

        for f in res.findings:
            level = f.get("level") or severity_override or rule.default_severity
            # If profile explicitly downgraded severity to WARNING, respect downgrade
            if severity_override == "WARNING" and level == "ERROR":
                level = "WARNING"
            item = {
                "rule_code": rule.code,
                "rule_name": rule.name,
                "level": level,
                "page": f.get("page"),
                "location": f.get("location") or "",
                "bbox": f.get("bbox"),
                "message": f.get("message") or "",
                "suggestion": f.get("suggestion") or "",
            }
            if level == "ERROR":
                has_error = True
            all_findings.append(item)

    return all_findings, (not has_error)


def build_llm_prompt(target_type: str) -> str:
    if target_type == "doc":
        return """# 槐序（Sophora Press）上游文稿预检脚本编写规范（LLM 协作提示词）

你正在为刊物编辑部平台「槐序（Sophora Press）」编写一段运行在**无网隔离 Python 3.12 沙箱**中的文稿预检脚本。

## 1. 沙箱安全红线（AST 白名单）
- 仅允许导入标准纯计算库：`re`、`math`、`datetime`、`json`、`statistics`、`collections`、`itertools`。
- 严禁导入 `os`、`sys`、`subprocess`、`socket`、`pathlib` 等 IO/网络库，严禁调用 `open()`、`eval()`、`exec()`、`__import__()`。
- 单次执行限制内存 256MB、超时 5 秒。

## 2. 必须实现的入口函数签名
```python
def validate(target, context) -> list[dict]:
    ...
```

## 3. `target` 数据结构（`target_type == "doc"`）
```json
{
  "type": "doc",
  "filename": "article.docx",
  "word_count": 2450,
  "char_count_no_spaces": 2450,
  "paragraph_count": 18,
  "paragraphs": [
    {"index": 1, "text": "第一段正文...", "word_count": 132}
  ],
  "full_text": "全文纯净 Markdown...",
  "images": [
    {"filename": "fig1.jpg", "width": 3200, "height": 2133, "long_edge": 3200, "short_edge": 2133, "mode": "RGB", "file_size": 1842310, "caption": "图注"}
  ]
}
```

## 4. `context` 业务上下文
```json
{
  "publication_name": "刊物名",
  "submission_title": "稿件标题",
  "params": {}
}
```

## 5. 返回值契约（每条告警为 dict）
```python
{
    "level": "ERROR" | "WARNING",
    "page": None,
    "location": "第 3 段 / 配图 fig1.jpg",
    "bbox": None,
    "message": "具体问题描述",
    "suggestion": "给作者或责编的明确修改建议"
}
```

请严格按照上述接口契约，为我编写以下需求的校验脚本（仅输出纯 Python 代码）：
【在此填写你的校验需求，例如：检查稿件中是否存在连续两个半角感叹号，以及中文引号是否配对】
"""

    return """# 槐序（Sophora Press）PDF 版面印前体检脚本编写规范（LLM 协作提示词）

你正在为刊物编辑部平台「槐序（Sophora Press）」编写一段运行在**无网隔离 Python 3.12 沙箱**中的 PDF 印前体检脚本。

## 1. 沙箱安全红线（AST 白名单）
- 仅允许导入标准纯计算库：`re`、`math`、`datetime`、`json`、`statistics`、`collections`、`itertools`。
- 严禁导入 `os`、`sys`、`subprocess`、`socket`、`pathlib` 等 IO/网络库，严禁调用 `open()`、`eval()`、`exec()`、`__import__()`。
- 单次执行限制内存 256MB、超时 5 秒。

## 2. 必须实现的入口函数签名
```python
def validate(target, context) -> list[dict]:
    ...
```

## 3. `target` 数据结构（`target_type == "pdf"`，已由后端 PyMuPDF + pikepdf 预先解析）
```json
{
  "type": "pdf",
  "page_count": 4,
  "pages": [
    {
      "page": 1,
      "width_mm": 216.0,
      "height_mm": 303.0,
      "trim_width_mm": 210.0,
      "trim_height_mm": 297.0,
      "bleed_margins_mm": {"left": 3.0, "right": 3.0, "top": 3.0, "bottom": 3.0},
      "pixel_variance": 1245.6,
      "text_char_count": 820,
      "text_lines": [
        {
          "block_id": 0,
          "text": "整行文本",
          "bbox": [0.12, 0.25, 0.88, 0.27],
          "font_size": 10.5,
          "spans": [
            {"text": "片段", "bbox": [0.12, 0.25, 0.40, 0.27], "font": "NotoSerifCJKsc", "size": 10.5, "color_rgb": [0, 0, 0]}
          ]
        }
      ],
      "placeholders": [
        {
          "token": "{{PAGE}}",
          "bbox": [0.85, 0.94, 0.92, 0.96],
          "origin_pt": [512.0, 795.4],
          "font": "NotoSerifCJKsc",
          "font_size": 9.0,
          "color_rgb": [255, 255, 255],
          "color_cmyk": [0.0, 0.0, 0.0, 0.0],
          "is_white": true
        }
      ],
      "images": [
        {
          "bbox": [0.35, 0.22, 0.65, 0.45],
          "pixel_width": 1200,
          "pixel_height": 900,
          "effective_dpi": 310.2,
          "colorspace": "DeviceCMYK",
          "is_cmyk": true,
          "is_rgb": false
        }
      ],
      "fonts": [
        {"name": "ABCDEF+NotoSerif", "base_name": "NotoSerif", "embedded": true, "subset": true, "type": "Type0"}
      ],
      "rich_black_texts": [
        {"text": "...", "cmyk": [0.75, 0.68, 0.67, 0.90], "tac_percent": 300.0, "bbox": null}
      ]
    }
  ]
}
```
> 注：所有 `bbox` 均为 `[x0, y0, x1, y1]` 归一化坐标（范围 `0.0 ~ 1.0`），前端看样器会据此在 PDF 上自动画红框高亮定位。

## 4. `context` 业务上下文
```json
{
  "publication_name": "刊物名",
  "issue_name": "2026 冬季刊",
  "issue_code": "VOL.12",
  "section_name": "风物志",
  "slot_type": "article",
  "cover_position": null,
  "delivery_structure_mode": "standard",
  "expected_pages": 4,
  "page_width_mm": 210.0,
  "page_height_mm": 297.0,
  "bleed_mm": 3.0,
  "spine_width_mm": 6.0,
  "params": {}
}
```

## 5. 返回值契约（每条告警为 dict）
```python
{
    "level": "ERROR" | "WARNING",
    "page": 1,
    "location": "第 1 页 · 图片 2",
    "bbox": [0.12, 0.20, 0.48, 0.55],  # 可为 None
    "message": "具体问题描述",
    "suggestion": "给美编的明确修改建议"
}
```

请严格按照上述接口契约，为我编写以下需求的校验脚本（仅输出纯 Python 代码）：
【在此填写你的校验需求，例如：检查页边距 12mm 内是否误入了正文文字，并在看样器中红框标出】
"""


SAMPLE_PDF_TARGET: dict[str, Any] = {
    "type": "pdf",
    "page_count": 2,
    "pages": [
        {
            "page": 1,
            "width_mm": 216.0,
            "height_mm": 303.0,
            "trim_width_mm": 210.0,
            "trim_height_mm": 297.0,
            "bleed_margins_mm": {"left": 3.0, "right": 3.0, "top": 3.0, "bottom": 3.0},
            "pixel_variance": 980.4,
            "text_char_count": 640,
            "text_lines": [
                {
                    "block_id": 0,
                    "text": "槐花初开四时有序左栏正文示例文字，继续向右延伸测试",
                    "bbox": [0.08, 0.30, 0.92, 0.32],
                    "font_size": 10.5,
                    "spans": [
                        {
                            "text": "槐花初开四时有序左栏正文示例",
                            "bbox": [0.08, 0.30, 0.32, 0.32],
                            "font": "NotoSerifCJKsc-Regular",
                            "size": 10.5,
                            "color_rgb": [0, 0, 0],
                        },
                        {
                            "text": "跨越居中图片后继续阅读的右栏文字",
                            "bbox": [0.68, 0.30, 0.92, 0.32],
                            "font": "NotoSerifCJKsc-Regular",
                            "size": 10.5,
                            "color_rgb": [0, 0, 0],
                        },
                    ],
                }
            ],
            "images": [
                {
                    "xref": 1,
                    "bbox": [0.35, 0.25, 0.65, 0.45],
                    "pixel_width": 600,
                    "pixel_height": 500,
                    "effective_dpi": 180.0,
                    "colorspace": "DeviceRGB",
                    "is_cmyk": False,
                    "is_rgb": True,
                }
            ],
            "fonts": [
                {
                    "name": "ABCDEF+NotoSerifCJKsc-Regular",
                    "base_name": "NotoSerifCJKsc-Regular",
                    "embedded": True,
                    "subset": True,
                    "type": "Type0",
                }
            ],
            "rich_black_texts": [],
        },
        {
            "page": 2,
            "width_mm": 210.0,
            "height_mm": 297.0,
            "trim_width_mm": 210.0,
            "trim_height_mm": 297.0,
            "bleed_margins_mm": {"left": 0.0, "right": 0.0, "top": 0.0, "bottom": 0.0},
            "pixel_variance": 0.0,
            "text_char_count": 0,
            "text_lines": [],
            "images": [],
            "fonts": [],
            "rich_black_texts": [],
        },
    ],
}

SAMPLE_DOC_TARGET: dict[str, Any] = {
    "type": "doc",
    "filename": "sample_article.docx",
    "word_count": 185,
    "char_count_no_spaces": 185,
    "paragraph_count": 2,
    "paragraphs": [
        {"index": 1, "text": "槐花初开，四时有序。这是一篇用于试跑规则的示例文稿。", "word_count": 25},
        {"index": 2, "text": "本段包含尚未补齐的数据 TODO 和 【待补充】 注释。", "word_count": 24},
    ],
    "full_text": "槐花初开，四时有序。\n\n本段包含尚未补齐的数据 TODO 和 【待补充】 注释。",
    "images": [
        {
            "filename": "wechat_compressed.jpg",
            "width": 800,
            "height": 600,
            "long_edge": 800,
            "short_edge": 600,
            "mode": "RGB",
            "file_size": 94210,
            "caption": "微信转发压缩图示例",
        }
    ],
}
