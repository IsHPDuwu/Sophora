"""Isolated preflight rule execution entrypoint inside sophora-sandbox container.

Reads JSON payload from stdin:
    {
        "script_code": "...",
        "target": {...},
        "context": {...}
    }
Writes JSON result to stdout:
    {
        "ok": true,
        "findings": [...]
    }
"""

from __future__ import annotations

import builtins
import json
import sys
import traceback
from typing import Any

ALLOWED_MODULES = frozenset(
    {"re", "math", "datetime", "json", "statistics", "collections", "itertools"}
)

SAFE_BUILTIN_NAMES = (
    "abs",
    "all",
    "any",
    "bool",
    "bytes",
    "callable",
    "chr",
    "dict",
    "divmod",
    "enumerate",
    "filter",
    "float",
    "format",
    "frozenset",
    "getattr",
    "hasattr",
    "hash",
    "hex",
    "int",
    "isinstance",
    "issubclass",
    "iter",
    "len",
    "list",
    "map",
    "max",
    "min",
    "next",
    "oct",
    "ord",
    "pow",
    "range",
    "repr",
    "reversed",
    "round",
    "set",
    "slice",
    "sorted",
    "str",
    "sum",
    "tuple",
    "type",
    "zip",
    "Exception",
    "ValueError",
    "TypeError",
    "KeyError",
    "IndexError",
    "ZeroDivisionError",
    "RuntimeError",
    "StopIteration",
    "True",
    "False",
    "None",
)


def _safe_import(
    name: str,
    globals_: dict[str, Any] | None = None,
    locals_: dict[str, Any] | None = None,
    fromlist: tuple[str, ...] = (),
    level: int = 0,
) -> Any:
    if level != 0:
        raise ImportError("Relative imports are not allowed in sandbox")
    root = name.split(".", 1)[0]
    if root not in ALLOWED_MODULES:
        raise ImportError(f"Module '{name}' is not allowed in sandbox")
    return builtins.__import__(name, globals_, locals_, fromlist, level)


def _build_safe_builtins() -> dict[str, Any]:
    safe: dict[str, Any] = {}
    for attr in SAFE_BUILTIN_NAMES:
        if hasattr(builtins, attr):
            safe[attr] = getattr(builtins, attr)
    safe["__import__"] = _safe_import
    return safe


def _normalize_finding(item: Any) -> dict[str, Any]:
    if not isinstance(item, dict):
        raise ValueError("Each finding returned by validate() must be a dict")
    level = str(item.get("level", "ERROR")).upper()
    if level not in {"ERROR", "WARNING", "INFO"}:
        level = "ERROR"
    page = item.get("page")
    if page is not None:
        try:
            page = int(page)
        except (TypeError, ValueError):
            page = None
    bbox = item.get("bbox")
    if bbox is not None:
        if not isinstance(bbox, (list, tuple)) or len(bbox) != 4:
            bbox = None
        else:
            bbox = [float(v) for v in bbox]
    return {
        "level": level,
        "page": page,
        "location": str(item.get("location", "")) if item.get("location") is not None else "",
        "bbox": bbox,
        "message": str(item.get("message", "")),
        "suggestion": str(item.get("suggestion", "")) if item.get("suggestion") is not None else "",
    }


def main() -> None:
    try:
        raw = sys.stdin.read()
        payload = json.loads(raw)
        script_code = payload["script_code"]
        target = payload.get("target", {})
        context = payload.get("context", {})

        namespace: dict[str, Any] = {
            "__builtins__": _build_safe_builtins(),
            "__name__": "__sandbox_rule__",
        }
        compiled = compile(script_code, "<preflight_rule>", "exec")
        exec(compiled, namespace, namespace)  # noqa: S102

        validate_fn = namespace.get("validate")
        if not callable(validate_fn):
            raise ValueError("Rule script must define a callable 'validate(target, context)'")

        raw_findings = validate_fn(target, context)
        if raw_findings is None:
            raw_findings = []
        if not isinstance(raw_findings, list):
            raise ValueError("validate(target, context) must return a list of dicts")

        findings = [_normalize_finding(item) for item in raw_findings]
        sys.stdout.write(json.dumps({"ok": True, "findings": findings}, ensure_ascii=False))
    except Exception as exc:  # noqa: BLE001
        sys.stdout.write(
            json.dumps(
                {
                    "ok": False,
                    "error": f"{type(exc).__name__}: {exc}",
                    "traceback": traceback.format_exc(limit=4),
                },
                ensure_ascii=False,
            )
        )
        sys.exit(0)


if __name__ == "__main__":
    main()
