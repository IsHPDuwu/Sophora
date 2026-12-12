from __future__ import annotations

import asyncio
import logging
from uuid import UUID

from app.core.database import create_worker_session_factory
from app.core.storage import get_storage
from app.models.issues import Issue, IssueSlot, SlotDelivery
from app.models.submissions import Submission, SubmissionVersion
from app.models.users import Publication
from app.services.doc_extractor import build_doc_preflight_target
from app.services.pdf_extractor import extract_pdf_metadata_and_thumbnails
from app.services.preflight_service import run_profile_on_target
from app.workers.celery_app import celery_app

logger = logging.getLogger(__name__)


async def _process_delivery_preflight(delivery_id: UUID) -> dict:
    engine, session_factory = create_worker_session_factory()
    try:
        async with session_factory() as db:
            delivery = await db.get(SlotDelivery, delivery_id)
            if not delivery:
                return {"ok": False, "error": "Delivery not found"}

            slot = await db.get(IssueSlot, delivery.slot_id)
            if not slot:
                return {"ok": False, "error": "Slot not found"}

            issue = await db.get(Issue, slot.issue_id)
            pub = await db.get(Publication, issue.publication_id) if issue else None

            storage = get_storage()
            pdf_key = delivery.normalized_pdf_key or delivery.source_file_key
            pdf_bytes = storage.get_bytes(storage.bucket_drafts, pdf_key)

            target, thumbnails_meta = extract_pdf_metadata_and_thumbnails(
                pdf_bytes=pdf_bytes,
                delivery_id=str(delivery.id),
                upload_thumbnails=True,
            )

            context = {
                "publication_name": pub.name if pub else "",
                "issue_name": issue.name if issue else "",
                "issue_code": issue.issue_code if issue else "",
                "section_name": slot.section_name,
                "slot_type": slot.slot_type,
                "cover_position": slot.cover_position,
                "delivery_structure_mode": slot.delivery_structure_mode,
                "expected_pages": slot.expected_pages,
                "page_width_mm": float(issue.page_width_mm) if issue else 210.0,
                "page_height_mm": float(issue.page_height_mm) if issue else 297.0,
                "bleed_mm": float(issue.bleed_mm) if issue else 3.0,
                "spine_width_mm": float(issue.spine_width_mm) if issue else 0.0,
            }

            findings, passed = await run_profile_on_target(
                db=db,
                target_type="pdf",
                target=target,
                base_context=context,
                profile_id=slot.preflight_profile_id,
                slot_type=slot.slot_type,
            )

            delivery.geometry_meta = target
            delivery.thumbnails_meta = thumbnails_meta
            delivery.preflight_report = findings
            delivery.preflight_passed = passed
            if not delivery.normalized_pdf_key:
                delivery.normalized_pdf_key = pdf_key

            # Update slot status based on preflight result (only if still latest delivery)
            if slot.current_delivery_id == delivery.id:
                slot.status = "in_proofreading" if passed else "preflight_failed"

            await db.commit()
            logger.info(
                "Delivery %s preflight complete: passed=%s, findings=%d",
                delivery_id,
                passed,
                len(findings),
            )
            return {"ok": True, "passed": passed, "findings_count": len(findings)}
    except Exception as exc:  # noqa: BLE001
        logger.exception("Error during delivery preflight %s", delivery_id)
        try:
            async with session_factory() as db:
                delivery = await db.get(SlotDelivery, delivery_id)
                if delivery:
                    delivery.preflight_passed = False
                    delivery.preflight_report = [
                        {
                            "rule_code": "system_extractor",
                            "rule_name": "PDF 解析与沙箱调度",
                            "level": "ERROR",
                            "page": None,
                            "location": "系统引擎",
                            "bbox": None,
                            "message": f"文件解析或预检异常：{exc}",
                            "suggestion": "请确认上传的是标准未加密 PDF 文件后重试。",
                        }
                    ]
                    slot = await db.get(IssueSlot, delivery.slot_id)
                    if slot and slot.current_delivery_id == delivery.id:
                        slot.status = "preflight_failed"
                    await db.commit()
        except Exception:  # noqa: BLE001
            pass
        return {"ok": False, "error": str(exc)}
    finally:
        await engine.dispose()


async def _process_submission_preflight(version_id: UUID) -> dict:
    engine, session_factory = create_worker_session_factory()
    try:
        async with session_factory() as db:
            version = await db.get(SubmissionVersion, version_id)
            if not version:
                return {"ok": False, "error": "Version not found"}

            submission = await db.get(Submission, version.submission_id)
            pub = await db.get(Publication, submission.publication_id) if submission else None

            target = build_doc_preflight_target(
                clean_markdown=version.clean_markdown,
                attachments_meta=version.attachments_meta or [],
                filename=(version.source_file_key or "submission.md").rsplit("/", 1)[-1],
            )
            context = {
                "publication_name": pub.name if pub else "",
                "submission_title": submission.title if submission else "",
            }

            findings, passed = await run_profile_on_target(
                db=db,
                target_type="doc",
                target=target,
                base_context=context,
                profile_id=None,
            )

            version.preflight_report = findings
            await db.commit()
            return {"ok": True, "passed": passed, "findings_count": len(findings)}
    finally:
        await engine.dispose()


@celery_app.task(name="app.workers.tasks_preflight.run_delivery_preflight")
def run_delivery_preflight(delivery_id: str) -> dict:
    return asyncio.run(_process_delivery_preflight(UUID(delivery_id)))


@celery_app.task(name="app.workers.tasks_preflight.run_submission_preflight")
def run_submission_preflight(version_id: str) -> dict:
    return asyncio.run(_process_submission_preflight(UUID(version_id)))
