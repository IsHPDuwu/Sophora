from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
import mimetypes
import re
import zipfile
from datetime import UTC, datetime, timedelta, timezone
from typing import Any, Literal
from urllib.parse import quote
from uuid import UUID, uuid4

import httpx
import jwt
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Request, UploadFile, status
from fastapi.responses import RedirectResponse, StreamingResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.config import get_settings
from app.core.database import get_db
from app.core.deps import PublicationContext, get_publication_context, require_pub_roles
from app.core.security import generate_magic_token
from app.core.storage import get_storage
from app.models.submissions import (
    OnlyOfficeHistory,
    Submission,
    SubmissionComment,
    SubmissionInvite,
    SubmissionVersion,
)
from app.models.users import Publication, User
from app.schemas.common import MessageResponse, PresignedDownloadResponse
from app.schemas.submissions import (
    AnnotatedDocxResponse,
    InviteCreateRequest,
    InviteResponse,
    InviteUpdateRequest,
    LockSubmissionRequest,
    OnlyOfficeConfigResponse,
    OnlyOfficeForceSaveResponse,
    OnlyOfficeHistoryDataResponse,
    OnlyOfficeHistoryItem,
    OnlyOfficeHistoryListResponse,
    OnlyOfficeHistoryPrevious,
    OnlyOfficeHistoryUser,
    PublicFinishRevisionRequest,
    PublicInviteInfoResponse,
    PublicSubmittedVersionInfo,
    StageDocxResponse,
    SubmissionCommentCreateRequest,
    SubmissionCommentResponse,
    SubmissionCreateRequest,
    SubmissionDetailResponse,
    SubmissionResponse,
    SubmissionUpdateRequest,
    SubmissionVersionCreateRequest,
    SubmissionVersionResponse,
    UnlockSubmissionRequest,
)
from app.services.doc_extractor import count_editorial_words, inspect_image_bytes, parse_docx_bytes
from app.services.docx_annotator import WordCommentInput, inject_comments_into_docx
from app.services.submission_service import (
    build_locked_asset_bundle,
    ingest_submission_files,
    safe_filename,
)
from app.workers.tasks_preflight import run_submission_preflight

router = APIRouter(tags=["submissions"])
logger = logging.getLogger(__name__)


def _invite_to_response(
    invite: SubmissionInvite,
    submission_title: str | None = None,
) -> InviteResponse:
    settings = get_settings()
    url = f"{settings.app_url.rstrip('/')}/submit/{invite.token}"
    return InviteResponse(
        id=invite.id,
        publication_id=invite.publication_id,
        token=invite.token,
        invite_url=url,
        invitee_name=invite.invitee_name,
        target_section=invite.target_section,
        submission_id=invite.submission_id,
        submission_title=submission_title,
        max_uses=invite.max_uses,
        used_count=invite.used_count,
        expires_at=invite.expires_at,
        created_by=invite.created_by,
        created_at=invite.created_at,
    )


async def _user_name_map(db: AsyncSession, user_ids: set[UUID]) -> dict[UUID, str]:
    if not user_ids:
        return {}
    rows = (
        await db.execute(select(User.id, User.display_name).where(User.id.in_(user_ids)))
    ).all()
    return {uid: name for uid, name in rows}


def _word_content_type(file_key: str | None) -> str | None:
    if not file_key:
        return None
    lower = file_key.lower()
    if lower.endswith(".docx"):
        return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    if lower.endswith(".doc"):
        return "application/msword"
    return None


def _build_source_word_url(source_file_key: str | None) -> str | None:
    ctype = _word_content_type(source_file_key)
    if not source_file_key or not ctype:
        return None
    storage = get_storage()
    ext = ".docx" if source_file_key.lower().endswith(".docx") else ".doc"
    return storage.presign_get(
        bucket=storage.bucket_drafts,
        key=source_file_key,
        expires_in=3600,
        download_filename=f"manuscript{ext}",
        response_content_type=ctype,
        inline=True,
    )


def _enrich_attachments_with_urls(
    raw_attachments: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    if not raw_attachments:
        return []
    storage = get_storage()
    enriched: list[dict[str, Any]] = []
    for att in raw_attachments:
        item = dict(att)
        file_key = item.get("file_key")
        filename = str(item.get("filename") or "image")
        if file_key:
            guessed_ct = mimetypes.guess_type(filename)[0]
            inline_ct = guessed_ct if guessed_ct and guessed_ct.startswith("image/") else None
            item["preview_url"] = storage.presign_get(
                bucket=storage.bucket_drafts,
                key=str(file_key),
                expires_in=3600,
                response_content_type=inline_ct,
            )
            item["download_url"] = storage.presign_get(
                bucket=storage.bucket_drafts,
                key=str(file_key),
                expires_in=3600,
                download_filename=safe_filename(filename),
            )
        enriched.append(item)
    return enriched


async def _serialize_submission_detail(
    db: AsyncSession, sub: Submission
) -> SubmissionDetailResponse:
    stmt = (
        select(SubmissionVersion)
        .options(selectinload(SubmissionVersion.comments))
        .where(SubmissionVersion.submission_id == sub.id)
        .order_by(SubmissionVersion.version_num.desc())
    )
    versions = (await db.execute(stmt)).scalars().all()

    uids: set[UUID] = set()
    if sub.assigned_editor_id:
        uids.add(sub.assigned_editor_id)
    for v in versions:
        if v.created_by:
            uids.add(v.created_by)
        for c in v.comments:
            uids.add(c.author_id)
    names = await _user_name_map(db, uids)

    v_resps = [
        SubmissionVersionResponse(
            id=v.id,
            submission_id=v.submission_id,
            version_num=v.version_num,
            source_file_key=v.source_file_key,
            source_file_url=_build_source_word_url(v.source_file_key),
            clean_markdown=v.clean_markdown,
            word_count=v.word_count,
            attachments_meta=_enrich_attachments_with_urls(v.attachments_meta),
            preflight_report=v.preflight_report,
            editor_notes=v.editor_notes,
            created_by=v.created_by,
            creator_name=names.get(v.created_by) if v.created_by else "外部作者",
            created_at=v.created_at,
            comments=[
                SubmissionCommentResponse(
                    id=c.id,
                    version_id=c.version_id,
                    paragraph_index=c.paragraph_index,
                    quote_text=c.quote_text,
                    comment=c.comment,
                    is_resolved=c.is_resolved,
                    author_id=c.author_id,
                    author_name=names.get(c.author_id),
                    created_at=c.created_at,
                )
                for c in v.comments
            ],
        )
        for v in versions
    ]
    latest = versions[0] if versions else None
    return SubmissionDetailResponse(
        id=sub.id,
        publication_id=sub.publication_id,
        title=sub.title,
        subtitle=sub.subtitle,
        author_name=sub.author_name,
        author_contact=sub.author_contact,
        author_user_id=sub.author_user_id,
        assigned_editor_id=sub.assigned_editor_id,
        assigned_editor_name=names.get(sub.assigned_editor_id) if sub.assigned_editor_id else None,
        status=sub.status,
        current_version_id=sub.current_version_id,
        latest_version_num=latest.version_num if latest else None,
        latest_word_count=latest.word_count if latest else None,
        asset_package_key=sub.asset_package_key,
        created_at=sub.created_at,
        versions=v_resps,
    )


# === Magic Upload Invites ===


async def _list_invites_impl(
    ctx: PublicationContext,
    db: AsyncSession,
    submission_id: UUID | None = None,
) -> list[InviteResponse]:
    stmt = select(SubmissionInvite).where(
        SubmissionInvite.publication_id == ctx.publication.id
    )
    if submission_id is not None:
        stmt = stmt.where(SubmissionInvite.submission_id == submission_id)
    stmt = stmt.order_by(SubmissionInvite.created_at.desc())
    invites = (await db.execute(stmt)).scalars().all()

    sub_ids = {i.submission_id for i in invites if i.submission_id}
    sub_titles: dict[UUID, str] = {}
    if sub_ids:
        rows = (
            await db.execute(
                select(Submission.id, Submission.title).where(Submission.id.in_(sub_ids))
            )
        ).all()
        sub_titles = {sid: stitle for sid, stitle in rows}

    return [
        _invite_to_response(i, sub_titles.get(i.submission_id) if i.submission_id else None)
        for i in invites
    ]


@router.get("/submission-invites", response_model=list[InviteResponse])
async def list_submission_invites(
    submission_id: UUID | None = Query(default=None),
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> list[InviteResponse]:
    return await _list_invites_impl(ctx, db, submission_id=submission_id)


@router.get("/submissions/invites", response_model=list[InviteResponse])
async def list_invites(
    submission_id: UUID | None = Query(default=None),
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> list[InviteResponse]:
    return await _list_invites_impl(ctx, db, submission_id=submission_id)


async def _create_invite_impl(
    body: InviteCreateRequest,
    ctx: PublicationContext,
    db: AsyncSession,
) -> InviteResponse:
    sub_title: str | None = None
    invitee_name = body.invitee_name.strip() if body.invitee_name else None
    if body.submission_id:
        sub = await db.get(Submission, body.submission_id)
        if not sub or sub.publication_id != ctx.publication.id:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="关联稿件不存在")
        sub_title = sub.title
        if not invitee_name and sub.author_name and sub.author_name != "待定作者":
            invitee_name = sub.author_name

    invite = SubmissionInvite(
        publication_id=ctx.publication.id,
        token=generate_magic_token(),
        invitee_name=invitee_name,
        target_section=body.target_section.strip() if body.target_section else None,
        submission_id=body.submission_id,
        max_uses=body.max_uses,
        used_count=0,
        expires_at=datetime.now(UTC) + timedelta(days=body.expires_in_days),
        created_by=ctx.user.id,
    )
    db.add(invite)
    await db.commit()
    await db.refresh(invite)
    return _invite_to_response(invite, sub_title)


@router.post("/submission-invites", response_model=InviteResponse, status_code=status.HTTP_201_CREATED)
async def create_submission_invite(
    body: InviteCreateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> InviteResponse:
    return await _create_invite_impl(body, ctx, db)


@router.post("/submissions/invites", response_model=InviteResponse, status_code=status.HTTP_201_CREATED)
async def create_invite(
    body: InviteCreateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> InviteResponse:
    return await _create_invite_impl(body, ctx, db)


async def _update_invite_impl(
    invite_id: UUID,
    body: InviteUpdateRequest,
    ctx: PublicationContext,
    db: AsyncSession,
) -> InviteResponse:
    invite = await db.get(SubmissionInvite, invite_id)
    if not invite or invite.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="约稿链接不存在")

    if body.max_uses is not None:
        if body.max_uses < invite.used_count:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"最大提交次数不能小于当前已用次数（{invite.used_count} 次）",
            )
        invite.max_uses = body.max_uses

    if body.expires_at is not None:
        exp = body.expires_at
        if exp.tzinfo is None:
            exp = exp.replace(tzinfo=UTC)
        invite.expires_at = exp

    if body.invitee_name is not None:
        invite.invitee_name = body.invitee_name.strip() or None

    if body.target_section is not None:
        invite.target_section = body.target_section.strip() or None

    await db.commit()
    await db.refresh(invite)

    sub_title: str | None = None
    if invite.submission_id:
        sub = await db.get(Submission, invite.submission_id)
        if sub:
            sub_title = sub.title

    return _invite_to_response(invite, sub_title)


@router.patch("/submission-invites/{invite_id}", response_model=InviteResponse)
async def update_submission_invite(
    invite_id: UUID,
    body: InviteUpdateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> InviteResponse:
    return await _update_invite_impl(invite_id, body, ctx, db)


@router.patch("/submissions/invites/{invite_id}", response_model=InviteResponse)
async def update_invite_compat(
    invite_id: UUID,
    body: InviteUpdateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> InviteResponse:
    return await _update_invite_impl(invite_id, body, ctx, db)


async def _delete_invite_impl(
    invite_id: UUID,
    ctx: PublicationContext,
    db: AsyncSession,
) -> MessageResponse:
    invite = await db.get(SubmissionInvite, invite_id)
    if not invite or invite.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="约稿链接不存在")
    await db.delete(invite)
    await db.commit()
    return MessageResponse(message="约稿链接已删除作废")


@router.delete("/submission-invites/{invite_id}", response_model=MessageResponse)
async def delete_submission_invite(
    invite_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    return await _delete_invite_impl(invite_id, ctx, db)


@router.delete("/submissions/invites/{invite_id}", response_model=MessageResponse)
async def revoke_invite(
    invite_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    return await _delete_invite_impl(invite_id, ctx, db)


# === Public Unauthenticated External Author Magic Upload Portal ===


DOCX_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
ALLOWED_DOCX_UPLOAD_MIMES = {
    "",
    DOCX_CONTENT_TYPE,
    "application/octet-stream",
    "application/zip",
    "application/x-zip-compressed",
}
MAX_DOCX_BYTES = 50 * 1024 * 1024


def _validate_docx_bytes(data: bytes) -> None:
    if not data:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="上传的 .docx 文件内容为空",
        )
    if len(data) > MAX_DOCX_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="单个 .docx 文稿文件不可超过 50MB",
        )
    try:
        with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
            names = set(zf.namelist())
            if "word/document.xml" not in names:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="文件内容不是有效的 Word (.docx) 文档，请使用 Microsoft Word / WPS 另存为 .docx 后重试",
                )
    except HTTPException:
        raise
    except Exception:  # noqa: BLE001
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="无法解析该 .docx 文件，请确认上传的是标准 .docx 格式文档（不支持旧版 .doc 或重命名文件）",
        ) from None


def _validate_docx_upload(filename: str | None, content_type: str | None, data: bytes) -> str:
    fname = (filename or "").strip()
    if not fname.lower().endswith(".docx"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="仅允许上传 .docx 格式的 Word 原稿（不支持 .doc / .md / 纯文本）",
        )
    norm_ct = (content_type or "").split(";", 1)[0].strip().lower()
    if norm_ct not in ALLOWED_DOCX_UPLOAD_MIMES:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"不支持的文件类型（{norm_ct}），请上传标准 .docx 文档",
        )
    _validate_docx_bytes(data)
    return safe_filename(fname)


