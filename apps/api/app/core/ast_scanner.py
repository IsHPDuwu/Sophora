"""AST static security scanner for Sophora Preflight Python rules."""

from __future__ import annotations

import ast
import string
from dataclasses import dataclass

MAX_SCRIPT_LENGTH = 65_536
_MAX_FORMAT_NESTING_DEPTH = 4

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

FORBIDDEN_NAMES = FORBIDDEN_CALLS | frozenset(
    {
        "__builtins__",
        "__loader__",
        "__spec__",
        "__build_class__",
        "__file__",
        "__package__",
        "__cached__",
        "help",
        "exit",
        "quit",
        "license",
        "credits",
        "copyright",
    }
)

# Frame / generator / coroutine / traceback / code introspection, format_map,
# and transitive stdlib module attributes exposed on ALLOWED_IMPORTS.
# Note: all underscore-prefixed attributes (`attr.startswith("_")`) are also blocked.
FORBIDDEN_ATTRS = frozenset(
    {
        # Frame & traceback & generator/coroutine escapes
        "gi_frame",
        "gi_code",
        "gi_yieldfrom",
        "cr_frame",
        "cr_code",
        "cr_await",
        "ag_frame",
        "ag_code",
        "f_globals",
        "f_locals",
        "f_builtins",
        "f_back",
        "f_code",
        "tb_frame",
        "tb_next",
        "co_consts",
        "co_names",
        "co_code",
        "co_varnames",
        "co_freevars",
        "co_cellvars",
        "cell_contents",
        "func_globals",
        "func_code",
        "func_closure",
        "im_func",
        "im_self",
        "im_class",
        # Format-string reflection helper (blocked even if aliased without calling)
        "format_map",
        # Transitive module attributes exposed on Python 3.12 allowed stdlib modules
        # (e.g. statistics.sys, statistics.random._os, statistics.numbers, collections.abc,
        #  re.enum.sys, re.sre_compile, json.codecs.builtins)
        "sys",
        "os",
        "builtins",
        "codecs",
        "enum",
        "functools",
        "copyreg",
        "importlib",
        "modules",
        "random",
        "numbers",
        "abc",
        "sre_compile",
        "sre_parse",
        "scanner",
        "decoder",
        "encoder",
    }
)

FORBIDDEN_IMPORT_TARGETS = frozenset(
    {
        "sys",
        "os",
        "builtins",
        "codecs",
        "enum",
        "functools",
        "copyreg",
        "importlib",
        "types",
        "inspect",
        "io",
        "subprocess",
        "socket",
        "pathlib",
        "shutil",
        "ctypes",
        "signal",
        "threading",
        "multiprocessing",
        "modules",
        "scanner",
        "decoder",
        "encoder",
        "random",
        "numbers",
        "abc",
        "sre_compile",
        "sre_parse",
    }
)

FORBIDDEN_DUNDER_DEF_NAMES = frozenset(
    {
        "__del__",
        "__getattr__",
        "__getattribute__",
        "__setattr__",
        "__delattr__",
        "__init_subclass__",
        "__subclasses__",
        "__reduce__",
        "__reduce_ex__",
        "__prepare__",
        "__set_name__",
    }
)

_FORMATTER = string.Formatter()


def _is_forbidden_attr(attr: str) -> bool:
    return attr.startswith("_") or attr in FORBIDDEN_ATTRS


def _check_format_literal(fmt_str: str, depth: int = 0) -> str | None:
    """Recursively reject str.format() literals using attribute (.) or subscript ([) traversal."""
    if depth > _MAX_FORMAT_NESTING_DEPTH:
        return "format 模板嵌套层级过深，请改用 f-string"
    try:
        for _literal, field_name, spec, _conv in _FORMATTER.parse(fmt_str):
            if field_name and ("." in field_name or "[" in field_name):
                return f"禁止在 format 模板字段 '{field_name}' 中进行属性或下标反射访问"
            if spec and ("{" in spec or "}" in spec):
                nested_err = _check_format_literal(spec, depth=depth + 1)
                if nested_err:
                    return nested_err
    except ValueError as exc:
        return f"format 模板语法无效：{exc}"
    return None


@dataclass
class ASTScanResult:
    valid: bool
    errors: list[str]


