from __future__ import annotations

from collections import defaultdict
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import PublicationContext, get_publication_context, require_pub_roles
from app.models.issues import Issue, IssueSlot, ProofreadAnnotation
from app.models.preflight import PreflightProfile
from app.models.submissions import Submission
from app.models.users import PublicationMember, User
from app.schemas.common import MessageResponse
from app.schemas.issues import (
    FlatplanReorderRequest,
    IssueCreateRequest,
    IssueDashboardResponse,
    IssueResponse,
    IssueUpdateRequest,
    MemberWorkloadItem,
    SlotCreateRequest,
    SlotResponse,
)
from app.services.issue_service import (
    recompute_issue_page_numbers,
    resolve_slot_spread_layout,
    serialize_issue,
    serialize_slots,
)

router = APIRouter(prefix="/issues", tags=["issues"])


def _build_issue_response(issue: Issue, slots: list[IssueSlot]) -> IssueResponse:
    current_page = 1
    total_inner = 0
    for s in slots:
        if s.slot_type != "cover" and s.count_page_number:
            eff_pages, _ = resolve_slot_spread_layout(
                s.slot_type,
                s.delivery_structure_mode,
                current_page,
                s.expected_pages,
            )
            total_inner += eff_pages
            current_page += eff_pages
    approved = sum(1 for s in slots if s.status == "approved")
    return IssueResponse(
        id=issue.id,
        publication_id=issue.publication_id,
        name=issue.name,
        issue_code=issue.issue_code,
        status=issue.status,
        page_width_mm=issue.page_width_mm,
        page_height_mm=issue.page_height_mm,
        bleed_mm=issue.bleed_mm,
        spine_width_mm=issue.spine_width_mm,
        toc_mode=issue.toc_mode,
        editorial_board_meta=dict(issue.editorial_board_meta or {}),
        created_at=issue.created_at,
        slot_count=len(slots),
        approved_slot_count=approved,
        total_inner_pages=total_inner,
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


@router.get("", response_model=list[IssueResponse])
async def list_issues(
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> list[IssueResponse]:
    issues = (
        await db.execute(
            select(Issue)
            .where(Issue.publication_id == ctx.publication.id)
            .order_by(Issue.created_at.desc())
        )
    ).scalars().all()
    if not issues:
        return []

    issue_ids = [i.id for i in issues]
    all_slots = (
        await db.execute(
            select(IssueSlot)
            .where(IssueSlot.issue_id.in_(issue_ids))
            .order_by(IssueSlot.sort_order.asc(), IssueSlot.id.asc())
        )
    ).scalars().all()
    slots_by_issue: dict[UUID, list[IssueSlot]] = defaultdict(list)
    for slot in all_slots:
        slots_by_issue[slot.issue_id].append(slot)

    return [_build_issue_response(i, slots_by_issue.get(i.id, [])) for i in issues]


@router.post("", response_model=IssueResponse, status_code=status.HTTP_201_CREATED)
async def create_issue(
    body: IssueCreateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> IssueResponse:
    dup = (
        await db.execute(
            select(Issue).where(
                Issue.publication_id == ctx.publication.id,
                Issue.issue_code == body.issue_code,
            )
        )
    ).scalar_one_or_none()
    if dup:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="本刊物下刊号编码已存在")

    issue = Issue(
        publication_id=ctx.publication.id,
        name=body.name,
        issue_code=body.issue_code,
        status="planning",
        page_width_mm=(
            body.page_width_mm
            if body.page_width_mm is not None
            else ctx.publication.default_width_mm
        ),
        page_height_mm=(
            body.page_height_mm
            if body.page_height_mm is not None
            else ctx.publication.default_height_mm
        ),
        bleed_mm=body.bleed_mm if body.bleed_mm is not None else ctx.publication.default_bleed_mm,
        spine_width_mm=body.spine_width_mm,
        toc_mode=body.toc_mode,
        editorial_board_meta=body.editorial_board_meta,
    )
    db.add(issue)
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="本刊物下刊号编码已存在"
        ) from exc
    await db.refresh(issue)
    return await serialize_issue(db, issue)


@router.get("/{issue_id}", response_model=IssueResponse)
async def get_issue(
    issue_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> IssueResponse:
    issue = await db.get(Issue, issue_id)
    if not issue or issue.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊期不存在")
    return await serialize_issue(db, issue)


@router.patch("/{issue_id}", response_model=IssueResponse)
async def update_issue(
    issue_id: UUID,
    body: IssueUpdateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> IssueResponse:
    issue = await db.get(Issue, issue_id)
    if not issue or issue.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊期不存在")
    for field in (
        "name",
        "status",
        "page_width_mm",
        "page_height_mm",
        "bleed_mm",
        "spine_width_mm",
        "toc_mode",
        "editorial_board_meta",
    ):
        val = getattr(body, field)
        if val is not None:
            setattr(issue, field, val)
    await db.commit()
    await db.refresh(issue)
    return await serialize_issue(db, issue)


@router.delete("/{issue_id}", response_model=MessageResponse)
async def delete_issue(
    issue_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    issue = await db.get(Issue, issue_id)
    if not issue or issue.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊期不存在")
    await db.delete(issue)
    await db.commit()
    return MessageResponse(message="刊期已删除")


@router.get("/{issue_id}/slots", response_model=list[SlotResponse])
async def list_issue_slots(
    issue_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> list[SlotResponse]:
    issue = await db.get(Issue, issue_id)
    if not issue or issue.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊期不存在")
    slots = (
        await db.execute(
            select(IssueSlot)
            .where(IssueSlot.issue_id == issue_id)
            .order_by(IssueSlot.sort_order.asc(), IssueSlot.id.asc())
        )
    ).scalars().all()
    return await serialize_slots(db, list(slots))


@router.post("/{issue_id}/slots", response_model=SlotResponse, status_code=status.HTTP_201_CREATED)
async def create_issue_slot(
    issue_id: UUID,
    body: SlotCreateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> SlotResponse:
    issue = (
        await db.execute(select(Issue).where(Issue.id == issue_id).with_for_update())
    ).scalar_one_or_none()
    if not issue or issue.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊期不存在")

    await _validate_slot_references(
        db,
        ctx.publication.id,
        submission_id=body.submission_id,
        designer_id=body.designer_id,
        preflight_profile_id=body.preflight_profile_id,
    )

    max_order = (
        await db.execute(
            select(func.coalesce(func.max(IssueSlot.sort_order), -1)).where(
                IssueSlot.issue_id == issue_id
            )
        )
    ).scalar_one()

    # Enforce four-type slot defaults
    if body.slot_type == "cover":
        count_pg = False
        suppress_pg = True
        in_toc = False
    elif body.slot_type == "front_matter":
        count_pg = True if body.count_page_number is None else body.count_page_number
        suppress_pg = True if body.suppress_page_number is None else body.suppress_page_number
        in_toc = False if body.include_in_toc is None else body.include_in_toc
    elif body.slot_type == "toc":
        count_pg = True if body.count_page_number is None else body.count_page_number
        suppress_pg = True if body.suppress_page_number is None else body.suppress_page_number
        in_toc = False if body.include_in_toc is None else body.include_in_toc
    else:  # article
        count_pg = True if body.count_page_number is None else body.count_page_number
        suppress_pg = False if body.suppress_page_number is None else body.suppress_page_number
        in_toc = True if body.include_in_toc is None else body.include_in_toc

    initial_status = "assigned" if (body.designer_id or body.submission_id) else "empty"
    slot = IssueSlot(
        issue_id=issue_id,
        sort_order=body.sort_order if body.sort_order is not None else (max_order + 1),
        section_name=body.section_name,
        slot_type=body.slot_type,
        cover_position=body.cover_position if body.slot_type == "cover" else None,
        delivery_structure_mode=(
            (body.delivery_structure_mode or "standard")
            if body.slot_type == "article"
            else "standard"
        ),
        expected_pages=body.expected_pages,
        count_page_number=count_pg,
        suppress_page_number=suppress_pg,
        include_in_toc=in_toc,
        submission_id=body.submission_id,
        designer_id=body.designer_id,
        preflight_profile_id=body.preflight_profile_id,
        status=initial_status,
    )
    db.add(slot)
    await db.flush()
    await recompute_issue_page_numbers(db, issue_id)
    await db.commit()
    await db.refresh(slot)

    serialized = await serialize_slots(db, [slot])
    return serialized[0]


@router.put("/{issue_id}/flatplan/reorder", response_model=list[SlotResponse])
async def reorder_flatplan(
    issue_id: UUID,
    body: FlatplanReorderRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> list[SlotResponse]:
    issue = (
        await db.execute(select(Issue).where(Issue.id == issue_id).with_for_update())
    ).scalar_one_or_none()
    if not issue or issue.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊期不存在")

    slots = (
        await db.execute(select(IssueSlot).where(IssueSlot.issue_id == issue_id))
    ).scalars().all()
    slot_map = {s.id: s for s in slots}

    order_idx = 0
    seen: set[UUID] = set()
    for sid in body.ordered_slot_ids:
        if sid in slot_map and sid not in seen:
            slot_map[sid].sort_order = order_idx
            seen.add(sid)
            order_idx += 1

    # Preserve any slots not explicitly included at the end
    for s in sorted(slots, key=lambda item: item.sort_order):
        if s.id not in seen:
            s.sort_order = order_idx
            order_idx += 1

    ordered = await recompute_issue_page_numbers(db, issue_id)
    await db.commit()
    return await serialize_slots(db, ordered)


@router.post("/{issue_id}/apply-standard-template", response_model=list[SlotResponse])
async def apply_standard_issue_template(
    issue_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> list[SlotResponse]:
    """Instantiate standard editorial skeleton (Cover + Front Matter + TOC + 8 Article slots) on an empty issue."""
    issue = (
        await db.execute(select(Issue).where(Issue.id == issue_id).with_for_update())
    ).scalar_one_or_none()
    if not issue or issue.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊期不存在")

    existing_count = (
        await db.execute(select(func.count(IssueSlot.id)).where(IssueSlot.issue_id == issue_id))
    ).scalar_one()
    if existing_count > 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="当前刊期已存在坑位，仅空刊期支持一键套用标准骨架",
        )

    skeleton = [
        ("外封（封四+书脊+封一）", "cover", "FULL_SPREAD", 1, False, True, False),
        ("扉页与版权页", "front_matter", None, 2, True, True, False),
        ("总目录", "toc", None, 2, True, True, False),
        ("卷首语", "article", None, 2, True, False, True),
        ("特稿 · 封面专题", "article", None, 6, True, False, True),
        ("槐下清谈 · 深度对谈", "article", None, 4, True, False, True),
        ("风物志 · 城市行记", "article", None, 4, True, False, True),
        ("器物与手艺", "article", None, 4, True, False, True),
        ("影像志 · 视觉特辑", "article", None, 6, True, False, True),
        ("书影与随笔", "article", None, 4, True, False, True),
        ("编后记 · 封三专栏", "article", None, 2, True, False, True),
    ]
    for idx, (sec, stype, cpos, pages, cnt_pg, sup_pg, in_toc) in enumerate(skeleton):
        db.add(
            IssueSlot(
                issue_id=issue_id,
                sort_order=idx,
                section_name=sec,
                slot_type=stype,
                cover_position=cpos,
                expected_pages=pages,
                count_page_number=cnt_pg,
                suppress_page_number=sup_pg,
                include_in_toc=in_toc,
                status="empty",
            )
        )

    ordered = await recompute_issue_page_numbers(db, issue_id)
    await db.commit()
    return await serialize_slots(db, ordered)


@router.get("/{issue_id}/dashboard", response_model=IssueDashboardResponse)
async def get_issue_dashboard(
    issue_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> IssueDashboardResponse:
    issue = await db.get(Issue, issue_id)
    if not issue or issue.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊期不存在")

    raw_slots = list(
        (
            await db.execute(
                select(IssueSlot)
                .where(IssueSlot.issue_id == issue_id)
                .order_by(IssueSlot.sort_order.asc(), IssueSlot.id.asc())
            )
        )
        .scalars()
        .all()
    )
    issue_resp = _build_issue_response(issue, raw_slots)
    slots_resp = await serialize_slots(db, raw_slots)

    cover_slots = [s for s in slots_resp if s.slot_type == "cover"]
    inner_slots = [s for s in slots_resp if s.slot_type != "cover"]

    # Submission KPIs for the publication
    subs = (
        await db.execute(select(Submission).where(Submission.publication_id == ctx.publication.id))
    ).scalars().all()
    total_subs = len(subs)
    locked_subs = sum(1 for s in subs if s.status == "text_locked")
    sub_lock_rate = round((locked_subs / total_subs) * 100.0, 1) if total_subs > 0 else 0.0

    # Slot KPIs
    total_slots = len(slots_resp)
    approved_slots = sum(1 for s in slots_resp if s.status == "approved")
    failed_slots = sum(1 for s in slots_resp if s.status == "preflight_failed")
    slot_approval_rate = round((approved_slots / total_slots) * 100.0, 1) if total_slots > 0 else 0.0

    # Annotations across current deliveries of this issue
    current_deliv_ids = [s.current_delivery_id for s in raw_slots if s.current_delivery_id]
    open_ann = fixed_ann = verified_ann = 0
    if current_deliv_ids:
        ann_rows = (
            await db.execute(
                select(ProofreadAnnotation.status, func.count(ProofreadAnnotation.id))
                .where(ProofreadAnnotation.delivery_id.in_(current_deliv_ids))
                .group_by(ProofreadAnnotation.status)
            )
        ).all()
        ann_map = {st: cnt for st, cnt in ann_rows}
        open_ann = ann_map.get("open", 0)
        fixed_ann = ann_map.get("fixed", 0)
        verified_ann = ann_map.get("verified", 0)

    # Member workloads
    member_rows = (
        await db.execute(
            select(PublicationMember, User)
            .join(User, User.id == PublicationMember.user_id)
            .where(PublicationMember.publication_id == ctx.publication.id)
        )
    ).all()
    workloads: list[MemberWorkloadItem] = []
    for member, user in member_rows:
        user_slots = [s for s in slots_resp if s.designer_id == user.id]
        user_subs = [s for s in subs if s.assigned_editor_id == user.id]
        workloads.append(
            MemberWorkloadItem(
                user_id=user.id,
                display_name=user.display_name,
                roles=list(member.roles or []),
                assigned_slots=len(user_slots),
                approved_slots=sum(1 for s in user_slots if s.status == "approved"),
                failed_slots=sum(1 for s in user_slots if s.status == "preflight_failed"),
                assigned_submissions=len(user_subs),
            )
        )

    return IssueDashboardResponse(
        issue=issue_resp,
        total_submissions=total_subs,
        locked_submissions=locked_subs,
        submission_lock_rate=sub_lock_rate,
        total_slots=total_slots,
        approved_slots=approved_slots,
        slot_approval_rate=slot_approval_rate,
        preflight_failed_slots=failed_slots,
        open_annotations_total=open_ann,
        fixed_annotations_total=fixed_ann,
        verified_annotations_total=verified_ann,
        workloads=workloads,
        cover_slots=cover_slots,
        inner_slots=inner_slots,
    )
