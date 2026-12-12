from __future__ import annotations

from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.storage import get_storage
from app.models.issues import Issue, IssueSlot, ProofreadAnnotation, SlotDelivery
from app.models.preflight import PreflightProfile
from app.models.submissions import Submission, SubmissionVersion
from app.models.users import User
from app.schemas.issues import IssueResponse, SlotDeliveryResponse, SlotResponse


def resolve_slot_spread_layout(
    slot_type: str,
    delivery_structure_mode: str | None,
    start_page: int | None,
    base_pages: int,
) -> tuple[int, bool | None]:
    """Compute (effective_pages, includes_p2_cover) for a slot starting at `start_page`.

    For `article` slots with `delivery_structure_mode == "p1_blank_p2_cond_cover"`:
      - Designer PDF: P1 blank (always stripped), P2 left-hand transition cover, P3..Pn right-hand spread body.
      - Standard L-to-R binding parity: odd physical page = right (recto), even = left (verso).
      - Even start_page (left page): keep P2 cover (+1P, slice P2..Pn) so P3 lands on odd right page.
      - Odd start_page (right page): skip P2 (+0P, slice P3..Pn) so P3 lands directly on odd right page.
    """
    base = max(1, int(base_pages or 1))
    if slot_type == "article" and delivery_structure_mode == "p1_blank_p2_cond_cover":
        if start_page is None:
            return base, False
        if start_page % 2 == 0:
            return base + 1, True
        return base, False
    return base, None


async def recompute_issue_page_numbers(db: AsyncSession, issue_id: UUID) -> list[IssueSlot]:
    """Recalculate physical inner page numbers across all slots of an issue.

    Rules from design spec:
      - cover slots: count_page_number=False -> computed_start_page = None
      - front_matter / toc / article: count_page_number=True -> sequential 1-based page offset
      - p1_blank_p2_cond_cover article slots: dynamically add +1P when starting on an even (left) page
    """
    await db.flush()
    slots = (
        await db.execute(
            select(IssueSlot)
            .where(IssueSlot.issue_id == issue_id)
            .order_by(IssueSlot.sort_order.asc(), IssueSlot.id.asc())
        )
    ).scalars().all()

    current_page = 1
    for slot in slots:
        if slot.slot_type == "cover" or not slot.count_page_number:
            slot.computed_start_page = None
        else:
            slot.computed_start_page = current_page
            eff_pages, _ = resolve_slot_spread_layout(
                slot.slot_type,
                slot.delivery_structure_mode,
                current_page,
                slot.expected_pages,
            )
            current_page += eff_pages

    await db.flush()
    return list(slots)


async def serialize_issue(db: AsyncSession, issue: Issue) -> IssueResponse:
    slots = (
        await db.execute(
            select(IssueSlot)
            .where(IssueSlot.issue_id == issue.id)
            .order_by(IssueSlot.sort_order.asc(), IssueSlot.id.asc())
        )
    ).scalars().all()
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


async def serialize_delivery(
    db: AsyncSession,
    delivery: SlotDelivery,
    user_names: dict[UUID, str] | None = None,
    annotation_counts: dict[tuple[UUID, str], int] | None = None,
) -> SlotDeliveryResponse:
    storage = get_storage()
    pdf_url: str | None = None
    if delivery.normalized_pdf_key:
        pdf_url = storage.presign_get(
            bucket=storage.bucket_drafts,
            key=delivery.normalized_pdf_key,
            expires_in=3600,
        )

    if user_names is None:
        u = await db.get(User, delivery.uploaded_by)
        uploader_name = u.display_name if u else None
    else:
        uploader_name = user_names.get(delivery.uploaded_by)

    if annotation_counts is None:
        rows = (
            await db.execute(
                select(ProofreadAnnotation.status, func.count(ProofreadAnnotation.id))
                .where(ProofreadAnnotation.delivery_id == delivery.id)
                .group_by(ProofreadAnnotation.status)
            )
        ).all()
        counts = {st: cnt for st, cnt in rows}
        open_c = counts.get("open", 0)
        fixed_c = counts.get("fixed", 0)
        verified_c = counts.get("verified", 0)
    else:
        open_c = annotation_counts.get((delivery.id, "open"), 0)
        fixed_c = annotation_counts.get((delivery.id, "fixed"), 0)
        verified_c = annotation_counts.get((delivery.id, "verified"), 0)

    return SlotDeliveryResponse(
        id=delivery.id,
        slot_id=delivery.slot_id,
        version_num=delivery.version_num,
        source_type=delivery.source_type,
        source_file_key=delivery.source_file_key,
        normalized_pdf_key=delivery.normalized_pdf_key,
        normalized_pdf_url=pdf_url,
        thumbnails_meta=list(delivery.thumbnails_meta or []),
        preflight_report=delivery.preflight_report,
        preflight_passed=delivery.preflight_passed,
        uploaded_by=delivery.uploaded_by,
        uploader_name=uploader_name,
        open_annotations_count=open_c,
        fixed_annotations_count=fixed_c,
        verified_annotations_count=verified_c,
        created_at=delivery.created_at,
    )


