from __future__ import annotations

import json
import logging
import subprocess
import time
import uuid
from dataclasses import dataclass, field
from typing import Any

from app.core.ast_scanner import scan_preflight_script
from app.core.config import get_settings

logger = logging.getLogger(__name__)


@dataclass
class SandboxExecutionResult:
    ok: bool
    findings: list[dict[str, Any]] = field(default_factory=list)
    ast_errors: list[str] = field(default_factory=list)
    runtime_error: str | None = None
    elapsed_ms: int = 0


def execute_rule_in_sandbox(
    script_code: str,
    target: dict[str, Any],
    context: dict[str, Any],
) -> SandboxExecutionResult:
    """Validate script via AST whitelist and execute inside isolated no-network Docker container."""
    ast_result = scan_preflight_script(script_code)
    if not ast_result.valid:
        return SandboxExecutionResult(ok=False, ast_errors=ast_result.errors)

    settings = get_settings()
    container_name = f"sophora-sbx-{uuid.uuid4().hex[:12]}"
    payload = json.dumps(
        {
            "script_code": script_code,
            "target": target,
            "context": context,
        },
        ensure_ascii=False,
    ).encode("utf-8")

    cmd = [
        "docker",
        "run",
        "--rm",
        "-i",
        "--name",
        container_name,
        "--network",
        "none",
        "--read-only",
        "--memory",
        settings.sandbox_memory_limit,
        "--cpus",
        str(settings.sandbox_cpus),
        "--pids-limit",
        "64",
        "--security-opt",
        "no-new-privileges",
        settings.sandbox_image,
    ]

    t0 = time.monotonic()
    try:
        proc = subprocess.run(
            cmd,
            input=payload,
            capture_output=True,
            timeout=float(settings.sandbox_timeout_seconds),
            check=False,
        )
        elapsed_ms = int((time.monotonic() - t0) * 1000)
    except subprocess.TimeoutExpired:
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        # Force-kill timed-out sandbox container
        subprocess.run(["docker", "rm", "-f", container_name], capture_output=True, check=False)
        return SandboxExecutionResult(
            ok=False,
            runtime_error=f"沙箱执行超时（超过 {settings.sandbox_timeout_seconds} 秒已被强制熔断）",
            elapsed_ms=elapsed_ms,
        )
    except Exception as exc:  # noqa: BLE001
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        return SandboxExecutionResult(
            ok=False,
            runtime_error=f"沙箱调度失败：{exc}",
            elapsed_ms=elapsed_ms,
        )

    stdout_text = proc.stdout.decode("utf-8", errors="replace").strip()
    if not stdout_text:
        stderr_text = proc.stderr.decode("utf-8", errors="replace").strip()
        return SandboxExecutionResult(
            ok=False,
            runtime_error=f"沙箱无输出（exit={proc.returncode}）：{stderr_text[:400]}",
            elapsed_ms=elapsed_ms,
        )

    try:
        parsed = json.loads(stdout_text)
    except json.JSONDecodeError:
        return SandboxExecutionResult(
            ok=False,
            runtime_error=f"沙箱返回非 JSON 内容：{stdout_text[:300]}",
            elapsed_ms=elapsed_ms,
        )

    if not parsed.get("ok"):
        return SandboxExecutionResult(
            ok=False,
            runtime_error=parsed.get("error") or "未知沙箱执行错误",
            elapsed_ms=elapsed_ms,
        )

    return SandboxExecutionResult(
        ok=True,
        findings=parsed.get("findings") or [],
        elapsed_ms=elapsed_ms,
    )