def scan_preflight_script(script_code: str) -> ASTScanResult:
    errors: list[str] = []
    if not script_code or not script_code.strip():
        return ASTScanResult(valid=False, errors=["脚本内容不能为空"])

    if len(script_code) > MAX_SCRIPT_LENGTH:
        return ASTScanResult(
            valid=False,
            errors=[f"脚本长度超过上限（最大允许 {MAX_SCRIPT_LENGTH} 字符）"],
        )

    if "\x00" in script_code:
        return ASTScanResult(valid=False, errors=["脚本包含非法空字节"])

    try:
        tree = ast.parse(script_code, filename="<preflight_rule>")
    except SyntaxError as exc:
        return ASTScanResult(
            valid=False,
            errors=[f"Python 语法错误（第 {exc.lineno} 行）：{exc.msg}"],
        )
    except (ValueError, RecursionError) as exc:
        return ASTScanResult(
            valid=False,
            errors=[f"Python 语法解析失败：{exc}"],
        )

    # Validate top-level entry point: def validate(target, context)
    has_validate_fn = False
    for stmt in tree.body:
        if isinstance(stmt, ast.AsyncFunctionDef) and stmt.name == "validate":
            errors.append(
                "入口函数 validate 不能声明为 async def，请使用普通同步函数 def validate(target, context)"
            )
        elif isinstance(stmt, ast.FunctionDef) and stmt.name == "validate":
            has_validate_fn = True
            pos_args = list(stmt.args.posonlyargs) + list(stmt.args.args)
            total_pos = len(pos_args)
            required_pos = total_pos - len(stmt.args.defaults)
            required_kwonly = sum(1 for d in stmt.args.kw_defaults if d is None)
            if (total_pos < 2 and not stmt.args.vararg) or required_pos > 2 or required_kwonly > 0:
                errors.append("validate 函数必须可接收两个位置参数：def validate(target, context)")

    # First pass: validate direct `"...".format(...)` calls and whitelist only safe `.format` nodes
    # so aliasing `fn = "{0.__class__}".format` or `fn = str.format` is blocked.
    safe_format_attr_nodes: set[int] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            if node.func.attr == "format":
                if (
                    isinstance(node.func.value, ast.Constant)
                    and isinstance(node.func.value.value, str)
                ):
                    fmt_err = _check_format_literal(node.func.value.value)
                    if fmt_err:
                        errors.append(f"第 {node.lineno} 行：{fmt_err}")
                    else:
                        safe_format_attr_nodes.add(id(node.func))
                else:
                    errors.append(
                        f"第 {node.lineno} 行：禁止对非常量字符串调用 '.format()'，请改用 f-string"
                    )

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name not in ALLOWED_IMPORTS:
                    errors.append(
                        f"第 {node.lineno} 行：禁止导入模块 '{alias.name}'（仅允许顶层白名单：{', '.join(sorted(ALLOWED_IMPORTS))}）"
                    )

        elif isinstance(node, ast.ImportFrom):
            if node.level and node.level > 0:
                errors.append(f"第 {node.lineno} 行：禁止使用相对导入")
            elif not node.module:
                errors.append(f"第 {node.lineno} 行：禁止空模块导入")
            elif node.module not in ALLOWED_IMPORTS:
                errors.append(
                    f"第 {node.lineno} 行：禁止从模块 '{node.module}' 导入（仅允许顶层白名单：{', '.join(sorted(ALLOWED_IMPORTS))}）"
                )
            else:
                for alias in node.names:
                    if alias.name == "*":
                        errors.append(
                            f"第 {node.lineno} 行：禁止使用通配符导入 'from {node.module} import *'"
                        )
                    elif alias.name.startswith("_") or alias.name in FORBIDDEN_IMPORT_TARGETS:
                        errors.append(
                            f"第 {node.lineno} 行：禁止从 '{node.module}' 导入受限符号 '{alias.name}'"
                        )

        elif isinstance(node, ast.ClassDef):
            for kw in node.keywords:
                if kw.arg == "metaclass":
                    errors.append(f"第 {node.lineno} 行：禁止自定义 metaclass")

        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name in FORBIDDEN_DUNDER_DEF_NAMES:
                errors.append(f"第 {node.lineno} 行：禁止定义危险魔术方法 '{node.name}'")

        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name):
                if node.func.id in FORBIDDEN_CALLS:
                    errors.append(f"第 {node.lineno} 行：禁止调用危险内置函数 '{node.func.id}()'")
                elif node.func.id == "type" and (len(node.args) != 1 or node.keywords):
                    errors.append(f"第 {node.lineno} 行：禁止使用多参数 type() 动态构造类型")

        elif isinstance(node, ast.Attribute):
            if _is_forbidden_attr(node.attr):
                errors.append(f"第 {node.lineno} 行：禁止访问敏感、私有或反射属性 '{node.attr}'")
            elif node.attr == "format" and id(node) not in safe_format_attr_nodes:
                errors.append(
                    f"第 {node.lineno} 行：禁止引用或非字面量调用 '.format'，请改用 f-string"
                )

        elif isinstance(node, ast.MatchClass):
            for attr in node.kwd_attrs:
                if _is_forbidden_attr(attr):
                    errors.append(
                        f"第 {node.lineno} 行：禁止在 match/case 模式匹配中访问敏感或私有属性 '{attr}'"
                    )

        elif isinstance(node, (ast.Global, ast.Nonlocal)):
            for ident in node.names:
                if ident in FORBIDDEN_NAMES:
                    errors.append(f"第 {node.lineno} 行：禁止声明受限标识符 '{ident}'")

        elif isinstance(node, ast.Name):
            if node.id in FORBIDDEN_NAMES:
                errors.append(f"第 {node.lineno} 行：禁止引用受限标识符 '{node.id}'")

    if not has_validate_fn:
        errors.append("脚本必须在顶层定义入口函数：def validate(target, context) -> list[dict]")

    # Deduplicate error lines while preserving order
    dedup_errors = list(dict.fromkeys(errors))
    return ASTScanResult(valid=len(dedup_errors) == 0, errors=dedup_errors)
