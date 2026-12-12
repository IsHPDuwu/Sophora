"""Optional Windows 11 / WinServer helper node listening exclusively to `queue_indesign`.

Downloads an uploaded .indd archive from MinIO `sophora-drafts`, invokes local Adobe InDesign
with `export_pdf.jsx`, uploads `normalized.pdf` back to MinIO, and dispatches
`app.workers.tasks_preflight.run_delivery_preflight` onto Linux `queue_preflight`.
"""

from __future__ import annotations

import os
from pathlib import Path
import subprocess
import tempfile
import zipfile

import boto3
from botocore.client import Config
from celery import Celery

BROKER_URL = os.environ["CELERY_BROKER_URL"]
RESULT_BACKEND = os.environ.get("CELERY_RESULT_BACKEND", BROKER_URL)
S3_ENDPOINT = os.environ["S3_PUBLIC_ENDPOINT"]
S3_ACCESS_KEY = os.environ["S3_ACCESS_KEY"]
S3_SECRET_KEY = os.environ["S3_SECRET_KEY"]
S3_BUCKET_DRAFTS = os.environ.get("S3_BUCKET_DRAFTS", "sophora-drafts")
INDESIGN_CMD = os.environ.get(
    "INDESIGN_SCRIPT_RUNNER",
    r"C:\Program Files\Adobe\Adobe InDesign 2025\InDesign.exe",
)

app = Celery("sophora-indesign-worker", broker=BROKER_URL, backend=RESULT_BACKEND)
app.conf.task_default_queue = "queue_indesign"


def _s3():
    return boto3.client(
        "s3",
        endpoint_url=S3_ENDPOINT,
        aws_access_key_id=S3_ACCESS_KEY,
        aws_secret_access_key=S3_SECRET_KEY,
        config=Config(signature_version="s3v4", s3={"addressing_style": "path"}),
    )


@app.task(name="sophora.indesign.convert", queue="queue_indesign")
def convert_indd_archive(delivery_id: str, source_file_key: str, normalized_pdf_key: str) -> dict:
    s3 = _s3()
    jsx_path = Path(__file__).resolve().parent / "export_pdf.jsx"

    with tempfile.TemporaryDirectory(prefix="sophora-indd-") as tmpdir:
        tmp = Path(tmpdir)
        local_src = tmp / Path(source_file_key).name
        s3.download_file(S3_BUCKET_DRAFTS, source_file_key, str(local_src))

        indd_file = local_src
        if local_src.suffix.lower() == ".zip":
            extract_dir = tmp / "extracted"
            with zipfile.ZipFile(local_src, "r") as zf:
                zf.extractall(extract_dir)
            found = list(extract_dir.rglob("*.indd"))
            if not found:
                raise FileNotFoundError("压缩包中未找到 .indd 源文件")
            indd_file = found[0]

        out_pdf = tmp / "normalized.pdf"
        env = os.environ.copy()
        env["SOPHORA_INDD_INPUT"] = str(indd_file)
        env["SOPHORA_PDF_OUTPUT"] = str(out_pdf)

        # Invoke via Windows cscript / COM or InDesign CLI wrapper
        subprocess.run([INDESIGN_CMD, str(jsx_path)], env=env, check=True, timeout=300)
        if not out_pdf.exists():
            raise RuntimeError("InDesign 未产出目标 PDF 文件")

        s3.upload_file(
            str(out_pdf),
            S3_BUCKET_DRAFTS,
            normalized_pdf_key,
            ExtraArgs={"ContentType": "application/pdf"},
        )

    # Trigger Linux preflight worker
    app.send_task(
        "app.workers.tasks_preflight.run_delivery_preflight",
        args=[delivery_id],
        queue="queue_preflight",
    )
    return {"ok": True, "delivery_id": delivery_id, "normalized_pdf_key": normalized_pdf_key}
