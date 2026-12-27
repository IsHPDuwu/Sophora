from __future__ import annotations

import asyncio
import re
from uuid import UUID

from botocore.exceptions import ClientError
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.database import get_db
from app.core.deps import PublicationContext, get_publication_context, require_pub_roles
from app.core.storage import get_storage
from app.models.issues import Issue, IssueSlot, ProofreadAnnotation, SlotDelivery
from app.models.preflight import PreflightProfile
from app.models.submissions import Submission
from app.models.users import PublicationMember, User
from app.schemas.common import MessageResponse
from app.schemas.issues import (
    AnnotationCreateRequest,
    AnnotationResponse,
    AnnotationStatusUpdateRequest,
    DeliveryCompleteRequest,
    DeliveryUploadInitRequest,
    DeliveryUploadInitResponse,
    SlotDeliveryResponse,
    SlotResponse,
    SlotUpdateRequest,
)
from app.services.issue_service import (
    recompute_issue_page_numbers,
    serialize_delivery,
    serialize_slots,
)
from app.workers.celery_app import celery_app
from app.workers.tasks_preflight import run_delivery_preflight

router = APIRouter(tags=["slots"])
_UPLOAD_CHUNK_SIZE = 1024 * 1024


def _safe_key_segment(name: str, fallback: str = "file.bin") -> str:
    base = name.strip().replace("\\", "/").rsplit("/", 1)[-1]
    cleaned = re.sub(r"[^\w.\-\u4e00-\u9fff]+", "_", base)
    cleaned = re.sub(r"\.{2,}", ".", cleaned).strip("._")
    return cleaned[:160] or fallback


def _validate_delivery_source_key(
    source_file_key: str,
    issue_code: str,
    slot_id: UUID,
    version_num: int,
) -> None:
    code = _safe_key_segment(issue_code, fallback="issue")
    expected_prefix = f"deliveries/{code}/{slot_id}/v{version_num}/raw_"
    if not source_file_key.startswith(expected_prefix):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="非法的交付对象存储路径，请使用 deliveries/init 返回的 file_key",
        )
    tail = source_file_key[len(expected_prefix) :]
    if (
        not tail
        or "/" in tail
        or "\\" in tail
        or ".." in tail
        or any(ord(ch) < 32 for ch in tail)
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="交付对象路径包含非法字符",
        )


async def _validate_slot_references(
    db: AsyncSession,
    publication_id: UUID,
    *,
    submission_id: UUID | None = None,
    designer_id: UUID | None = None,
    preflight_profile_id: UUID | None = None,
) -> None:
    if submission_id is not None:
        sub = await db.get(Submission, submission_id)
        if not sub or sub.publication_id != publication_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="指定稿件不存在或不属于当前刊物工作空间",
            )
    if preflight_profile_id is not None:
        prof = await db.get(PreflightProfile, preflight_profile_id)
        if not prof or prof.publication_id != publication_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="指定预检方案不存在或不属于当前刊物工作空间",
            )
        if prof.target_type != "pdf":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="版面坑位仅支持绑定 PDF 类型的印前预检方案",
            )
    if designer_id is not None:
        designer = await db.get(User, designer_id)
        if not designer:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST, detail="指定责任美编用户不存在"
            )
        if not designer.is_super_admin:
            membership = (
                await db.execute(
                    select(PublicationMember).where(
                        PublicationMember.publication_id == publication_id,
                        PublicationMember.user_id == designer_id,
                    )
                )
            ).scalar_one_or_none()
            if not membership:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="指定责任美编不是当前刊物工作空间成员",
                )


async def _get_slot_and_issue(
    db: AsyncSession,
    slot_id: UUID,
    pub_id: UUID,
    *,
    for_update: bool = False,
) -> tuple[IssueSlot, Issue]:
    if for_update:
        slot = (
            await db.execute(select(IssueSlot).where(IssueSlot.id == slot_id).with_for_update())
        ).scalar_one_or_none()
    else:
        slot = await db.get(IssueSlot, slot_id)
    if not slot:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="坑位不存在")
    issue = await db.get(Issue, slot.issue_id)
    if not issue or issue.publication_id != pub_id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权访问该坑位")
    return slot, issue


@router.get("/slots/{slot_id}", response_model=SlotResponse)
async def get_slot(
    slot_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> SlotResponse:
    slot, _issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id)
    return (await serialize_slots(db, [slot]))[0]