async def _load_active_public_invite(
    db: AsyncSession,
    token: str,
    *,
    allow_exhausted_if_submitted: bool = False,
) -> SubmissionInvite:
    invite = (
        await db.execute(select(SubmissionInvite).where(SubmissionInvite.token == token))
    ).scalar_one_or_none()
    if not invite:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="约稿链接无效或已被撤销")
    if invite.expires_at < datetime.now(UTC):
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="该约稿链接已过期")
    if invite.used_count >= invite.max_uses and not (
        allow_exhausted_if_submitted and invite.submission_id is not None
    ):
        raise HTTPException(status_code=status.HTTP_410_GONE, detail="该约稿链接已达提交次数上限")
    return invite


async def _build_public_invite_info(db: AsyncSession, token: str) -> PublicInviteInfoResponse:
    invite = await _load_active_public_invite(db, token, allow_exhausted_if_submitted=True)

    pub = await db.get(Publication, invite.publication_id)
    existing_sub = (
        await db.get(Submission, invite.submission_id) if invite.submission_id else None
    )
    latest_ver_num: int | None = None
    revision_notes: list[str] = []
    latest_version_info: PublicSubmittedVersionInfo | None = None
    version_history: list[int] = []

    if existing_sub:
        versions = (
            await db.execute(
                select(SubmissionVersion)
                .options(selectinload(SubmissionVersion.comments))
                .where(SubmissionVersion.submission_id == existing_sub.id)
                .order_by(SubmissionVersion.version_num.desc())
            )
        ).scalars().all()
        version_history = [v.version_num for v in versions]
        latest_ver = versions[0] if versions else None
        if latest_ver:
            latest_ver_num = latest_ver.version_num
            for c in latest_ver.comments:
                if not c.is_resolved:
                    prefix = f"第 {c.paragraph_index} 段：" if c.paragraph_index else ""
                    revision_notes.append(f"{prefix}{c.comment}")
            latest_filename = (
                latest_ver.source_file_key.rsplit("/", 1)[-1]
                if latest_ver.source_file_key
                else None
            )
            latest_version_info = PublicSubmittedVersionInfo(
                version_num=latest_ver.version_num,
                filename=latest_filename,
                source_file_url=_build_source_word_url(latest_ver.source_file_key),
                word_count=latest_ver.word_count,
                editor_notes=latest_ver.editor_notes,
                created_at=latest_ver.created_at,
                attachments_meta=_enrich_attachments_with_urls(latest_ver.attachments_meta),
            )

    return PublicInviteInfoResponse(
        publication_name=pub.name if pub else "",
        publication_slug=pub.slug if pub else "",
        invitee_name=invite.invitee_name,
        target_section=invite.target_section,
        existing_submission_id=existing_sub.id if existing_sub else None,
        existing_title=existing_sub.title if existing_sub else None,
        existing_subtitle=existing_sub.subtitle if existing_sub else None,
        existing_author_name=(
            None
            if not existing_sub or existing_sub.author_name == "待定作者"
            else existing_sub.author_name
        ),
        existing_author_contact=existing_sub.author_contact if existing_sub else None,
        existing_status=existing_sub.status if existing_sub else None,
        existing_latest_version_num=latest_ver_num,
        existing_revision_notes=revision_notes,
        latest_version=latest_version_info,
        version_history=version_history,
        remaining_uses=max(0, invite.max_uses - invite.used_count),
        expires_at=invite.expires_at,
    )


@router.get("/public/submit/{token}", response_model=PublicInviteInfoResponse)
async def get_public_submit_info(
    token: str,
    db: AsyncSession = Depends(get_db),
) -> PublicInviteInfoResponse:
    return await _build_public_invite_info(db, token)


@router.get("/public/invites/{token}", response_model=PublicInviteInfoResponse)
async def get_public_invite_info(
    token: str,
    db: AsyncSession = Depends(get_db),
) -> PublicInviteInfoResponse:
    return await _build_public_invite_info(db, token)


@router.post("/public/submit/{token}/stage-docx", response_model=StageDocxResponse)
async def stage_public_docx(
    token: str,
    file: UploadFile = File(...),
    db: AsyncSession = Depends(get_db),
) -> StageDocxResponse:
    invite = await _load_active_public_invite(db, token)
    if invite.submission_id:
        existing_sub = await db.get(Submission, invite.submission_id)
        if existing_sub and existing_sub.status == "text_locked":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="该稿件已终审锁定定稿，无法再上传新版本",
            )

    raw_bytes = await file.read()
    clean_name = _validate_docx_upload(file.filename, file.content_type, raw_bytes)

    storage = get_storage()
    staged_key = f"staged/{token}/{uuid4().hex}.docx"
    storage.put_bytes(
        bucket=storage.bucket_cache,
        key=staged_key,
        data=raw_bytes,
        content_type=DOCX_CONTENT_TYPE,
    )
    preview_url = storage.presign_get(
        bucket=storage.bucket_cache,
        key=staged_key,
        expires_in=1800,
        download_filename="manuscript.docx",
        response_content_type=DOCX_CONTENT_TYPE,
        inline=True,
    )
    return StageDocxResponse(
        staged_file_key=staged_key,
        preview_url=preview_url,
        filename=clean_name,
        file_size=len(raw_bytes),
    )


