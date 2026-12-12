"""AST static security scanner for Sophora Preflight Python rules."""

from __future__ import annotations

import ast
from dataclasses import dataclass

ALLOWED_IMPORTS = frozenset(
    {"re", "math", "datetime", "json", "statistics", "collections", "itertools"}
)

FORBIDDEN_CALLS = frozenset(
    {
        "eval",
        "exec",
        "compile",
        "open",
        "__import__",
        "input",
        "breakpoint",
        "globals",
        "locals",
        "vars",
        "dir",
        "getattr",
        "setattr",
        "delattr",
        "memoryview",
    }
)

FORBIDDEN_DUNDER_ATTRS = frozenset(
    {
        "__class__",
        "__bases__",
        "__subclasses__",
        "__mro__",
        "__globals__",
        "__builtins__",
        "__code__",
        "__closure__",
        "__import__",
        "__loader__",
        "__spec__",
        "__dict__",
    }
)


@dataclass
class ASTScanResult:
    valid: bool
    errors: list[str]


def scan_preflight_script(script_code: str) -> ASTScanResult:
    errors: list[str] = []
    if not script_code or not script_code.strip():
        return ASTScanResult(valid=False, errors=["脚本内容不能为空"])

    try:
        tree = ast.parse(script_code, filename="<preflight_rule>")
    except SyntaxError as exc:
        return ASTScanResult(
            valid=False,
            errors=[f"Python 语法错误（第 {exc.lineno} 行）：{exc.msg}"],
        )

    has_validate_fn = False

    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef) and node.name == "validate":
            has_validate_fn = True
            arg_count = len(node.args.args)
            if arg_count < 2 and not node.args.vararg:
                errors.append("validate 函数必须接收两个参数：def validate(target, context)")

        elif isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".", 1)[0]
                if root not in ALLOWED_IMPORTS:
                    errors.append(
                        f"第 {node.lineno} 行：禁止导入模块 '{alias.name}'（仅允许白名单：{', '.join(sorted(ALLOWED_IMPORTS))}）"
                    )

        elif isinstance(node, ast.ImportFrom):
            if node.level and node.level > 0:
                errors.append(f"第 {node.lineno} 行：禁止使用相对导入")
            elif not node.module:
                errors.append(f"第 {node.lineno} 行：禁止空模块导入")
            else:
                root = node.module.split(".", 1)[0]
                if root not in ALLOWED_IMPORTS:
                    errors.append(
                        f"第 {node.lineno} 行：禁止从模块 '{node.module}' 导入（仅允许白名单：{', '.join(sorted(ALLOWED_IMPORTS))}）"
                    )

        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and node.func.id in FORBIDDEN_CALLS:
                errors.append(f"第 {node.lineno} 行：禁止调用危险内置函数 '{node.func.id}()'")
            elif isinstance(node.func, ast.Attribute) and node.func.attr in FORBIDDEN_DUNDER_ATTRS:
                errors.append(f"第 {node.lineno} 行：禁止访问敏感属性 '{node.func.attr}'")

        elif isinstance(node, ast.Attribute):
            if node.attr in FORBIDDEN_DUNDER_ATTRS:
                errors.append(f"第 {node.lineno} 行：禁止访问双下划线反射属性 '{node.attr}'")

        elif isinstance(node, ast.Name):
            if node.id in {"__builtins__", "__import__", "__loader__", "__spec__"}:
                errors.append(f"第 {node.lineno} 行：禁止引用受限标识符 '{node.id}'")

    if not has_validate_fn:
        errors.append("脚本必须定义入口函数：def validate(target, context) -> list[dict]")

    return ASTScanResult(valid=len(errors) == 0, errors=errors)