@router.patch("/slots/{slot_id}", response_model=SlotResponse)
async def update_slot(
    slot_id: UUID,
    body: SlotUpdateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> SlotResponse:
    slot, issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id)
    provided = body.model_fields_set

    await _validate_slot_references(
        db,
        ctx.publication.id,
        submission_id=body.submission_id if "submission_id" in provided else None,
        designer_id=body.designer_id if "designer_id" in provided else None,
        preflight_profile_id=(
            body.preflight_profile_id if "preflight_profile_id" in provided else None
        ),
    )

    nullable_fields = {"cover_position", "submission_id", "designer_id", "preflight_profile_id"}
    for field in (
        "section_name",
        "cover_position",
        "delivery_structure_mode",
        "expected_pages",
        "count_page_number",
        "suppress_page_number",
        "include_in_toc",
        "submission_id",
        "designer_id",
        "preflight_profile_id",
        "status",
    ):
        if field not in provided:
            continue
        val = getattr(body, field)
        if val is not None or field in nullable_fields:
            setattr(slot, field, val)
    if slot.slot_type != "article":
        slot.delivery_structure_mode = "standard"
    if slot.slot_type != "cover":
        slot.cover_position = None
    else:
        slot.count_page_number = False
        slot.suppress_page_number = True
        slot.include_in_toc = False
    if slot.status == "empty" and (slot.designer_id or slot.submission_id):
        slot.status = "assigned"
    elif (
        slot.status == "assigned"
        and not slot.designer_id
        and not slot.submission_id
        and not slot.current_delivery_id
    ):
        slot.status = "empty"

    await recompute_issue_page_numbers(db, issue.id)
    await db.commit()
    await db.refresh(slot)
    return (await serialize_slots(db, [slot]))[0]


@router.delete("/slots/{slot_id}", response_model=MessageResponse)
async def delete_slot(
    slot_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    slot, issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id)
    await db.delete(slot)
    await db.flush()
    await recompute_issue_page_numbers(db, issue.id)
    await db.commit()
    return MessageResponse(message="坑位已删除")


# === Slot Deliveries (Presigned Direct Upload + Multipart Upload + History) ===


@router.get("/slots/{slot_id}/deliveries", response_model=list[SlotDeliveryResponse])
async def list_slot_deliveries(
    slot_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> list[SlotDeliveryResponse]:
    slot, _issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id)
    deliveries = (
        await db.execute(
            select(SlotDelivery)
            .where(SlotDelivery.slot_id == slot.id)
            .order_by(SlotDelivery.version_num.desc())
        )
    ).scalars().all()
    return [await serialize_delivery(db, d) for d in deliveries]


@router.post("/slots/{slot_id}/deliveries/init", response_model=DeliveryUploadInitResponse)
async def init_delivery_upload(
    slot_id: UUID,
    body: DeliveryUploadInitRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "designer")),
    db: AsyncSession = Depends(get_db),
) -> DeliveryUploadInitResponse:
    slot, issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id)
    max_v = (
        await db.execute(
            select(func.coalesce(func.max(SlotDelivery.version_num), 0)).where(
                SlotDelivery.slot_id == slot.id
            )
        )
    ).scalar_one()
    next_v = int(max_v) + 1
    fname = _safe_key_segment(body.filename, fallback="layout.pdf")
    code = _safe_key_segment(issue.issue_code, fallback="issue")
    file_key = f"deliveries/{code}/{slot.id}/v{next_v}/raw_{fname}"

    storage = get_storage()
    upload_url = storage.presign_put(
        bucket=storage.bucket_drafts,
        key=file_key,
        content_type=body.content_type or "application/octet-stream",
    )
    return DeliveryUploadInitResponse(
        version_num=next_v,
        upload_url=upload_url,
        file_key=file_key,
        bucket=storage.bucket_drafts,
    )