@router.post("/public/invites/{token}/submit", response_model=SubmissionResponse)
async def public_magic_submit(
    token: str,
    title: str = Form(...),
    author_name: str = Form(...),
    subtitle: str | None = Form(default=None),
    author_contact: str | None = Form(default=None),
    editor_notes: str | None = Form(default=None),
    staged_file_key: str | None = Form(default=None),
    staged_filename: str | None = Form(default=None),
    manuscript_file: UploadFile | None = File(default=None),
    images: list[UploadFile] = File(default=[]),
    db: AsyncSession = Depends(get_db),
) -> SubmissionResponse:
    invite = await _load_active_public_invite(db, token)
    storage = get_storage()

    clean_title = title.strip()
    clean_author = author_name.strip()
    if not clean_title:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="请填写文章标题")
    if not clean_author:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="请填写作者署名")

    manuscript_bytes: bytes | None = None
    manuscript_fname: str | None = None
    verified_staged_key: str | None = None

    if staged_file_key and staged_file_key.strip():
        candidate_key = staged_file_key.strip()
        expected_prefix = f"staged/{token}/"
        if (
            not candidate_key.startswith(expected_prefix)
            or not candidate_key.lower().endswith(".docx")
            or ".." in candidate_key
        ):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="暂存原稿标识无效，请重新上传 .docx 文件",
            )
        if not storage.object_exists(storage.bucket_cache, candidate_key):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="暂存的 .docx 原稿已过期或不存在，请重新选择上传",
            )
        manuscript_bytes = storage.get_bytes(storage.bucket_cache, candidate_key)
        _validate_docx_bytes(manuscript_bytes)
        if staged_filename and staged_filename.strip().lower().endswith(".docx"):
            manuscript_fname = safe_filename(staged_filename)
        else:
            base = safe_filename(clean_title)
            manuscript_fname = base if base.lower().endswith(".docx") else f"{base}.docx"
        verified_staged_key = candidate_key
    elif manuscript_file and manuscript_file.filename:
        manuscript_bytes = await manuscript_file.read()
        manuscript_fname = _validate_docx_upload(
            manuscript_file.filename,
            manuscript_file.content_type,
            manuscript_bytes,
        )
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="请上传 .docx 格式的 Word 原稿后再提交（不再支持纯文本或 Markdown 提交）",
        )

    img_tuples: list[tuple[str, bytes, str]] = []
    for img in images:
        if img.filename:
            img_tuples.append(
                (img.filename, await img.read(), img.content_type or "application/octet-stream")
            )

    if invite.submission_id:
        sub = await db.get(Submission, invite.submission_id)
        if not sub:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="原投稿记录已不存在")
        if sub.status == "text_locked":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="该稿件已终审锁定定稿，无法再上传新版本",
            )
        max_ver = (
            await db.execute(
                select(SubmissionVersion.version_num)
                .where(SubmissionVersion.submission_id == sub.id)
                .order_by(SubmissionVersion.version_num.desc())
                .limit(1)
            )
        ).scalar_one_or_none() or 0
        next_ver = max_ver + 1
        sub.title = clean_title
        if subtitle is not None:
            sub.subtitle = subtitle.strip() or None
        sub.author_name = clean_author
        if author_contact is not None:
            sub.author_contact = author_contact.strip() or None
        sub.status = "submitted"
    else:
        sub = Submission(
            publication_id=invite.publication_id,
            title=clean_title,
            subtitle=(subtitle.strip() or None) if subtitle is not None else None,
            author_name=clean_author,
            author_contact=(author_contact.strip() or None) if author_contact is not None else None,
            author_user_id=None,
            assigned_editor_id=invite.created_by,
            status="submitted",
        )
        db.add(sub)
        await db.flush()
        invite.submission_id = sub.id
        next_ver = 1

    src_key, md_text, wc, att_meta = ingest_submission_files(
        submission_id=str(sub.id),
        version_num=next_ver,
        manuscript_bytes=manuscript_bytes,
        manuscript_filename=manuscript_fname,
        raw_markdown=None,
        image_files=img_tuples,
    )

    version = SubmissionVersion(
        submission_id=sub.id,
        version_num=next_ver,
        source_file_key=src_key,
        clean_markdown=md_text,
        word_count=wc,
        attachments_meta=att_meta,
        editor_notes=(editor_notes.strip() or None) if editor_notes else None,
        created_by=None,
    )
    db.add(version)
    await db.flush()
    sub.current_version_id = version.id
    invite.used_count += 1
    await db.commit()
    await db.refresh(sub)

    if verified_staged_key:
        storage.delete_object(storage.bucket_cache, verified_staged_key)

    run_submission_preflight.delay(str(version.id))

    return SubmissionResponse(
        id=sub.id,
        publication_id=sub.publication_id,
        title=sub.title,
        subtitle=sub.subtitle,
        author_name=sub.author_name,
        author_contact=sub.author_contact,
        author_user_id=sub.author_user_id,
        assigned_editor_id=sub.assigned_editor_id,
        status=sub.status,
        current_version_id=sub.current_version_id,
        latest_version_num=next_ver,
        latest_word_count=wc,
        asset_package_key=sub.asset_package_key,
        created_at=sub.created_at,
    )


# === Internal Editorial Submissions Management ===