async def serialize_slots(db: AsyncSession, slots: list[IssueSlot]) -> list[SlotResponse]:
    if not slots:
        return []

    sub_ids = {s.submission_id for s in slots if s.submission_id}
    designer_ids = {s.designer_id for s in slots if s.designer_id}
    profile_ids = {s.preflight_profile_id for s in slots if s.preflight_profile_id}
    delivery_ids = {s.current_delivery_id for s in slots if s.current_delivery_id}

    subs = (
        {
            sub.id: sub
            for sub in (
                await db.execute(select(Submission).where(Submission.id.in_(sub_ids)))
            )
            .scalars()
            .all()
        }
        if sub_ids
        else {}
    )
    deliveries = (
        {
            d.id: d
            for d in (
                await db.execute(select(SlotDelivery).where(SlotDelivery.id.in_(delivery_ids)))
            )
            .scalars()
            .all()
        }
        if delivery_ids
        else {}
    )
    all_user_ids = (
        designer_ids
        | {d.uploaded_by for d in deliveries.values()}
        | {sub.assigned_editor_id for sub in subs.values() if sub.assigned_editor_id}
    )
    current_ver_ids = {sub.current_version_id for sub in subs.values() if sub.current_version_id}
    word_counts: dict[UUID, int] = (
        {
            vid: wc
            for vid, wc in (
                await db.execute(
                    select(SubmissionVersion.id, SubmissionVersion.word_count).where(
                        SubmissionVersion.id.in_(current_ver_ids)
                    )
                )
            ).all()
        }
        if current_ver_ids
        else {}
    )
    users = (
        {
            u.id: u.display_name
            for u in (
                await db.execute(select(User).where(User.id.in_(all_user_ids)))
            )
            .scalars()
            .all()
        }
        if all_user_ids
        else {}
    )
    profiles = (
        {
            p.id: p.name
            for p in (
                await db.execute(
                    select(PreflightProfile).where(PreflightProfile.id.in_(profile_ids))
                )
            )
            .scalars()
            .all()
        }
        if profile_ids
        else {}
    )

    ann_counts: dict[tuple[UUID, str], int] = {}
    if delivery_ids:
        rows = (
            await db.execute(
                select(
                    ProofreadAnnotation.delivery_id,
                    ProofreadAnnotation.status,
                    func.count(ProofreadAnnotation.id),
                )
                .where(ProofreadAnnotation.delivery_id.in_(delivery_ids))
                .group_by(ProofreadAnnotation.delivery_id, ProofreadAnnotation.status)
            )
        ).all()
        for did, st, cnt in rows:
            ann_counts[(did, st)] = cnt

    result: list[SlotResponse] = []
    for s in slots:
        sub = subs.get(s.submission_id) if s.submission_id else None
        deliv = deliveries.get(s.current_delivery_id) if s.current_delivery_id else None
        deliv_resp = (
            await serialize_delivery(db, deliv, user_names=users, annotation_counts=ann_counts)
            if deliv
            else None
        )
        report = (deliv.preflight_report or []) if deliv else []
        err_cnt = sum(1 for f in report if f.get("level") == "ERROR")
        warn_cnt = sum(1 for f in report if f.get("level") == "WARNING")
        open_cnt = ann_counts.get((deliv.id, "open"), 0) if deliv else 0
        fixed_cnt = ann_counts.get((deliv.id, "fixed"), 0) if deliv else 0
        eff_pages, includes_p2 = resolve_slot_spread_layout(
            s.slot_type,
            s.delivery_structure_mode,
            s.computed_start_page,
            s.expected_pages,
        )

        result.append(
            SlotResponse(
                id=s.id,
                issue_id=s.issue_id,
                sort_order=s.sort_order,
                section_name=s.section_name,
                slot_type=s.slot_type,
                cover_position=s.cover_position,
                delivery_structure_mode=s.delivery_structure_mode,
                expected_pages=s.expected_pages,
                effective_pages=eff_pages,
                includes_p2_cover=includes_p2,
                count_page_number=s.count_page_number,
                suppress_page_number=s.suppress_page_number,
                include_in_toc=s.include_in_toc,
                submission_id=s.submission_id,
                submission_title=sub.title if sub else None,
                submission_author=sub.author_name if sub else None,
                submission_status=sub.status if sub else None,
                submission_word_count=word_counts.get(sub.current_version_id)
                if (sub and sub.current_version_id)
                else None,
                submission_editor_id=sub.assigned_editor_id if sub else None,
                submission_editor_name=users.get(sub.assigned_editor_id)
                if (sub and sub.assigned_editor_id)
                else None,
                submission_has_bundle=bool(sub.asset_package_key) if sub else False,
                designer_id=s.designer_id,
                designer_name=users.get(s.designer_id) if s.designer_id else None,
                preflight_profile_id=s.preflight_profile_id,
                preflight_profile_name=profiles.get(s.preflight_profile_id)
                if s.preflight_profile_id
                else None,
                status=s.status,
                computed_start_page=s.computed_start_page,
                current_delivery_id=s.current_delivery_id,
                latest_delivery=deliv_resp,
                open_annotations_count=open_cnt,
                fixed_annotations_count=fixed_cnt,
                preflight_error_count=err_cnt,
                preflight_warning_count=warn_cnt,
            )
        )
    return result