async def _finalize_delivery_record(
    db: AsyncSession,
    slot: IssueSlot,
    issue: Issue,
    version_num: int,
    source_type: str,
    source_file_key: str,
    uploader_id: UUID,
) -> SlotDeliveryResponse:
    existing_ver = (
        await db.execute(
            select(SlotDelivery).where(
                SlotDelivery.slot_id == slot.id,
                SlotDelivery.version_num == version_num,
            )
        )
    ).scalar_one_or_none()
    if existing_ver is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"该坑位交付版本 v{version_num} 已存在，请重新初始化上传",
        )

    storage = get_storage()
    code = _safe_key_segment(issue.issue_code, fallback="issue")
    normalized_key: str | None = None

    if source_type == "pdf":
        normalized_key = f"deliveries/{code}/{slot.id}/v{version_num}/normalized.pdf"
        try:
            await asyncio.to_thread(
                storage.copy_object,
                storage.bucket_drafts,
                source_file_key,
                storage.bucket_drafts,
                normalized_key,
            )
        except ClientError as exc:
            raise HTTPException(
                status_code=status.HTTP_502_BAD_GATEWAY,
                detail="对象存储归档交付文件失败，请稍后重试",
            ) from exc

    delivery = SlotDelivery(
        slot_id=slot.id,
        version_num=version_num,
        source_type=source_type,
        source_file_key=source_file_key,
        normalized_pdf_key=normalized_key,
        thumbnails_meta=[],
        preflight_passed=False,
        uploaded_by=uploader_id,
    )
    db.add(delivery)
    await db.flush()

    slot.current_delivery_id = delivery.id
    slot.status = "preflight_running"
    await db.commit()
    await db.refresh(delivery)

    if source_type == "pdf":
        run_delivery_preflight.delay(str(delivery.id))
    else:
        # Route .indd archive to optional Windows InDesign worker queue
        celery_app.send_task(
            "sophora.indesign.convert",
            args=[
                str(delivery.id),
                source_file_key,
                f"deliveries/{code}/{slot.id}/v{version_num}/normalized.pdf",
            ],
            queue="queue_indesign",
        )

    return await serialize_delivery(db, delivery)


@router.post("/slots/{slot_id}/deliveries/complete", response_model=SlotDeliveryResponse)
async def complete_delivery_upload(
    slot_id: UUID,
    body: DeliveryCompleteRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "designer")),
    db: AsyncSession = Depends(get_db),
) -> SlotDeliveryResponse:
    slot, issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id, for_update=True)
    _validate_delivery_source_key(
        body.source_file_key,
        issue.issue_code,
        slot.id,
        body.version_num,
    )

    storage = get_storage()
    try:
        head = await asyncio.to_thread(
            storage.head_object, storage.bucket_drafts, body.source_file_key
        )
    except ClientError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="未检测到已上传的对象文件，请先完成直传后再提交确认",
        ) from exc

    if int(head.get("ContentLength", 0)) <= 0:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="上传的对象文件为空，请重新上传",
        )

    return await _finalize_delivery_record(
        db=db,
        slot=slot,
        issue=issue,
        version_num=body.version_num,
        source_type=body.source_type,
        source_file_key=body.source_file_key,
        uploader_id=ctx.user.id,
    )


@router.post("/slots/{slot_id}/deliveries/upload", response_model=SlotDeliveryResponse)
async def direct_upload_delivery(
    slot_id: UUID,
    source_type: str = Form(default="pdf"),
    file: UploadFile = File(...),
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "designer")),
    db: AsyncSession = Depends(get_db),
) -> SlotDeliveryResponse:
    if source_type not in {"pdf", "indd_archive"}:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="不支持的交付类型")

    max_bytes = get_settings().max_direct_upload_bytes
    chunks: list[bytes] = []
    total_size = 0
    while True:
        chunk = await file.read(_UPLOAD_CHUNK_SIZE)
        if not chunk:
            break
        total_size += len(chunk)
        if total_size > max_bytes:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail=f"文件体积超过单次中转上传上限（{max_bytes // (1024 * 1024)}MB），请改用前端直传模式",
            )
        chunks.append(chunk)
    raw_bytes = b"".join(chunks)
    if not raw_bytes:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="上传文件不能为空")
    if source_type == "pdf" and b"%PDF-" not in raw_bytes[:1024]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="文件头校验失败：请上传有效的 PDF 印刷文件",
        )

    slot, issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id, for_update=True)
    max_v = (
        await db.execute(
            select(func.coalesce(func.max(SlotDelivery.version_num), 0)).where(
                SlotDelivery.slot_id == slot.id
            )
        )
    ).scalar_one()
    next_v = int(max_v) + 1
    fname = _safe_key_segment(file.filename or "layout.pdf", fallback="layout.pdf")
    code = _safe_key_segment(issue.issue_code, fallback="issue")
    file_key = f"deliveries/{code}/{slot.id}/v{next_v}/raw_{fname}"

    storage = get_storage()
    try:
        await asyncio.to_thread(
            storage.put_bytes,
            storage.bucket_drafts,
            file_key,
            raw_bytes,
            file.content_type or "application/pdf",
        )
    except ClientError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="写入对象存储失败，请稍后重试",
        ) from exc

    return await _finalize_delivery_record(
        db=db,
        slot=slot,
        issue=issue,
        version_num=next_v,
        source_type=source_type,
        source_file_key=file_key,
        uploader_id=ctx.user.id,
    )