@router.get("/submissions", response_model=list[SubmissionResponse])
async def list_submissions(
    status_filter: str | None = Query(default=None, alias="status"),
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> list[SubmissionResponse]:
    stmt = (
        select(Submission)
        .options(selectinload(Submission.versions))
        .where(Submission.publication_id == ctx.publication.id)
    )
    if status_filter:
        stmt = stmt.where(Submission.status == status_filter)
    stmt = stmt.order_by(Submission.created_at.desc())
    subs = (await db.execute(stmt)).scalars().all()

    editor_ids = {s.assigned_editor_id for s in subs if s.assigned_editor_id}
    names = await _user_name_map(db, editor_ids)

    out: list[SubmissionResponse] = []
    for s in subs:
        latest = s.versions[0] if s.versions else None
        out.append(
            SubmissionResponse(
                id=s.id,
                publication_id=s.publication_id,
                title=s.title,
                subtitle=s.subtitle,
                author_name=s.author_name,
                author_contact=s.author_contact,
                author_user_id=s.author_user_id,
                assigned_editor_id=s.assigned_editor_id,
                assigned_editor_name=names.get(s.assigned_editor_id)
                if s.assigned_editor_id
                else None,
                status=s.status,
                current_version_id=s.current_version_id,
                latest_version_num=latest.version_num if latest else None,
                latest_word_count=latest.word_count if latest else None,
                asset_package_key=s.asset_package_key,
                created_at=s.created_at,
            )
        )
    return out


@router.post("/submissions", response_model=SubmissionDetailResponse, status_code=status.HTTP_201_CREATED)
async def create_submission(
    body: SubmissionCreateRequest,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> SubmissionDetailResponse:
    is_draft = body.status == "draft"
    sub = Submission(
        publication_id=ctx.publication.id,
        title=body.title.strip(),
        subtitle=body.subtitle.strip() if body.subtitle else None,
        author_name=body.author_name.strip() or "待定作者",
        author_contact=body.author_contact.strip() if body.author_contact else None,
        author_user_id=None if is_draft else ctx.user.id,
        assigned_editor_id=ctx.user.id if ctx.has_any_role("chief_editor", "text_editor") else None,
        status="draft" if is_draft else "submitted",
    )
    db.add(sub)
    await db.flush()

    if not is_draft:
        wc = count_editorial_words(body.clean_markdown)
        version = SubmissionVersion(
            submission_id=sub.id,
            version_num=1,
            source_file_key=None,
            clean_markdown=body.clean_markdown,
            word_count=wc,
            attachments_meta=[],
            editor_notes=body.editor_notes,
            created_by=ctx.user.id,
        )
        db.add(version)
        await db.flush()
        sub.current_version_id = version.id
        await db.commit()
        run_submission_preflight.delay(str(version.id))
    else:
        await db.commit()

    return await _serialize_submission_detail(db, sub)


@router.post(
    "/submissions/upload",
    response_model=SubmissionDetailResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_submission_with_files(
    title: str = Form(...),
    author_name: str = Form(...),
    subtitle: str | None = Form(default=None),
    author_contact: str | None = Form(default=None),
    clean_markdown: str | None = Form(default=""),
    editor_notes: str | None = Form(default=None),
    manuscript_file: UploadFile | None = File(default=None),
    images: list[UploadFile] = File(default=[]),
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> SubmissionDetailResponse:
    sub = Submission(
        publication_id=ctx.publication.id,
        title=title,
        subtitle=subtitle,
        author_name=author_name,
        author_contact=author_contact,
        author_user_id=ctx.user.id,
        assigned_editor_id=ctx.user.id if ctx.has_any_role("chief_editor", "text_editor") else None,
        status="submitted",
    )
    db.add(sub)
    await db.flush()

    manuscript_bytes = await manuscript_file.read() if manuscript_file else None
    manuscript_fname = manuscript_file.filename if manuscript_file else None
    img_tuples: list[tuple[str, bytes, str]] = []
    for img in images:
        if img.filename:
            img_tuples.append(
                (img.filename, await img.read(), img.content_type or "application/octet-stream")
            )

    src_key, md_text, wc, att_meta = ingest_submission_files(
        submission_id=str(sub.id),
        version_num=1,
        manuscript_bytes=manuscript_bytes,
        manuscript_filename=manuscript_fname,
        raw_markdown=clean_markdown,
        image_files=img_tuples,
    )

    version = SubmissionVersion(
        submission_id=sub.id,
        version_num=1,
        source_file_key=src_key,
        clean_markdown=md_text,
        word_count=wc,
        attachments_meta=att_meta,
        editor_notes=editor_notes,
        created_by=ctx.user.id,
    )
    db.add(version)
    await db.flush()
    sub.current_version_id = version.id
    await db.commit()

    run_submission_preflight.delay(str(version.id))
    return await _serialize_submission_detail(db, sub)


@router.get("/submissions/{submission_id}", response_model=SubmissionDetailResponse)
async def get_submission(
    submission_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> SubmissionDetailResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    return await _serialize_submission_detail(db, sub)


@router.patch("/submissions/{submission_id}", response_model=SubmissionDetailResponse)
async def update_submission(
    submission_id: UUID,
    body: SubmissionUpdateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> SubmissionDetailResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    if sub.status == "text_locked" and not ctx.has_any_role("chief_editor"):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="已定稿锁定文稿不可篡改")

    if body.status == "text_locked":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="请调用终审定稿接口 /lock 以生成《排版素材包》",
        )

    for field in ("title", "subtitle", "author_name", "author_contact", "assigned_editor_id", "status"):
        val = getattr(body, field)
        if val is not None:
            setattr(sub, field, val)
    await db.commit()
    return await _serialize_submission_detail(db, sub)


@router.post("/submissions/{submission_id}/versions", response_model=SubmissionDetailResponse)
async def create_submission_version(
    submission_id: UUID,
    body: SubmissionVersionCreateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> SubmissionDetailResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    if sub.status == "text_locked":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="已定稿锁定文稿不可新增修订版")

    latest = (
        await db.execute(
            select(SubmissionVersion)
            .where(SubmissionVersion.submission_id == sub.id)
            .order_by(SubmissionVersion.version_num.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    next_ver = (latest.version_num + 1) if latest else 1

    attachments = (
        [a.model_dump() for a in body.attachments_meta]
        if body.attachments_meta is not None
        else (list(latest.attachments_meta) if latest else [])
    )
    version = SubmissionVersion(
        submission_id=sub.id,
        version_num=next_ver,
        source_file_key=latest.source_file_key if latest else None,
        clean_markdown=body.clean_markdown,
        word_count=count_editorial_words(body.clean_markdown),
        attachments_meta=attachments,
        editor_notes=body.editor_notes,
        created_by=ctx.user.id,
    )
    db.add(version)
    await db.flush()
    sub.current_version_id = version.id
    if sub.status == "submitted":
        sub.status = "under_review"
    await db.commit()

    run_submission_preflight.delay(str(version.id))
    return await _serialize_submission_detail(db, sub)


@router.post(
    "/submissions/{submission_id}/versions/{version_id}/attachments",
    response_model=SubmissionDetailResponse,
)
async def upload_submission_attachment(
    submission_id: UUID,
    version_id: UUID,
    caption: str = Form(default=""),
    file: UploadFile = File(...),
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> SubmissionDetailResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    if sub.status == "text_locked":
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="已定稿锁定，无法再上传附件")

    version = await db.get(SubmissionVersion, version_id)
    if not version or version.submission_id != sub.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="版本不存在")

    raw = await file.read()
    fname = safe_filename(file.filename or "image.jpg")
    file_key = f"submissions/{sub.id}/v{version.version_num}/att_{fname}"
    storage = get_storage()
    storage.put_bytes(
        storage.bucket_drafts, file_key, raw, file.content_type or "application/octet-stream"
    )
    meta = inspect_image_bytes(raw, fname)
    new_list = list(version.attachments_meta or [])
    new_list.append(
        {
            "filename": fname,
            "file_key": file_key,
            "width": meta["width"],
            "height": meta["height"],
            "mode": meta["mode"],
            "file_size": meta["file_size"],
            "caption": caption,
        }
    )
    version.attachments_meta = new_list
    await db.commit()

    run_submission_preflight.delay(str(version.id))
    return await _serialize_submission_detail(db, sub)


@router.post("/submissions/{submission_id}/versions/{version_id}/preflight", response_model=MessageResponse)
async def rerun_submission_preflight(
    submission_id: UUID,
    version_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    version = await db.get(SubmissionVersion, version_id)
    if not version or version.submission_id != sub.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="版本不存在")
    run_submission_preflight.delay(str(version.id))
    return MessageResponse(message="已重新触发文稿沙箱体检")


@router.post(
    "/submissions/{submission_id}/versions/{version_id}/comments",
    response_model=SubmissionCommentResponse,
    status_code=status.HTTP_201_CREATED,
)
async def add_submission_comment(
    submission_id: UUID,
    version_id: UUID,
    body: SubmissionCommentCreateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor", "proofreader")),
    db: AsyncSession = Depends(get_db),
) -> SubmissionCommentResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    version = await db.get(SubmissionVersion, version_id)
    if not version or version.submission_id != sub.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="版本不存在")

    c = SubmissionComment(
        version_id=version.id,
        paragraph_index=body.paragraph_index,
        quote_text=body.quote_text,
        comment=body.comment,
        author_id=ctx.user.id,
    )
    db.add(c)
    await db.commit()
    await db.refresh(c)
    return SubmissionCommentResponse(
        id=c.id,
        version_id=c.version_id,
        paragraph_index=c.paragraph_index,
        quote_text=c.quote_text,
        comment=c.comment,
        is_resolved=c.is_resolved,
        author_id=c.author_id,
        author_name=ctx.user.display_name,
        created_at=c.created_at,
    )


@router.patch("/submissions/comments/{comment_id}/toggle", response_model=SubmissionCommentResponse)
async def toggle_submission_comment(
    comment_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor", "text_editor")),
    db: AsyncSession = Depends(get_db),
) -> SubmissionCommentResponse:
    c = await db.get(SubmissionComment, comment_id)
    if not c:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="批注不存在")
    version = await db.get(SubmissionVersion, c.version_id)
    sub = await db.get(Submission, version.submission_id) if version else None
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权操作该批注")

    c.is_resolved = not c.is_resolved
    await db.commit()
    await db.refresh(c)
    author = await db.get(User, c.author_id)
    return SubmissionCommentResponse(
        id=c.id,
        version_id=c.version_id,
        paragraph_index=c.paragraph_index,
        quote_text=c.quote_text,
        comment=c.comment,
        is_resolved=c.is_resolved,
        author_id=c.author_id,
        author_name=author.display_name if author else None,
        created_at=c.created_at,
    )


@router.post("/submissions/{submission_id}/lock", response_model=SubmissionDetailResponse)
async def lock_submission_and_bundle(
    submission_id: UUID,
    body: LockSubmissionRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> SubmissionDetailResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    if not sub.current_version_id:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="稿件缺少可用版本")
    version = await db.get(SubmissionVersion, sub.current_version_id)
    if not version:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="当前文稿版本不存在")

    await build_locked_asset_bundle(db, sub, version, issue_code=body.issue_code)
    return await _serialize_submission_detail(db, sub)


@router.post("/submissions/{submission_id}/unlock", response_model=SubmissionDetailResponse)
async def unlock_submission(
    submission_id: UUID,
    body: UnlockSubmissionRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> SubmissionDetailResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    if sub.status != "text_locked":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="该稿件当前未处于终审定稿锁定状态",
        )

    sub.status = body.target_status
    sub.asset_package_key = None
    await db.commit()
    return await _serialize_submission_detail(db, sub)


@router.get("/submissions/{submission_id}/bundle-download", response_model=PresignedDownloadResponse)
async def download_submission_bundle(
    submission_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> PresignedDownloadResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    if not sub.asset_package_key:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="该稿件尚未终审定稿打包《排版素材包》",
        )
    storage = get_storage()
    fname = f"{safe_filename(sub.title)}_bundle.zip"
    url = storage.presign_get(
        bucket=storage.bucket_archive,
        key=sub.asset_package_key,
        download_filename=fname,
    )
    return PresignedDownloadResponse(download_url=url)


@router.get(
    "/submissions/{submission_id}/versions/{version_id}/source-download",
    response_model=PresignedDownloadResponse,
)
async def download_submission_source_file(
    submission_id: UUID,
    version_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> PresignedDownloadResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    version = await db.get(SubmissionVersion, version_id)
    if not version or version.submission_id != sub.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="版本不存在")
    if not version.source_file_key:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="当前版本无原始文稿文件")

    storage = get_storage()
    if not storage.object_exists(storage.bucket_drafts, version.source_file_key):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="原始文稿文件已不存在")

    lower_key = version.source_file_key.lower()
    if lower_key.endswith(".docx"):
        ext = ".docx"
        ctype = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    elif lower_key.endswith(".doc"):
        ext = ".doc"
        ctype = "application/msword"
    else:
        ext = f".{version.source_file_key.rsplit('.', 1)[-1]}" if "." in version.source_file_key else ""
        ctype = mimetypes.guess_type(version.source_file_key)[0] or "application/octet-stream"

    fname = f"{safe_filename(sub.title)}_v{version.version_num}{ext}"
    url = storage.presign_get(
        bucket=storage.bucket_drafts,
        key=version.source_file_key,
        expires_in=3600,
        download_filename=fname,
        response_content_type=ctype,
    )
    return PresignedDownloadResponse(download_url=url)


@router.get("/submissions/{submission_id}/versions/{version_id}/attachments-zip")
async def download_version_attachments_zip(
    submission_id: UUID,
    version_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> StreamingResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")
    version = await db.get(SubmissionVersion, version_id)
    if not version or version.submission_id != sub.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="版本不存在")

    attachments = version.attachments_meta or []
    if not attachments:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="当前版本暂无配图可打包")

    storage = get_storage()
    buf = io.BytesIO()
    used_names: set[str] = set()
    packed_count = 0

    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        for att in attachments:
            fkey = att.get("file_key")
            if not fkey or not storage.object_exists(storage.bucket_drafts, str(fkey)):
                continue
            fname = safe_filename(str(att.get("filename") or f"image_{packed_count + 1}.bin"))
            if fname in used_names:
                stem, dot, ext = fname.rpartition(".")
                if dot:
                    fname = f"{stem}_{packed_count + 1}.{ext}"
                else:
                    fname = f"{fname}_{packed_count + 1}"
            used_names.add(fname)
            zf.writestr(fname, storage.get_bytes(storage.bucket_drafts, str(fkey)))
            packed_count += 1

    if packed_count == 0:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="未找到可下载的原始配图文件")

    buf.seek(0)
    zip_name = f"{safe_filename(sub.title)}_v{version.version_num}_配图({packed_count}张).zip"
    ascii_fallback = f"v{version.version_num}_images_{packed_count}.zip"
    disposition = f'attachment; filename="{ascii_fallback}"; filename*=UTF-8\'\'{quote(zip_name)}'

    return StreamingResponse(
        buf,
        media_type="application/zip",
        headers={
            "Content-Disposition": disposition,
            "Cache-Control": "no-store",
        },
    )


