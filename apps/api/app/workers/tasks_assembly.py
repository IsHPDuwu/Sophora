from __future__ import annotations

import asyncio
import logging
import uuid
from uuid import UUID

from sqlalchemy import select

from app.core.database import create_worker_session_factory
from app.core.storage import get_storage
from app.models.exports import IssueExport
from app.models.issues import Issue, SlotDelivery
from app.models.submissions import Submission
from app.models.users import Publication
from app.services.assembly_service import SlotAssemblyInput, assemble_issue_pdfs
from app.services.issue_service import recompute_issue_page_numbers
from app.services.submission_service import safe_filename
from app.workers.celery_app import celery_app

logger = logging.getLogger(__name__)


async def _run_assembly_export(
    task_self: object,
    issue_id: UUID,
    version_label: str,
    created_by: UUID,
    force_include_unapproved: bool,
    inject_running_headers: bool,
) -> dict:
    engine, session_factory = create_worker_session_factory()
    storage = get_storage()
    uploaded_archive_keys: list[str] = []

    def _report_progress(msg: str) -> None:
        if hasattr(task_self, "update_state"):
            task_self.update_state(state="PROGRESS", meta={"progress_message": msg})

    try:
        # Phase 1: Read DB state into plain values and close the DB session before heavy PDF work
        async with session_factory() as db:
            issue = await db.get(Issue, issue_id)
            if not issue:
                raise ValueError("刊期不存在")
            pub = await db.get(Publication, issue.publication_id)
            if not pub:
                raise ValueError("刊物不存在")

            slots = await recompute_issue_page_numbers(db, issue.id)
            await db.commit()

            sub_ids = {s.submission_id for s in slots if s.submission_id}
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

            deliv_ids = {s.current_delivery_id for s in slots if s.current_delivery_id}
            deliveries = (
                {
                    d.id: d
                    for d in (
                        await db.execute(
                            select(SlotDelivery).where(SlotDelivery.id.in_(deliv_ids))
                        )
                    )
                    .scalars()
                    .all()
                }
                if deliv_ids
                else {}
            )

            pub_name = pub.name
            issue_name = issue.name
            issue_code = issue.issue_code
            page_width_mm = float(issue.page_width_mm)
            page_height_mm = float(issue.page_height_mm)
            bleed_mm = float(issue.bleed_mm)
            toc_mode = issue.toc_mode

            slot_specs: list[tuple[SlotAssemblyInput, str | None]] = []
            for s in slots:
                is_auto_toc = s.slot_type == "toc" and toc_mode == "auto_render"
                if s.status != "approved" and not force_include_unapproved and not is_auto_toc:
                    raise ValueError(
                        f"坑位「{s.section_name}」尚未签发可合刊（当前状态：{s.status}），无法正式合刊"
                    )

                deliv = deliveries.get(s.current_delivery_id) if s.current_delivery_id else None
                pdf_key: str | None = None
                if deliv:
                    pdf_key = deliv.normalized_pdf_key or (
                        deliv.source_file_key if deliv.source_type == "pdf" else None
                    )
                if not pdf_key and not force_include_unapproved and not is_auto_toc:
                    raise ValueError(
                        f"坑位「{s.section_name}」缺少可用的 PDF 交付文件，无法正式合刊"
                    )

                sub = subs.get(s.submission_id) if s.submission_id else None
                slot_specs.append(
                    (
                        SlotAssemblyInput(
                            slot_id=str(s.id),
                            section_name=s.section_name,
                            slot_type=s.slot_type,
                            cover_position=s.cover_position,
                            delivery_structure_mode=s.delivery_structure_mode,
                            expected_pages=s.expected_pages,
                            count_page_number=s.count_page_number,
                            suppress_page_number=s.suppress_page_number,
                            include_in_toc=s.include_in_toc,
                            title=sub.title if sub else None,
                            author=sub.author_name if sub else None,
                            pdf_bytes=None,
                        ),
                        pdf_key,
                    )
                )

        # Phase 2: Download PDFs, assemble print/digital tracks, and upload to archive (zero open DB txn)
        assembly_inputs: list[SlotAssemblyInput] = []
        for slot_input, pdf_key in slot_specs:
            is_auto_toc = slot_input.slot_type == "toc" and toc_mode == "auto_render"
            if pdf_key and storage.object_exists(storage.bucket_drafts, pdf_key):
                slot_input.pdf_bytes = storage.get_bytes(storage.bucket_drafts, pdf_key)
            elif not force_include_unapproved and not is_auto_toc:
                raise ValueError(
                    f"坑位「{slot_input.section_name}」的交付 PDF 文件在对象存储中不存在，无法正式合刊"
                )
            assembly_inputs.append(slot_input)

        output = assemble_issue_pdfs(
            publication_name=pub_name,
            issue_name=issue_name,
            issue_code=issue_code,
            page_width_mm=page_width_mm,
            page_height_mm=page_height_mm,
            bleed_mm=bleed_mm,
            toc_mode=toc_mode,
            slots=assembly_inputs,
            inject_running_headers=inject_running_headers,
            progress_cb=_report_progress,
        )

        _report_progress("正在上传印刷交付包与电子阅读版至永久归档桶...")
        export_id = uuid.uuid4()
        code = safe_filename(issue_code)

        cover_key: str | None = None
        if output.cover_print_pdf:
            cover_key = f"exports/{code}/{export_id}/00_Cover_Spread.pdf"
            storage.put_bytes(
                storage.bucket_archive,
                cover_key,
                output.cover_print_pdf,
                content_type="application/pdf",
            )
            uploaded_archive_keys.append(cover_key)

        inner_key = f"exports/{code}/{export_id}/01_Inner_Body.pdf"
        storage.put_bytes(
            storage.bucket_archive,
            inner_key,
            output.inner_print_pdf,
            content_type="application/pdf",
        )
        uploaded_archive_keys.append(inner_key)

        digital_key = f"exports/{code}/{export_id}/Digital_Reader_{code}.pdf"
        storage.put_bytes(
            storage.bucket_archive,
            digital_key,
            output.digital_reader_pdf,
            content_type="application/pdf",
        )
        uploaded_archive_keys.append(digital_key)

        # Phase 3: Commit IssueExport record in a fresh short DB transaction
        try:
            async with session_factory() as db:
                export_rec = IssueExport(
                    id=export_id,
                    issue_id=issue_id,
                    version_label=version_label,
                    cover_print_pdf_key=cover_key,
                    inner_print_pdf_key=inner_key,
                    digital_reader_pdf_key=digital_key,
                    toc_snapshot=output.toc_snapshot,
                    created_by=created_by,
                )
                db.add(export_rec)
                await db.commit()
        except Exception:
            for orphan_key in uploaded_archive_keys:
                storage.delete_object(storage.bucket_archive, orphan_key)
            raise

        logger.info("Assembled issue %s export %s successfully", issue_code, export_id)
        return {"export_id": str(export_id), "progress_message": "成刊双轨 PDF 导出完成"}
    finally:
        await engine.dispose()


@celery_app.task(bind=True, name="app.workers.tasks_assembly.run_issue_assembly")
def run_issue_assembly(
    self,
    issue_id: str,
    version_label: str,
    created_by: str,
    force_include_unapproved: bool = False,
    inject_running_headers: bool = True,
) -> dict:
    return asyncio.run(
        _run_assembly_export(
            task_self=self,
            issue_id=UUID(issue_id),
            version_label=version_label,
            created_by=UUID(created_by),
            force_include_unapproved=force_include_unapproved,
            inject_running_headers=inject_running_headers,
        )
    )