@router.post("/deliveries/{delivery_id}/rerun-preflight", response_model=MessageResponse)
async def rerun_delivery_preflight(
    delivery_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "designer")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    delivery = await db.get(SlotDelivery, delivery_id)
    if not delivery:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="交付版本不存在")
    slot, _issue = await _get_slot_and_issue(db, delivery.slot_id, ctx.publication.id)
    if delivery.source_type == "indd_archive" and not delivery.normalized_pdf_key:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="该交付为 InDesign 源包，尚未完成 PDF 转换，暂无法执行印前体检",
        )
    if slot.current_delivery_id == delivery.id:
        slot.status = "preflight_running"
        await db.commit()
    run_delivery_preflight.delay(str(delivery.id))
    return MessageResponse(message="已重新触发沙箱印前体检")


@router.post("/slots/{slot_id}/approve", response_model=SlotResponse)
async def approve_slot(
    slot_id: UUID,
    force: bool = Query(default=False),
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> SlotResponse:
    slot, issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id, for_update=True)
    if not slot.current_delivery_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="该坑位尚未上传任何版面交付物"
        )
    delivery = await db.get(SlotDelivery, slot.current_delivery_id)
    if not delivery:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="最新交付记录不存在")

    if not delivery.preflight_passed and not force:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="该版本尚未通过沙箱印前体检，不能直接签发（主编可显式启用强制签发）",
        )

    unresolved_count = (
        await db.execute(
            select(func.count(ProofreadAnnotation.id)).where(
                ProofreadAnnotation.delivery_id == delivery.id,
                ProofreadAnnotation.status != "verified",
            )
        )
    ).scalar_one()
    if unresolved_count > 0 and not force:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"仍有 {unresolved_count} 条未核验销项的批注，请全部核验后再签发可合刊",
        )

    # Archive approved source to sophora-archive per storage spec
    storage = get_storage()
    code = _safe_key_segment(issue.issue_code, fallback="issue")
    orig_fname = _safe_key_segment(
        delivery.source_file_key.rsplit("/", 1)[-1].removeprefix("raw_"),
        fallback="source.pdf",
    )
    archive_key = f"approved-sources/{code}/{slot.id}/v{delivery.version_num}_{orig_fname}"
    try:
        exists = await asyncio.to_thread(
            storage.object_exists, storage.bucket_drafts, delivery.source_file_key
        )
        if exists:
            await asyncio.to_thread(
                storage.copy_object,
                storage.bucket_drafts,
                delivery.source_file_key,
                storage.bucket_archive,
                archive_key,
            )
    except ClientError as exc:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail="归档已签发源文件至永久存储桶失败，请稍后重试",
        ) from exc

    slot.status = "approved"
    await db.commit()
    await db.refresh(slot)
    return (await serialize_slots(db, [slot]))[0]


@router.post("/slots/{slot_id}/request-revision", response_model=SlotResponse)
async def request_slot_revision(
    slot_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "proofreader")),
    db: AsyncSession = Depends(get_db),
) -> SlotResponse:
    slot, _issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id)
    slot.status = "layout_revision"
    await db.commit()
    await db.refresh(slot)
    return (await serialize_slots(db, [slot]))[0]


# === Proofread Annotations (Open -> Fixed -> Verified) ===