@router.get(
    "/submissions/{submission_id}/versions/{version_id}/annotated-docx",
    response_model=AnnotatedDocxResponse,
)
async def get_annotated_docx(
    submission_id: UUID,
    version_id: UUID,
    download: bool = Query(default=False),
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> Any:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")

    version = (
        await db.execute(
            select(SubmissionVersion)
            .options(selectinload(SubmissionVersion.comments))
            .where(
                SubmissionVersion.id == version_id,
                SubmissionVersion.submission_id == sub.id,
            )
        )
    ).scalar_one_or_none()
    if not version:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="版本不存在")
    if not version.source_file_key or not version.source_file_key.lower().endswith(".docx"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="当前版本无 .docx 原稿，无法生成带批注 Word 文档",
        )

    storage = get_storage()
    if not storage.object_exists(storage.bucket_drafts, version.source_file_key):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="原始 .docx 文件不存在")

    comments = list(version.comments or [])
    author_ids = {c.author_id for c in comments}
    author_names = await _user_name_map(db, author_ids)

    fingerprint_payload = {
        "version_id": str(version.id),
        "source_key": version.source_file_key,
        "comments": [
            {
                "id": str(c.id),
                "p": c.paragraph_index,
                "q": c.quote_text,
                "c": c.comment,
                "r": c.is_resolved,
                "a": author_names.get(c.author_id, "编辑部"),
                "t": c.created_at.isoformat() if c.created_at else "",
            }
            for c in comments
        ],
    }
    digest = hashlib.sha256(
        json.dumps(fingerprint_payload, ensure_ascii=False, sort_keys=True).encode("utf-8")
    ).hexdigest()[:16]

    cache_key = f"annotated/{sub.id}/v{version.version_num}_{digest}.docx"
    if not storage.object_exists(storage.bucket_cache, cache_key):
        raw_docx = storage.get_bytes(storage.bucket_drafts, version.source_file_key)
        comment_inputs = [
            WordCommentInput(
                author_name=author_names.get(c.author_id) or "编辑部",
                comment_text=c.comment,
                created_at=c.created_at or datetime.now(UTC),
                paragraph_index=c.paragraph_index,
                quote_text=c.quote_text,
                is_resolved=c.is_resolved,
            )
            for c in comments
        ]
        try:
            annotated_bytes = inject_comments_into_docx(raw_docx, comment_inputs)
        except ValueError as exc:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc)) from exc
        storage.put_bytes(
            bucket=storage.bucket_cache,
            key=cache_key,
            data=annotated_bytes,
            content_type=DOCX_CONTENT_TYPE,
        )

    download_filename = f"{safe_filename(sub.title)}_v{version.version_num}_带批注.docx"
    preview_url = storage.presign_get(
        bucket=storage.bucket_cache,
        key=cache_key,
        expires_in=3600,
        download_filename="manuscript.docx",
        response_content_type=DOCX_CONTENT_TYPE,
        inline=True,
    )
    download_url = storage.presign_get(
        bucket=storage.bucket_cache,
        key=cache_key,
        expires_in=3600,
        download_filename=download_filename,
        response_content_type=DOCX_CONTENT_TYPE,
    )

    if download:
        return RedirectResponse(url=download_url, status_code=status.HTTP_302_FOUND)

    return AnnotatedDocxResponse(
        preview_url=preview_url,
        download_url=download_url,
        filename=download_filename,
        comments_count=len(comments),
        cache_key=cache_key,
    )


_CN_TZ = timezone(timedelta(hours=8))


def _format_onlyoffice_ts(dt: datetime | None) -> str:
    base = dt or datetime.now(UTC)
    if base.tzinfo is None:
        base = base.replace(tzinfo=UTC)
    return base.astimezone(_CN_TZ).strftime("%Y-%m-%d %H:%M:%S")


def _build_onlyoffice_history_artifact_url(
    submission_id: UUID,
    version_id: UUID,
    rev: int,
    kind: Literal["docx", "changes"],
) -> str:
    settings = get_settings()
    sig = jwt.encode(
        {
            "purpose": "onlyoffice_history_artifact",
            "sub_id": str(submission_id),
            "ver_id": str(version_id),
            "rev": rev,
            "kind": kind,
            "exp": datetime.now(UTC) + timedelta(hours=2),
        },
        settings.onlyoffice_jwt_secret,
        algorithm="HS256",
    )
    return (
        f"{settings.app_url.rstrip('/')}/api/v1/submissions/{submission_id}/versions/{version_id}"
        f"/onlyoffice-history/{rev}/artifact?kind={kind}&sig={quote(sig, safe='')}"
    )


async def _download_onlyoffice_asset(
    client: httpx.AsyncClient,
    raw_url: str,
    settings: Any,
) -> bytes | None:
    if not raw_url:
        return None
    pub_prefix = settings.onlyoffice_public_url.rstrip("/")
    int_prefix = settings.onlyoffice_internal_url.rstrip("/")
    candidate_urls: list[str] = []
    if raw_url.startswith(pub_prefix):
        candidate_urls.append(int_prefix + raw_url[len(pub_prefix):])
    else:
        rewritten = re.sub(r"^https?://[^/]+/onlyoffice/", int_prefix + "/", raw_url, count=1)
        if rewritten != raw_url:
            candidate_urls.append(rewritten)
    candidate_urls.append(raw_url)

    for candidate in candidate_urls:
        try:
            resp = await client.get(candidate)
            if resp.status_code == 200 and resp.content:
                return resp.content
        except Exception as exc:  # noqa: BLE001
            logger.warning("Failed fetching OnlyOffice asset from %s: %s", candidate, exc)
    return None


