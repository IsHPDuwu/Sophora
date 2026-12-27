from __future__ import annotations

import json
import logging
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import IO, Any

from app.core.ast_scanner import scan_preflight_script
from app.core.config import get_settings

logger = logging.getLogger(__name__)

MAX_SCRIPT_BYTES = 200 * 1024
MAX_PAYLOAD_BYTES = 50 * 1024 * 1024
MAX_SANDBOX_STDOUT_BYTES = 4 * 1024 * 1024
MAX_SANDBOX_STDERR_BYTES = 64 * 1024
MAX_SANDBOX_FINDINGS = 500
_PIPE_READ_CHUNK = 64 * 1024


@dataclass
class SandboxExecutionResult:
    ok: bool
    findings: list[dict[str, Any]] = field(default_factory=list)
    ast_errors: list[str] = field(default_factory=list)
    runtime_error: str | None = None
    elapsed_ms: int = 0


def _force_remove_container(container_name: str) -> None:
    try:
        subprocess.run(
            ["docker", "rm", "-f", container_name],
            capture_output=True,
            timeout=10.0,
            check=False,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("Failed removing sandbox container %s: %s", container_name, exc)


def execute_rule_in_sandbox(
    script_code: str,
    target: dict[str, Any],
    context: dict[str, Any],
) -> SandboxExecutionResult:
    """Validate script via AST whitelist and execute inside isolated no-network Docker container."""
    if len((script_code or "").encode("utf-8")) > MAX_SCRIPT_BYTES:
        return SandboxExecutionResult(
            ok=False,
            ast_errors=["规则脚本体积超过 200KB 安全上限"],
        )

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

    if len(payload) > MAX_PAYLOAD_BYTES:
        return SandboxExecutionResult(
            ok=False,
            runtime_error="沙箱输入数据体积超过 50MB 安全上限",
        )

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
        "--cap-drop",
        "ALL",
        "--user",
        "65534:65534",
        "--ipc",
        "none",
        "--memory",
        settings.sandbox_memory_limit,
        "--memory-swap",
        settings.sandbox_memory_limit,
        "--cpus",
        str(settings.sandbox_cpus),
        "--pids-limit",
        "64",
        "--ulimit",
        "nofile=64:64",
        "--security-opt",
        "no-new-privileges",
        settings.sandbox_image,
    ]

    t0 = time.monotonic()
    timeout_sec = max(1.0, float(settings.sandbox_timeout_seconds))
    proc: subprocess.Popen[bytes] | None = None
    stdout_chunks: list[bytes] = []
    stderr_chunks: list[bytes] = []
    stdout_overflow = threading.Event()

    def _feed_stdin(stream: IO[bytes] | None) -> None:
        if stream is None:
            return
        try:
            view = memoryview(payload)
            offset = 0
            total = len(view)
            while offset < total:
                stream.write(view[offset : offset + _PIPE_READ_CHUNK])
                offset += _PIPE_READ_CHUNK
            stream.flush()
        except OSError:
            pass
        finally:
            try:
                stream.close()
            except OSError:
                pass

    def _drain_stream(
        stream: IO[bytes] | None,
        sink: list[bytes],
        max_bytes: int,
        kill_on_overflow: bool,
    ) -> None:
        if stream is None:
            return
        total = 0
        try:
            while True:
                chunk = stream.read(_PIPE_READ_CHUNK)
                if not chunk:
                    break
                if total < max_bytes:
                    keep = chunk[: max_bytes - total]
                    sink.append(keep)
                total += len(chunk)
                if total > max_bytes and kill_on_overflow:
                    stdout_overflow.set()
                    if proc is not None:
                        try:
                            proc.kill()
                        except OSError:
                            pass
                    break
        except OSError:
            pass
        finally:
            try:
                stream.close()
            except OSError:
                pass

    try:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        t_in = threading.Thread(target=_feed_stdin, args=(proc.stdin,), daemon=True)
        t_out = threading.Thread(
            target=_drain_stream,
            args=(proc.stdout, stdout_chunks, MAX_SANDBOX_STDOUT_BYTES, True),
            daemon=True,
        )
        t_err = threading.Thread(
            target=_drain_stream,
            args=(proc.stderr, stderr_chunks, MAX_SANDBOX_STDERR_BYTES, False),
            daemon=True,
        )
        t_in.start()
        t_out.start()
        t_err.start()

        try:
            proc.wait(timeout=timeout_sec)
        except subprocess.TimeoutExpired:
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            try:
                proc.kill()
            except OSError:
                pass
            _force_remove_container(container_name)
            t_out.join(timeout=2.0)
            t_err.join(timeout=2.0)
            return SandboxExecutionResult(
                ok=False,
                runtime_error=f"沙箱执行超时（超过 {settings.sandbox_timeout_seconds} 秒已被强制熔断）",
                elapsed_ms=elapsed_ms,
            )

        t_out.join(timeout=2.0)
        t_err.join(timeout=2.0)
        t_in.join(timeout=1.0)
        elapsed_ms = int((time.monotonic() - t0) * 1000)

        if stdout_overflow.is_set():
            _force_remove_container(container_name)
            return SandboxExecutionResult(
                ok=False,
                runtime_error="沙箱输出体积超过安全上限（4MB），已被强制熔断",
                elapsed_ms=elapsed_ms,
            )
    except Exception as exc:  # noqa: BLE001
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        if proc is not None and proc.poll() is None:
            try:
                proc.kill()
            except OSError:
                pass
            _force_remove_container(container_name)
        return SandboxExecutionResult(
            ok=False,
            runtime_error=f"沙箱调度失败：{exc}",
            elapsed_ms=elapsed_ms,
        )

    stdout_text = b"".join(stdout_chunks).decode("utf-8", errors="replace").strip()
    if not stdout_text:
        stderr_text = b"".join(stderr_chunks).decode("utf-8", errors="replace").strip()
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

    if not isinstance(parsed, dict) or not parsed.get("ok"):
        err_detail = parsed.get("error") if isinstance(parsed, dict) else None
        return SandboxExecutionResult(
            ok=False,
            runtime_error=str(err_detail or "未知沙箱执行错误")[:500],
            elapsed_ms=elapsed_ms,
        )

    raw_findings = parsed.get("findings")
    if not isinstance(raw_findings, list):
        return SandboxExecutionResult(
            ok=False,
            runtime_error="沙箱返回的 findings 格式无效",
            elapsed_ms=elapsed_ms,
        )

    findings = [item for item in raw_findings if isinstance(item, dict)]
    if len(findings) > MAX_SANDBOX_FINDINGS:
        findings = findings[:MAX_SANDBOX_FINDINGS]
        findings.append(
            {
                "level": "WARNING",
                "page": None,
                "location": "沙箱引擎",
                "bbox": None,
                "message": f"单条规则命中告警超过 {MAX_SANDBOX_FINDINGS} 条上限，后续条目已截断",
                "suggestion": "请优化规则逻辑或聚合同类告警。",
            }
        )

    return SandboxExecutionResult(
        ok=True,
        findings=findings,
        elapsed_ms=elapsed_ms,
    )
