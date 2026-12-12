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
    try:
        async with session_factory() as db:
            issue = await db.get(Issue, issue_id)
            if not issue:
                raise ValueError("刊期不存在")
            pub = await db.get(Publication, issue.publication_id)
            if not pub:
                raise ValueError("刊物不存在")

            slots = await recompute_issue_page_numbers(db, issue.id)
            await db.commit()

            storage = get_storage()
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

            assembly_inputs: list[SlotAssemblyInput] = []
            for s in slots:
                if s.status != "approved" and not force_include_unapproved:
                    if s.slot_type == "toc" and issue.toc_mode == "auto_render":
                        pass  # auto_render TOC needs no designer upload
                    else:
                        raise ValueError(
                            f"坑位「{s.section_name}」尚未签发可合刊（当前状态：{s.status}），无法正式合刊"
                        )

                pdf_bytes: bytes | None = None
                deliv = deliveries.get(s.current_delivery_id) if s.current_delivery_id else None
                if deliv:
                    pdf_key = deliv.normalized_pdf_key or deliv.source_file_key
                    if pdf_key and storage.object_exists(storage.bucket_drafts, pdf_key):
                        pdf_bytes = storage.get_bytes(storage.bucket_drafts, pdf_key)

                sub = subs.get(s.submission_id) if s.submission_id else None
                assembly_inputs.append(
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
                        pdf_bytes=pdf_bytes,
                    )
                )

            def _report_progress(msg: str) -> None:
                if hasattr(task_self, "update_state"):
                    task_self.update_state(state="PROGRESS", meta={"progress_message": msg})

            output = assemble_issue_pdfs(
                publication_name=pub.name,
                issue_name=issue.name,
                issue_code=issue.issue_code,
                page_width_mm=float(issue.page_width_mm),
                page_height_mm=float(issue.page_height_mm),
                bleed_mm=float(issue.bleed_mm),
                toc_mode=issue.toc_mode,
                slots=assembly_inputs,
                inject_running_headers=inject_running_headers,
                progress_cb=_report_progress,
            )

            _report_progress("正在上传印刷交付包与电子阅读版至永久归档桶...")
            export_id = uuid.uuid4()
            code = safe_filename(issue.issue_code)

            cover_key: str | None = None
            if output.cover_print_pdf:
                cover_key = f"exports/{code}/{export_id}/00_Cover_Spread.pdf"
                storage.put_bytes(
                    storage.bucket_archive,
                    cover_key,
                    output.cover_print_pdf,
                    content_type="application/pdf",
                )

            inner_key = f"exports/{code}/{export_id}/01_Inner_Body.pdf"
            storage.put_bytes(
                storage.bucket_archive,
                inner_key,
                output.inner_print_pdf,
                content_type="application/pdf",
            )

            digital_key = f"exports/{code}/{export_id}/Digital_Reader_{code}.pdf"
            storage.put_bytes(
                storage.bucket_archive,
                digital_key,
                output.digital_reader_pdf,
                content_type="application/pdf",
            )

            export_rec = IssueExport(
                id=export_id,
                issue_id=issue.id,
                version_label=version_label,
                cover_print_pdf_key=cover_key,
                inner_print_pdf_key=inner_key,
                digital_reader_pdf_key=digital_key,
                toc_snapshot=output.toc_snapshot,
                created_by=created_by,
            )
            db.add(export_rec)
            await db.commit()

            logger.info("Assembled issue %s export %s successfully", issue.issue_code, export_id)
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