async def _resolve_onlyoffice_doc_state(
    db: AsyncSession,
    version: SubmissionVersion,
) -> tuple[Literal["docx", "doc"], str, str, int]:
    if not version.source_file_key:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="当前版本无 Word 原稿文件，无法启动 OnlyOffice 在线审校",
        )
    lower_key = version.source_file_key.lower()
    if lower_key.endswith(".docx"):
        file_type: Literal["docx", "doc"] = "docx"
    elif lower_key.endswith(".doc"):
        file_type = "doc"
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="当前版本不是 Word 文档（.docx / .doc），无法启动 OnlyOffice 在线审校",
        )

    storage = get_storage()
    try:
        head = storage.head_object(storage.bucket_drafts, version.source_file_key)
    except Exception:  # noqa: BLE001
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="原始 Word 文件在对象存储中不存在",
        ) from None

    raw_etag = re.sub(r"[^A-Za-z0-9]", "", str(head.get("ETag") or ""))[:16]
    if not raw_etag:
        raw_etag = hashlib.md5(version.source_file_key.encode("utf-8")).hexdigest()[:12]

    latest_hist = (
        await db.execute(
            select(OnlyOfficeHistory)
            .where(OnlyOfficeHistory.version_id == version.id)
            .order_by(OnlyOfficeHistory.rev.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    document_key = latest_hist.document_key if latest_hist else f"{version.id.hex[:12]}_{raw_etag}"
    latest_rev = latest_hist.rev if latest_hist else 0
    return file_type, document_key, raw_etag, latest_rev


async def _build_onlyoffice_config_response(
    db: AsyncSession,
    sub: Submission,
    version: SubmissionVersion,
    *,
    can_edit: bool,
    allow_comment: bool,
    user_id: str,
    user_name: str,
    theme: Literal["light", "dark"],
) -> OnlyOfficeConfigResponse:
    file_type, document_key, _, _ = await _resolve_onlyoffice_doc_state(db, version)
    settings = get_settings()
    effective_edit = can_edit and file_type == "docx"
    mode: Literal["edit", "view"] = "edit" if effective_edit else "view"

    file_sig = jwt.encode(
        {
            "purpose": "onlyoffice_file",
            "sub_id": str(sub.id),
            "ver_id": str(version.id),
            "exp": datetime.now(UTC) + timedelta(hours=2),
        },
        settings.onlyoffice_jwt_secret,
        algorithm="HS256",
    )
    # Serve via FastAPI proxy endpoint so OnlyOffice's outbox `Authorization: Bearer <jwt>`
    # header never clashes with MinIO AWS4 query-string authentication (400 InvalidRequest).
    doc_url = (
        f"{settings.app_url.rstrip('/')}/api/v1/submissions/{sub.id}/versions/{version.id}/onlyoffice-file"
        f"?sig={quote(file_sig, safe='')}"
    )
    callback_url = (
        f"{settings.app_url.rstrip('/')}/api/v1/submissions/{sub.id}/versions/{version.id}/onlyoffice-callback"
    )
    doc_title = f"{safe_filename(sub.title)}_v{version.version_num}.{file_type}"

    config: dict[str, Any] = {
        "documentType": "word",
        "width": "100%",
        "height": "100%",
        "document": {
            "fileType": file_type,
            "key": document_key,
            "title": doc_title,
            "url": doc_url,
            "permissions": {
                "edit": effective_edit,
                "review": effective_edit,
                "comment": allow_comment,
                "download": True,
                "print": True,
                "copy": True,
                "chat": False,
                "modifyFilter": effective_edit,
                "modifyContentControl": effective_edit,
            },
        },
        "editorConfig": {
            "mode": mode,
            "lang": "zh-CN",
            "callbackUrl": callback_url,
            "user": {
                "id": user_id,
                "name": user_name,
            },
            "customization": {
                "autosave": True,
                "forcesave": True,
                "compactHeader": True,
                "compactToolbar": True,
                "comments": True,
                "help": False,
                "hideRightMenu": False,
                "uiTheme": "theme-dark" if theme == "dark" else "theme-classic-light",
                "review": {
                    "showReviewChanges": True,
                    "trackChanges": effective_edit,
                    "reviewDisplay": "markup",
                },
            },
        },
    }

    signed_token = jwt.encode(config, settings.onlyoffice_jwt_secret, algorithm="HS256")
    config["token"] = signed_token

    return OnlyOfficeConfigResponse(
        document_server_url=settings.onlyoffice_public_url.rstrip("/"),
        config=config,
        mode=mode,
        document_key=document_key,
    )


async def _force_save_onlyoffice_version(
    db: AsyncSession,
    version: SubmissionVersion,
    *,
    wait_timeout_sec: float = 8.0,
) -> OnlyOfficeForceSaveResponse:
    _, document_key, prev_etag, prev_rev = await _resolve_onlyoffice_doc_state(db, version)
    settings = get_settings()

    cmd_payload: dict[str, Any] = {"c": "forcesave", "key": document_key}
    body_token = jwt.encode(cmd_payload, settings.onlyoffice_jwt_secret, algorithm="HS256")
    header_token = jwt.encode(
        {"payload": cmd_payload}, settings.onlyoffice_jwt_secret, algorithm="HS256"
    )
    cmd_url = f"{settings.onlyoffice_internal_url.rstrip('/')}/coauthoring/CommandService.ashx"

    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                cmd_url,
                json={**cmd_payload, "token": body_token},
                headers={"Authorization": f"Bearer {header_token}"},
            )
            resp.raise_for_status()
            data = resp.json()
    except Exception as exc:  # noqa: BLE001
        logger.warning("OnlyOffice CommandService forcesave request failed: %s", exc)
        return OnlyOfficeForceSaveResponse(
            ok=False,
            error_code=-1,
            synced=False,
            message=f"请求 OnlyOffice 强制保存失败：{exc}",
        )

    error_code = int(data.get("error", -1))
    if error_code == 4:
        return OnlyOfficeForceSaveResponse(
            ok=True,
            error_code=4,
            synced=True,
            message="文档当前无未保存修改",
        )
    if error_code == 1:
        return OnlyOfficeForceSaveResponse(
            ok=True,
            error_code=1,
            synced=True,
            message="当前无活跃在线编辑会话，将直接使用已存储文档",
        )
    if error_code != 0:
        logger.warning(
            "OnlyOffice forcesave returned error=%s for key=%s: %s", error_code, document_key, data
        )
        return OnlyOfficeForceSaveResponse(
            ok=False,
            error_code=error_code,
            synced=False,
            message=f"OnlyOffice 强制保存返回错误码 {error_code}",
        )

    # error_code == 0: OnlyOffice accepted forcesave and invokes onlyoffice-callback asynchronously.
    # Poll briefly until the callback finishes writing the new snapshot/ETag to MinIO & PostgreSQL.
    storage = get_storage()
    synced = False
    deadline = asyncio.get_running_loop().time() + wait_timeout_sec
    while asyncio.get_running_loop().time() < deadline:
        await asyncio.sleep(0.25)
        db.expire_all()
        cur_rev = (
            await db.execute(
                select(OnlyOfficeHistory.rev)
                .where(OnlyOfficeHistory.version_id == version.id)
                .order_by(OnlyOfficeHistory.rev.desc())
                .limit(1)
            )
        ).scalar_one_or_none() or 0
        if cur_rev > prev_rev:
            synced = True
            break
        try:
            head = storage.head_object(storage.bucket_drafts, version.source_file_key or "")
            cur_etag = re.sub(r"[^A-Za-z0-9]", "", str(head.get("ETag") or ""))[:16]
            if cur_etag and cur_etag != prev_etag:
                synced = True
                break
        except Exception:  # noqa: BLE001
            pass

    return OnlyOfficeForceSaveResponse(
        ok=True,
        error_code=0,
        synced=synced,
        message="已强制同步最新修改至对象存储" if synced else "已触发强制保存，正在完成落盘",
    )


@router.get(
    "/submissions/{submission_id}/versions/{version_id}/onlyoffice-config",
    response_model=OnlyOfficeConfigResponse,
)
async def get_onlyoffice_config(
    submission_id: UUID,
    version_id: UUID,
    theme: Literal["light", "dark"] = Query(default="light"),
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> OnlyOfficeConfigResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")

    version = await db.get(SubmissionVersion, version_id)
    if not version or version.submission_id != sub.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="版本不存在")

    can_edit = sub.status != "text_locked" and ctx.has_any_role("chief_editor", "text_editor")
    return await _build_onlyoffice_config_response(
        db,
        sub,
        version,
        can_edit=can_edit,
        allow_comment=True,
        user_id=str(ctx.user.id),
        user_name=ctx.user.display_name or ctx.user.username,
        theme=theme,
    )


@router.post(
    "/submissions/{submission_id}/versions/{version_id}/onlyoffice-forcesave",
    response_model=OnlyOfficeForceSaveResponse,
)
async def forcesave_onlyoffice_document(
    submission_id: UUID,
    version_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> OnlyOfficeForceSaveResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")

    version = await db.get(SubmissionVersion, version_id)
    if not version or version.submission_id != sub.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="版本不存在")

    return await _force_save_onlyoffice_version(db, version)


@router.get("/submissions/{submission_id}/versions/{version_id}/onlyoffice-file")
async def stream_onlyoffice_source_file(
    submission_id: UUID,
    version_id: UUID,
    request: Request,
    sig: str = Query(...),
    db: AsyncSession = Depends(get_db),
) -> StreamingResponse:
    settings = get_settings()
    try:
        sig_payload = jwt.decode(sig, settings.onlyoffice_jwt_secret, algorithms=["HS256"])
    except jwt.PyJWTError:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid or expired file signature") from None

    if (
        sig_payload.get("purpose") != "onlyoffice_file"
        or sig_payload.get("sub_id") != str(submission_id)
        or sig_payload.get("ver_id") != str(version_id)
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="File signature scope mismatch")

    auth_header = request.headers.get("Authorization") or ""
    if auth_header.lower().startswith("bearer "):
        outbox_token = auth_header[7:].strip()
        try:
            jwt.decode(outbox_token, settings.onlyoffice_jwt_secret, algorithms=["HS256"])
        except jwt.PyJWTError:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid OnlyOffice outbox JWT") from None

    sub = await db.get(Submission, submission_id)
    version = await db.get(SubmissionVersion, version_id)
    if not sub or not version or version.submission_id != sub.id or not version.source_file_key:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Word 原稿不存在")

    lower_key = version.source_file_key.lower()
    if lower_key.endswith(".docx"):
        ext = ".docx"
        ctype = DOCX_CONTENT_TYPE
    elif lower_key.endswith(".doc"):
        ext = ".doc"
        ctype = "application/msword"
    else:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="非 Word 原稿文件")

    storage = get_storage()
    if not storage.object_exists(storage.bucket_drafts, version.source_file_key):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="原始 Word 文件在对象存储中不存在")

    raw_bytes = storage.get_bytes(storage.bucket_drafts, version.source_file_key)
    fname = f"{safe_filename(sub.title)}_v{version.version_num}{ext}"
    ascii_fallback = f"manuscript_v{version.version_num}{ext}"
    disposition = f'inline; filename="{ascii_fallback}"; filename*=UTF-8\'\'{quote(fname)}'

    return StreamingResponse(
        io.BytesIO(raw_bytes),
        media_type=ctype,
        headers={
            "Content-Disposition": disposition,
            "Content-Length": str(len(raw_bytes)),
            "Cache-Control": "no-store",
        },
    )