async def _serialize_annotations(
    db: AsyncSession, items: list[ProofreadAnnotation]
) -> list[AnnotationResponse]:
    uids = {a.author_id for a in items} | {a.resolved_by for a in items if a.resolved_by}
    names = (
        {
            u.id: u.display_name
            for u in (await db.execute(select(User).where(User.id.in_(uids)))).scalars().all()
        }
        if uids
        else {}
    )
    return [
        AnnotationResponse(
            id=a.id,
            delivery_id=a.delivery_id,
            page_number=a.page_number,
            bbox=dict(a.bbox or {}),
            comment=a.comment,
            status=a.status,
            author_id=a.author_id,
            author_name=names.get(a.author_id),
            resolved_by=a.resolved_by,
            resolver_name=names.get(a.resolved_by) if a.resolved_by else None,
            created_at=a.created_at,
        )
        for a in items
    ]


@router.get("/deliveries/{delivery_id}/annotations", response_model=list[AnnotationResponse])
async def list_delivery_annotations(
    delivery_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> list[AnnotationResponse]:
    delivery = await db.get(SlotDelivery, delivery_id)
    if not delivery:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="交付版本不存在")
    await _get_slot_and_issue(db, delivery.slot_id, ctx.publication.id)

    items = (
        await db.execute(
            select(ProofreadAnnotation)
            .where(ProofreadAnnotation.delivery_id == delivery.id)
            .order_by(ProofreadAnnotation.page_number.asc(), ProofreadAnnotation.created_at.asc())
        )
    ).scalars().all()
    return await _serialize_annotations(db, list(items))


@router.post(
    "/deliveries/{delivery_id}/annotations",
    response_model=AnnotationResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_annotation(
    delivery_id: UUID,
    body: AnnotationCreateRequest,
    ctx: PublicationContext = Depends(
        require_pub_roles("chief_editor", "proofreader", "text_editor")
    ),
    db: AsyncSession = Depends(get_db),
) -> AnnotationResponse:
    delivery = await db.get(SlotDelivery, delivery_id)
    if not delivery:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="交付版本不存在")
    slot, _issue = await _get_slot_and_issue(db, delivery.slot_id, ctx.publication.id)

    ann = ProofreadAnnotation(
        delivery_id=delivery.id,
        page_number=body.page_number,
        bbox=body.bbox.model_dump(),
        comment=body.comment,
        status="open",
        author_id=ctx.user.id,
    )
    db.add(ann)
    if slot.current_delivery_id == delivery.id and slot.status == "approved":
        slot.status = "layout_revision"
    await db.commit()
    await db.refresh(ann)
    return (await _serialize_annotations(db, [ann]))[0]


@router.patch("/annotations/{annotation_id}", response_model=AnnotationResponse)
async def update_annotation_status(
    annotation_id: UUID,
    body: AnnotationStatusUpdateRequest,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> AnnotationResponse:
    ann = await db.get(ProofreadAnnotation, annotation_id)
    if not ann:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="批注不存在")
    delivery = await db.get(SlotDelivery, ann.delivery_id)
    if not delivery:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="关联交付版本不存在")
    await _get_slot_and_issue(db, delivery.slot_id, ctx.publication.id)

    if body.status == "fixed":
        if not ctx.has_any_role("chief_editor", "designer"):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, detail="仅美编或主编可将批注标为已修改"
            )
        if ann.status == "verified" and not ctx.has_any_role("chief_editor", "proofreader"):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="已核验销项的批注仅可由校对或主编变更状态",
            )
        ann.status = "fixed"
        ann.resolved_by = None
    elif body.status == "verified":
        if not ctx.has_any_role("chief_editor", "proofreader"):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, detail="仅校对或主编可将批注核验销项"
            )
        ann.status = "verified"
        ann.resolved_by = ctx.user.id
    elif body.status == "open":
        if not ctx.has_any_role("chief_editor", "proofreader"):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, detail="仅校对或主编可重新打开批注"
            )
        ann.status = "open"
        ann.resolved_by = None

    await db.commit()
    await db.refresh(ann)
    return (await _serialize_annotations(db, [ann]))[0]


@router.delete("/annotations/{annotation_id}", response_model=MessageResponse)
async def delete_annotation(
    annotation_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    ann = await db.get(ProofreadAnnotation, annotation_id)
    if not ann:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="批注不存在")
    delivery = await db.get(SlotDelivery, ann.delivery_id)
    if not delivery:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="关联交付版本不存在")
    await _get_slot_and_issue(db, delivery.slot_id, ctx.publication.id)

    if ann.author_id != ctx.user.id and not ctx.has_any_role("chief_editor"):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="仅批注创建者或主编可删除")
    await db.delete(ann)
    await db.commit()
    return MessageResponse(message="批注已删除")
