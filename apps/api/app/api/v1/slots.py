from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import PublicationContext, get_publication_context, require_pub_roles
from app.core.storage import get_storage
from app.models.issues import Issue, IssueSlot, ProofreadAnnotation, SlotDelivery
from app.models.users import User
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
from app.services.submission_service import safe_filename
from app.workers.celery_app import celery_app
from app.workers.tasks_preflight import run_delivery_preflight

router = APIRouter(tags=["slots"])


async def _get_slot_and_issue(
    db: AsyncSession, slot_id: UUID, pub_id: UUID
) -> tuple[IssueSlot, Issue]:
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
    if slot.slot_type == "cover":
        slot.count_page_number = False
        slot.suppress_page_number = True
        slot.include_in_toc = False
    if slot.status == "empty" and (slot.designer_id or slot.submission_id):
        slot.status = "assigned"
    elif slot.status == "assigned" and not slot.designer_id and not slot.submission_id and not slot.current_delivery_id:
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
    fname = safe_filename(body.filename)
    code = safe_filename(issue.issue_code)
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
    storage = get_storage()
    code = safe_filename(issue.issue_code)
    normalized_key: str | None = None

    if source_type == "pdf":
        normalized_key = f"deliveries/{code}/{slot.id}/v{version_num}/normalized.pdf"
        storage.copy_object(
            storage.bucket_drafts,
            source_file_key,
            storage.bucket_drafts,
            normalized_key,
        )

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
            args=[str(delivery.id), source_file_key, f"deliveries/{code}/{slot.id}/v{version_num}/normalized.pdf"],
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
    slot, issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id)
    storage = get_storage()
    if not storage.object_exists(storage.bucket_drafts, body.source_file_key):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="未检测到已上传的对象文件，请先完成直传后再提交确认",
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
    slot, issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id)
    max_v = (
        await db.execute(
            select(func.coalesce(func.max(SlotDelivery.version_num), 0)).where(
                SlotDelivery.slot_id == slot.id
            )
        )
    ).scalar_one()
    next_v = int(max_v) + 1
    fname = safe_filename(file.filename or "layout.pdf")
    code = safe_filename(issue.issue_code)
    file_key = f"deliveries/{code}/{slot.id}/v{next_v}/raw_{fname}"

    raw_bytes = await file.read()
    storage = get_storage()
    storage.put_bytes(
        storage.bucket_drafts,
        file_key,
        raw_bytes,
        file.content_type or "application/pdf",
    )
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
    slot, issue = await _get_slot_and_issue(db, slot_id, ctx.publication.id)
    if not slot.current_delivery_id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="该坑位尚未上传任何版面交付物")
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
    code = safe_filename(issue.issue_code)
    orig_fname = delivery.source_file_key.rsplit("/", 1)[-1].removeprefix("raw_")
    archive_key = f"approved-sources/{code}/{slot.id}/v{delivery.version_num}_{orig_fname}"
    if storage.object_exists(storage.bucket_drafts, delivery.source_file_key):
        storage.copy_object(
            storage.bucket_drafts,
            delivery.source_file_key,
            storage.bucket_archive,
            archive_key,
        )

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
    if slot.status == "approved":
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
        ann.status = "fixed"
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