@router.post("/submissions/{submission_id}/versions/{version_id}/onlyoffice-callback")
async def onlyoffice_save_callback(
    submission_id: UUID,
    version_id: UUID,
    request: Request,
    db: AsyncSession = Depends(get_db),
) -> dict[str, int]:
    settings = get_settings()
    try:
        body: dict[str, Any] = await request.json()
    except Exception:  # noqa: BLE001
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Invalid JSON callback") from None

    # Verify OnlyOffice JWT from Authorization header or request body
    auth_header = request.headers.get("Authorization") or ""
    raw_token = ""
    if auth_header.lower().startswith("bearer "):
        raw_token = auth_header[7:].strip()
    elif isinstance(body.get("token"), str):
        raw_token = body["token"].strip()

    if not raw_token:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Missing OnlyOffice JWT")

    try:
        decoded = jwt.decode(raw_token, settings.onlyoffice_jwt_secret, algorithms=["HS256"])
    except jwt.PyJWTError as exc:
        logger.warning("Invalid OnlyOffice callback JWT: %s", exc)
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid OnlyOffice JWT") from None

    payload = decoded.get("payload") if isinstance(decoded.get("payload"), dict) else decoded
    cb_status = int(payload.get("status", body.get("status", 0)))

    # status 2 = document ready for saving (MustSave), status 6 = ForceSave (Ctrl+S)
    if cb_status in (2, 6):
        file_url = str(payload.get("url") or body.get("url") or "").strip()
        if not file_url:
            return {"error": 0}

        sub = await db.get(Submission, submission_id)
        version = await db.get(SubmissionVersion, version_id)
        if not sub or not version or version.submission_id != sub.id:
            logger.warning("OnlyOffice callback target not found: sub=%s ver=%s", submission_id, version_id)
            return {"error": 0}
        if sub.status == "text_locked":
            logger.info("Ignoring OnlyOffice callback for text_locked submission %s", submission_id)
            return {"error": 0}
        if not version.source_file_key or not version.source_file_key.lower().endswith(".docx"):
            return {"error": 0}

        callback_key = str(payload.get("key") or body.get("key") or "").strip()
        changes_url = str(payload.get("changesurl") or body.get("changesurl") or "").strip()
        raw_history = payload.get("history") or body.get("history")
        server_version: str | None = None
        changes_list: list[dict[str, Any]] | None = None
        if isinstance(raw_history, dict):
            sv = str(raw_history.get("serverVersion") or "").strip()
            server_version = sv or None
            if isinstance(raw_history.get("changes"), list):
                changes_list = raw_history["changes"]

        async with httpx.AsyncClient(timeout=60.0, follow_redirects=True) as client:
            new_docx_bytes = await _download_onlyoffice_asset(client, file_url, settings)
            changes_zip_bytes = (
                await _download_onlyoffice_asset(client, changes_url, settings)
                if changes_url
                else None
            )

        if not new_docx_bytes:
            logger.error("Could not download saved .docx from OnlyOffice callback url=%s", file_url)
            return {"error": 1}

        try:
            _validate_docx_bytes(new_docx_bytes)
        except HTTPException as exc:
            logger.error("Invalid .docx bytes from OnlyOffice callback: %s", exc.detail)
            return {"error": 1}

        storage = get_storage()

        # Persist OnlyOffice native Version History snapshots & changes.zip
        existing_histories = (
            await db.execute(
                select(OnlyOfficeHistory)
                .where(OnlyOfficeHistory.version_id == version.id)
                .order_by(OnlyOfficeHistory.rev.asc())
            )
        ).scalars().all()
        history_rows = list(existing_histories)

        if not history_rows:
            # Capture pre-edit original .docx as rev=1 baseline before overwriting source_file_key
            try:
                orig_bytes = storage.get_bytes(storage.bucket_drafts, version.source_file_key)
            except Exception as exc:  # noqa: BLE001
                logger.warning("Failed reading baseline .docx before first save: %s", exc)
                orig_bytes = None

            if orig_bytes:
                base_docx_key = f"submissions/{sub.id}/versions/{version.id}/history/1/snapshot.docx"
                storage.put_bytes(
                    bucket=storage.bucket_drafts,
                    key=base_docx_key,
                    data=orig_bytes,
                    content_type=DOCX_CONTENT_TYPE,
                )
                base_author_id = f"author_{sub.id.hex[:8]}"
                base_author_name = sub.author_name or "原作者"
                if version.created_by:
                    creator = await db.get(User, version.created_by)
                    if creator:
                        base_author_id = str(creator.id)
                        base_author_name = creator.display_name or creator.username
                orig_md5 = hashlib.md5(orig_bytes).hexdigest()[:16]
                base_doc_key = callback_key or f"{version.id.hex[:12]}_{orig_md5}"
                base_row = OnlyOfficeHistory(
                    version_id=version.id,
                    rev=1,
                    previous_rev=None,
                    document_key=base_doc_key,
                    author_id=base_author_id,
                    author_name=base_author_name,
                    server_version=None,
                    changes_json=None,
                    docx_key=base_docx_key,
                    changes_zip_key=None,
                    created_at=version.created_at or datetime.now(UTC),
                )
                db.add(base_row)
                history_rows.append(base_row)

        next_rev = (history_rows[-1].rev + 1) if history_rows else 1
        previous_rev: int | None = None
        if history_rows:
            matched = next(
                (h.rev for h in reversed(history_rows) if callback_key and h.document_key == callback_key),
                None,
            )
            previous_rev = matched if matched is not None else history_rows[-1].rev

        # Resolve save author from history.changes[-1].user or callback users[0]
        save_author_id = "editor"
        save_author_name = "编辑部"
        if changes_list:
            last_change = changes_list[-1]
            if isinstance(last_change, dict) and isinstance(last_change.get("user"), dict):
                u_obj = last_change["user"]
                save_author_id = str(u_obj.get("id") or save_author_id)
                save_author_name = str(u_obj.get("name") or save_author_name)
        else:
            cb_users = payload.get("users") or body.get("users")
            if isinstance(cb_users, list) and cb_users:
                uid_str = str(cb_users[0])
                save_author_id = uid_str
                try:
                    u_rec = await db.get(User, UUID(uid_str))
                    if u_rec:
                        save_author_name = u_rec.display_name or u_rec.username
                except Exception:  # noqa: BLE001
                    pass

        snap_docx_key = f"submissions/{sub.id}/versions/{version.id}/history/{next_rev}/snapshot.docx"
        storage.put_bytes(
            bucket=storage.bucket_drafts,
            key=snap_docx_key,
            data=new_docx_bytes,
            content_type=DOCX_CONTENT_TYPE,
        )

        snap_changes_key: str | None = None
        if changes_zip_bytes:
            snap_changes_key = f"submissions/{sub.id}/versions/{version.id}/history/{next_rev}/changes.zip"
            storage.put_bytes(
                bucket=storage.bucket_drafts,
                key=snap_changes_key,
                data=changes_zip_bytes,
                content_type="application/zip",
            )

        new_md5 = hashlib.md5(new_docx_bytes).hexdigest()[:12]
        new_doc_key = f"{version.id.hex[:12]}_r{next_rev}_{new_md5}"
        db.add(
            OnlyOfficeHistory(
                version_id=version.id,
                rev=next_rev,
                previous_rev=previous_rev,
                document_key=new_doc_key,
                author_id=save_author_id,
                author_name=save_author_name,
                server_version=server_version,
                changes_json=changes_list,
                docx_key=snap_docx_key,
                changes_zip_key=snap_changes_key,
                created_at=datetime.now(UTC),
            )
        )

        storage.put_bytes(
            bucket=storage.bucket_drafts,
            key=version.source_file_key,
            data=new_docx_bytes,
            content_type=DOCX_CONTENT_TYPE,
        )

        # Re-extract clean_markdown & word_count so locked asset bundles stay 100% in sync with Word
        try:
            parsed_md, _ = parse_docx_bytes(new_docx_bytes)
            version.clean_markdown = parsed_md
            version.word_count = count_editorial_words(parsed_md)
        except Exception as exc:  # noqa: BLE001
            logger.warning("Failed re-extracting markdown after OnlyOffice save: %s", exc)

        await db.commit()
        logger.info(
            "OnlyOffice saved sub=%s v%s rev=%s (status=%s, changes=%s, words=%s, bytes=%s)",
            sub.id,
            version.version_num,
            next_rev,
            cb_status,
            bool(snap_changes_key),
            version.word_count,
            len(new_docx_bytes),
        )

    return {"error": 0}


@router.get(
    "/submissions/{submission_id}/versions/{version_id}/onlyoffice-history",
    response_model=OnlyOfficeHistoryListResponse,
    response_model_exclude_none=True,
)
async def get_onlyoffice_history(
    submission_id: UUID,
    version_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> OnlyOfficeHistoryListResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")

    version = await db.get(SubmissionVersion, version_id)
    if not version or version.submission_id != sub.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="版本不存在")
    if not version.source_file_key:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="当前版本无 Word 原稿")

    rows = (
        await db.execute(
            select(OnlyOfficeHistory)
            .where(OnlyOfficeHistory.version_id == version.id)
            .order_by(OnlyOfficeHistory.rev.asc())
        )
    ).scalars().all()

    if not rows:
        storage = get_storage()
        raw_etag = ""
        try:
            head = storage.head_object(storage.bucket_drafts, version.source_file_key)
            raw_etag = re.sub(r"[^A-Za-z0-9]", "", str(head.get("ETag") or ""))[:16]
        except Exception:  # noqa: BLE001
            pass
        if not raw_etag:
            raw_etag = hashlib.md5(version.source_file_key.encode("utf-8")).hexdigest()[:12]
        base_key = f"{version.id.hex[:12]}_{raw_etag}"

        author_id = f"author_{sub.id.hex[:8]}"
        author_name = sub.author_name or "原作者"
        if version.created_by:
            creator = await db.get(User, version.created_by)
            if creator:
                author_id = str(creator.id)
                author_name = creator.display_name or creator.username

        return OnlyOfficeHistoryListResponse(
            currentVersion=1,
            history=[
                OnlyOfficeHistoryItem(
                    created=_format_onlyoffice_ts(version.created_at),
                    key=base_key,
                    user=OnlyOfficeHistoryUser(id=author_id, name=author_name),
                    version=1,
                )
            ],
        )

    items: list[OnlyOfficeHistoryItem] = []
    for row in rows:
        items.append(
            OnlyOfficeHistoryItem(
                created=_format_onlyoffice_ts(row.created_at),
                key=row.document_key,
                user=OnlyOfficeHistoryUser(
                    id=row.author_id or "editor",
                    name=row.author_name or "编辑部",
                ),
                version=row.rev,
                serverVersion=row.server_version,
                changes=row.changes_json if row.changes_json else None,
            )
        )

    return OnlyOfficeHistoryListResponse(
        currentVersion=rows[-1].rev,
        history=items,
    )


@router.get(
    "/submissions/{submission_id}/versions/{version_id}/onlyoffice-history/{rev}",
    response_model=OnlyOfficeHistoryDataResponse,
    response_model_exclude_none=True,
)
async def get_onlyoffice_history_data(
    submission_id: UUID,
    version_id: UUID,
    rev: int,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> OnlyOfficeHistoryDataResponse:
    sub = await db.get(Submission, submission_id)
    if not sub or sub.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件不存在")

    version = await db.get(SubmissionVersion, version_id)
    if not version or version.submission_id != sub.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="版本不存在")
    if not version.source_file_key:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="当前版本无 Word 原稿")

    file_type = "doc" if version.source_file_key.lower().endswith(".doc") else "docx"
    settings = get_settings()

    rows = (
        await db.execute(
            select(OnlyOfficeHistory)
            .where(OnlyOfficeHistory.version_id == version.id)
            .order_by(OnlyOfficeHistory.rev.asc())
        )
    ).scalars().all()

    if not rows:
        if rev != 1:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="历史修订不存在")
        storage = get_storage()
        raw_etag = ""
        try:
            head = storage.head_object(storage.bucket_drafts, version.source_file_key)
            raw_etag = re.sub(r"[^A-Za-z0-9]", "", str(head.get("ETag") or ""))[:16]
        except Exception:  # noqa: BLE001
            pass
        if not raw_etag:
            raw_etag = hashlib.md5(version.source_file_key.encode("utf-8")).hexdigest()[:12]
        base_key = f"{version.id.hex[:12]}_{raw_etag}"
        url = _build_onlyoffice_history_artifact_url(sub.id, version.id, 1, "docx")
        sign_payload: dict[str, Any] = {
            "fileType": file_type,
            "key": base_key,
            "url": url,
            "version": 1,
        }
        token = jwt.encode(sign_payload, settings.onlyoffice_jwt_secret, algorithm="HS256")
        return OnlyOfficeHistoryDataResponse(**sign_payload, token=token)

    by_rev = {r.rev: r for r in rows}
    target = by_rev.get(rev)
    if not target:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="历史修订不存在")

    doc_url = _build_onlyoffice_history_artifact_url(sub.id, version.id, target.rev, "docx")
    sign_payload = {
        "fileType": file_type,
        "key": target.document_key,
        "url": doc_url,
        "version": target.rev,
    }

    prev_rev_num = target.previous_rev if target.previous_rev is not None else (target.rev - 1)
    prev_row = by_rev.get(prev_rev_num) if prev_rev_num >= 1 else None
    if target.changes_zip_key and prev_row:
        prev_url = _build_onlyoffice_history_artifact_url(sub.id, version.id, prev_row.rev, "docx")
        changes_url = _build_onlyoffice_history_artifact_url(sub.id, version.id, target.rev, "changes")
        sign_payload["changesUrl"] = changes_url
        sign_payload["previous"] = {
            "fileType": file_type,
            "key": prev_row.document_key,
            "url": prev_url,
        }

    token = jwt.encode(sign_payload, settings.onlyoffice_jwt_secret, algorithm="HS256")
    return OnlyOfficeHistoryDataResponse(
        fileType=sign_payload["fileType"],
        key=sign_payload["key"],
        url=sign_payload["url"],
        version=sign_payload["version"],
        changesUrl=sign_payload.get("changesUrl"),
        previous=(
            OnlyOfficeHistoryPrevious(**sign_payload["previous"])
            if "previous" in sign_payload
            else None
        ),
        token=token,
    )


