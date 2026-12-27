from __future__ import annotations

import logging
import re
from uuid import UUID

from celery.result import AsyncResult
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import PublicationContext, get_publication_context, require_pub_roles
from app.core.security import get_redis_client
from app.core.storage import get_storage
from app.models.exports import IssueExport
from app.models.issues import Issue, IssueSlot
from app.models.users import User
from app.schemas.exports import (
    ExportTaskStatusResponse,
    ExportTaskTriggerResponse,
    ExportTriggerRequest,
    IssueExportResponse,
)
from app.workers.celery_app import celery_app
from app.workers.tasks_assembly import run_issue_assembly

logger = logging.getLogger(__name__)
router = APIRouter(tags=["exports"])

_EXPORT_TASK_OWNER_PREFIX = "sophora:export_task_pub:"
_EXPORT_TASK_OWNER_TTL = 86400
_CREDENTIAL_URL_RE = re.compile(r"://[^/\s@]+@")


def _sanitize_task_error(raw_error: str) -> str:
    redacted = _CREDENTIAL_URL_RE.sub("://***@", raw_error)
    return redacted[:500]


async def _serialize_exports(
    db: AsyncSession, exports: list[IssueExport]
) -> list[IssueExportResponse]:
    if not exports:
        return []
    storage = get_storage()
    uids = {e.created_by for e in exports}
    names = {
        u.id: u.display_name
        for u in (await db.execute(select(User).where(User.id.in_(uids)))).scalars().all()
    }
    out: list[IssueExportResponse] = []
    for e in exports:
        cover_url = (
            storage.presign_get(
                storage.bucket_archive,
                e.cover_print_pdf_key,
                download_filename=e.cover_print_pdf_key.rsplit("/", 1)[-1],
            )
            if e.cover_print_pdf_key
            else None
        )
        inner_url = storage.presign_get(
            storage.bucket_archive,
            e.inner_print_pdf_key,
            download_filename=e.inner_print_pdf_key.rsplit("/", 1)[-1],
        )
        digital_url = storage.presign_get(
            storage.bucket_archive,
            e.digital_reader_pdf_key,
            download_filename=e.digital_reader_pdf_key.rsplit("/", 1)[-1],
        )
        out.append(
            IssueExportResponse(
                id=e.id,
                issue_id=e.issue_id,
                version_label=e.version_label,
                cover_print_pdf_key=e.cover_print_pdf_key,
                inner_print_pdf_key=e.inner_print_pdf_key,
                digital_reader_pdf_key=e.digital_reader_pdf_key,
                cover_print_url=cover_url,
                inner_print_url=inner_url,
                digital_reader_url=digital_url,
                toc_snapshot=list(e.toc_snapshot or []),
                created_by=e.created_by,
                creator_name=names.get(e.created_by),
                created_at=e.created_at,
            )
        )
    return out


@router.get("/issues/{issue_id}/exports", response_model=list[IssueExportResponse])
async def list_issue_exports(
    issue_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> list[IssueExportResponse]:
    issue = await db.get(Issue, issue_id)
    if not issue or issue.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊期不存在")
    rows = (
        await db.execute(
            select(IssueExport)
            .where(IssueExport.issue_id == issue.id)
            .order_by(IssueExport.created_at.desc())
        )
    ).scalars().all()
    return await _serialize_exports(db, list(rows))


@router.post("/issues/{issue_id}/exports", response_model=ExportTaskTriggerResponse)
async def trigger_issue_export(
    issue_id: UUID,
    body: ExportTriggerRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> ExportTaskTriggerResponse:
    issue = await db.get(Issue, issue_id)
    if not issue or issue.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊期不存在")

    slots = (
        await db.execute(select(IssueSlot).where(IssueSlot.issue_id == issue.id))
    ).scalars().all()
    if not slots:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="当前刊期还没有任何版面坑位")

    if not body.force_include_unapproved:
        unapproved = [
            s.section_name
            for s in slots
            if s.status != "approved"
            and not (s.slot_type == "toc" and issue.toc_mode == "auto_render")
        ]
        if unapproved:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"尚有 {len(unapproved)} 个坑位未签发可合刊（{'、'.join(unapproved[:5])}），请全部签发或勾选“含未过审清样试拼”",
            )

    task = run_issue_assembly.delay(
        str(issue.id),
        body.version_label,
        str(ctx.user.id),
        body.force_include_unapproved,
        body.inject_running_headers,
    )
    try:
        redis_client = await get_redis_client()
        await redis_client.set(
            f"{_EXPORT_TASK_OWNER_PREFIX}{task.id}",
            str(ctx.publication.id),
            ex=_EXPORT_TASK_OWNER_TTL,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("Failed to record export task owner for %s: %s", task.id, exc)

    return ExportTaskTriggerResponse(
        task_id=task.id,
        status="queued",
        message="全刊双轨拼版导出任务已进入合成队列",
    )


@router.get("/exports/tasks/{task_id}", response_model=ExportTaskStatusResponse)
async def get_export_task_status(
    task_id: str,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> ExportTaskStatusResponse:
    try:
        normalized_task_id = str(UUID(task_id))
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="任务 ID 格式无效"
        ) from exc

    owner_pub_id: str | None = None
    try:
        redis_client = await get_redis_client()
        owner_pub_id = await redis_client.get(f"{_EXPORT_TASK_OWNER_PREFIX}{normalized_task_id}")
    except Exception as exc:  # noqa: BLE001
        logger.warning("Failed to lookup export task owner for %s: %s", normalized_task_id, exc)

    if owner_pub_id is not None and owner_pub_id != str(ctx.publication.id):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="无权查看其他刊物的导出任务"
        )

    res = AsyncResult(normalized_task_id, app=celery_app)
    state = res.state
    progress_msg: str | None = None
    export_id: UUID | None = None
    error: str | None = None

    if state == "PROGRESS" and isinstance(res.info, dict):
        progress_msg = res.info.get("progress_message")
    elif state == "SUCCESS" and isinstance(res.result, dict):
        progress_msg = res.result.get("progress_message")
        eid = res.result.get("export_id")
        if eid:
            try:
                export_id = UUID(str(eid))
            except ValueError:
                export_id = None
    elif state == "FAILURE":
        error = _sanitize_task_error(str(res.info))

    if export_id is not None:
        exp_rec = await db.get(IssueExport, export_id)
        issue = await db.get(Issue, exp_rec.issue_id) if exp_rec else None
        if not issue or issue.publication_id != ctx.publication.id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, detail="无权查看其他刊物的导出结果"
            )
    elif owner_pub_id is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="导出任务不存在或已过期"
        )

    return ExportTaskStatusResponse(
        task_id=normalized_task_id,
        state=state,
        progress_message=progress_msg,
        export_id=export_id,
        error=error,
    )