@router.get("/submissions/{submission_id}/versions/{version_id}/onlyoffice-history/{rev}/artifact")
async def stream_onlyoffice_history_artifact(
    submission_id: UUID,
    version_id: UUID,
    rev: int,
    request: Request,
    kind: Literal["docx", "changes"] = Query(default="docx"),
    sig: str = Query(...),
    db: AsyncSession = Depends(get_db),
) -> StreamingResponse:
    settings = get_settings()
    try:
        sig_payload = jwt.decode(sig, settings.onlyoffice_jwt_secret, algorithms=["HS256"])
    except jwt.PyJWTError:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN, detail="Invalid or expired artifact signature"
        ) from None

    if (
        sig_payload.get("purpose") != "onlyoffice_history_artifact"
        or sig_payload.get("sub_id") != str(submission_id)
        or sig_payload.get("ver_id") != str(version_id)
        or int(sig_payload.get("rev", -1)) != rev
        or sig_payload.get("kind") != kind
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Artifact signature scope mismatch")

    auth_header = request.headers.get("Authorization") or ""
    if auth_header.lower().startswith("bearer "):
        outbox_token = auth_header[7:].strip()
        try:
            jwt.decode(outbox_token, settings.onlyoffice_jwt_secret, algorithms=["HS256"])
        except jwt.PyJWTError:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN, detail="Invalid OnlyOffice outbox JWT"
            ) from None

    sub = await db.get(Submission, submission_id)
    version = await db.get(SubmissionVersion, version_id)
    if not sub or not version or version.submission_id != sub.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件版本不存在")

    hist_row = (
        await db.execute(
            select(OnlyOfficeHistory).where(
                OnlyOfficeHistory.version_id == version.id,
                OnlyOfficeHistory.rev == rev,
            )
        )
    ).scalar_one_or_none()

    storage = get_storage()
    if kind == "changes":
        if not hist_row or not hist_row.changes_zip_key:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="变更包 changes.zip 不存在")
        object_key = hist_row.changes_zip_key
        ctype = "application/zip"
        filename = f"changes_r{rev}.zip"
    else:
        if hist_row:
            object_key = hist_row.docx_key
        elif rev == 1 and version.source_file_key:
            object_key = version.source_file_key
        else:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="历史快照文件不存在")
        is_doc = object_key.lower().endswith(".doc")
        ctype = "application/msword" if is_doc else DOCX_CONTENT_TYPE
        filename = f"snapshot_r{rev}.{'doc' if is_doc else 'docx'}"

    if not storage.object_exists(storage.bucket_drafts, object_key):
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="对象存储中未找到该历史文件")

    raw_bytes = storage.get_bytes(storage.bucket_drafts, object_key)
    return StreamingResponse(
        io.BytesIO(raw_bytes),
        media_type=ctype,
        headers={
            "Content-Disposition": f'inline; filename="{filename}"',
            "Content-Length": str(len(raw_bytes)),
            "Cache-Control": "no-store",
        },
    )


# === Public Author Token-Authenticated OnlyOffice Portal ===


async def _load_public_onlyoffice_target(
    db: AsyncSession,
    token: str,
) -> tuple[SubmissionInvite, Submission, SubmissionVersion]:
    invite = await _load_active_public_invite(db, token, allow_exhausted_if_submitted=True)
    if not invite.submission_id:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="该约稿链接尚未提交稿件，请先上传 .docx 原稿",
        )
    sub = await db.get(Submission, invite.submission_id)
    if not sub:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="关联稿件不存在")

    latest_ver = (
        await db.execute(
            select(SubmissionVersion)
            .where(SubmissionVersion.submission_id == sub.id)
            .order_by(SubmissionVersion.version_num.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    if not latest_ver or not latest_ver.source_file_key:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="当前稿件暂无已提交的 Word 原稿",
        )
    return invite, sub, latest_ver


@router.get(
    "/public/submit/{token}/onlyoffice-config",
    response_model=OnlyOfficeConfigResponse,
)
async def get_public_onlyoffice_config(
    token: str,
    theme: Literal["light", "dark"] = Query(default="light"),
    db: AsyncSession = Depends(get_db),
) -> OnlyOfficeConfigResponse:
    invite, sub, latest_ver = await _load_public_onlyoffice_target(db, token)
    # Strictly gate editing to "revision_needed" only; all review/locked states are read-only view
    can_edit = sub.status == "revision_needed"
    author_name = (
        sub.author_name
        if sub.author_name and sub.author_name != "待定作者"
        else (invite.invitee_name or "外部作者")
    )
    return await _build_onlyoffice_config_response(
        db,
        sub,
        latest_ver,
        can_edit=can_edit,
        allow_comment=can_edit,
        user_id=f"author_{sub.id.hex[:8]}",
        user_name=author_name,
        theme=theme,
    )


@router.post(
    "/public/submit/{token}/onlyoffice-forcesave",
    response_model=OnlyOfficeForceSaveResponse,
)
async def public_forcesave_onlyoffice_document(
    token: str,
    db: AsyncSession = Depends(get_db),
) -> OnlyOfficeForceSaveResponse:
    _, _, latest_ver = await _load_public_onlyoffice_target(db, token)
    return await _force_save_onlyoffice_version(db, latest_ver)


@router.post(
    "/public/submit/{token}/finish-revision",
    response_model=SubmissionResponse,
)
async def public_finish_revision(
    token: str,
    body: PublicFinishRevisionRequest | None = None,
    db: AsyncSession = Depends(get_db),
) -> SubmissionResponse:
    invite, sub, curr_ver = await _load_public_onlyoffice_target(db, token)
    if sub.status != "revision_needed":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="当前稿件未处于退修状态，无需重复提交退修",
        )

    sub_id = sub.id
    curr_ver_id = curr_ver.id

    # 1. Force OnlyOffice to flush any unsaved in-memory edits to MinIO via onlyoffice-callback
    fs_res = await _force_save_onlyoffice_version(db, curr_ver, wait_timeout_sec=8.0)
    if not fs_res.ok:
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail=f"同步在线编辑内容失败，请先在文档中按 Ctrl+S 保存后重试（{fs_res.message}）",
        )

    # 2. Reload latest persisted .docx bytes from MinIO after forcesave callback
    db.expire_all()
    sub = await db.get(Submission, sub_id)
    curr_ver = await db.get(SubmissionVersion, curr_ver_id)
    invite = (
        await db.execute(select(SubmissionInvite).where(SubmissionInvite.token == token))
    ).scalar_one()
    if not sub or not curr_ver or not curr_ver.source_file_key:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="稿件原稿不存在")

    storage = get_storage()
    latest_docx_bytes = storage.get_bytes(storage.bucket_drafts, curr_ver.source_file_key)
    _validate_docx_bytes(latest_docx_bytes)

    # 3. Freeze current saved .docx as a brand-new SubmissionVersion (v{n+1})
    next_ver_num = curr_ver.version_num + 1
    orig_fname = curr_ver.source_file_key.rsplit("/", 1)[-1]
    if not orig_fname.lower().endswith(".docx"):
        orig_fname = f"{safe_filename(sub.title)}.docx"
    new_source_key = f"submissions/{sub.id}/v{next_ver_num}/{orig_fname}"
    storage.put_bytes(
        bucket=storage.bucket_drafts,
        key=new_source_key,
        data=latest_docx_bytes,
        content_type=DOCX_CONTENT_TYPE,
    )

    parsed_md, _ = parse_docx_bytes(latest_docx_bytes)
    word_count = count_editorial_words(parsed_md)
    notes_text = (body.editor_notes or "").strip() if body else ""

    new_ver = SubmissionVersion(
        submission_id=sub.id,
        version_num=next_ver_num,
        source_file_key=new_source_key,
        clean_markdown=parsed_md,
        word_count=word_count,
        attachments_meta=list(curr_ver.attachments_meta or []),
        editor_notes=notes_text or "作者在线完成退修提交",
        created_by=None,
    )
    db.add(new_ver)
    await db.flush()

    # 4. Lock author editing by transitioning status back to "under_review" (待复审)
    sub.current_version_id = new_ver.id
    sub.status = "under_review"
    if invite.used_count < invite.max_uses:
        invite.used_count += 1
    await db.commit()
    await db.refresh(sub)

    run_submission_preflight.delay(str(new_ver.id))

    return SubmissionResponse(
        id=sub.id,
        publication_id=sub.publication_id,
        title=sub.title,
        subtitle=sub.subtitle,
        author_name=sub.author_name,
        author_contact=sub.author_contact,
        author_user_id=sub.author_user_id,
        assigned_editor_id=sub.assigned_editor_id,
        assigned_editor_name=None,
        status=sub.status,
        current_version_id=sub.current_version_id,
        latest_version_num=new_ver.version_num,
        latest_word_count=new_ver.word_count,
        asset_package_key=sub.asset_package_key,
        created_at=sub.created_at,
    )
