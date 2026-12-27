from __future__ import annotations

import asyncio
import re
import uuid
from uuid import UUID

from botocore.exceptions import ClientError
from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import PublicationContext, get_publication_context, require_pub_roles
from app.core.storage import get_storage
from app.models.assets import PublicAsset
from app.models.users import User
from app.schemas.assets import (
    AssetCreateRequest,
    AssetResponse,
    AssetUploadInitRequest,
    AssetUploadInitResponse,
)
from app.schemas.common import MessageResponse, PresignedDownloadResponse

router = APIRouter(prefix="/assets", tags=["assets"])


def _safe_filename(name: str, fallback: str = "file.bin") -> str:
    base = name.strip().replace("\\", "/").rsplit("/", 1)[-1]
    cleaned = re.sub(r"[^\w.\-\u4e00-\u9fff]+", "_", base)
    cleaned = re.sub(r"\.{2,}", ".", cleaned).strip("._")
    return cleaned[:160] or fallback


def _validate_asset_file_key(file_key: str, category: str, asset_id: UUID) -> None:
    expected_prefix = f"assets/{category}/{asset_id}/"
    if not file_key.startswith(expected_prefix):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="非法的资产对象存储路径，请使用 upload-init 返回的 file_key",
        )
    tail = file_key[len(expected_prefix) :]
    if (
        not tail
        or "/" in tail
        or "\\" in tail
        or ".." in tail
        or any(ord(ch) < 32 for ch in tail)
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="资产文件名包含非法路径或控制字符",
        )


@router.get("", response_model=list[AssetResponse])
async def list_assets(
    category: str | None = Query(default=None),
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> list[AssetResponse]:
    stmt = (
        select(PublicAsset, User.display_name)
        .outerjoin(User, User.id == PublicAsset.uploaded_by)
        .where(
            or_(
                PublicAsset.publication_id.is_(None),
                PublicAsset.publication_id == ctx.publication.id,
            )
        )
    )
    if category:
        stmt = stmt.where(PublicAsset.category == category)
    stmt = stmt.order_by(PublicAsset.updated_at.desc())
    rows = (await db.execute(stmt)).all()
    return [
        AssetResponse(
            id=asset.id,
            publication_id=asset.publication_id,
            category=asset.category,
            name=asset.name,
            description=asset.description,
            file_key=asset.file_key,
            file_size=asset.file_size,
            version_tag=asset.version_tag,
            uploaded_by=asset.uploaded_by,
            uploader_name=uploader_name,
            updated_at=asset.updated_at,
        )
        for asset, uploader_name in rows
    ]


@router.post("/upload-init", response_model=AssetUploadInitResponse)
async def init_asset_upload(
    body: AssetUploadInitRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
) -> AssetUploadInitResponse:
    if body.is_global and not ctx.is_super_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="仅超级管理员可上传全站通用母版资产",
        )
    asset_id = uuid.uuid4()
    safe_name = _safe_filename(body.filename)
    safe_ver = _safe_filename(body.version_tag or "v1.0", fallback="v1.0")
    file_key = f"assets/{body.category}/{asset_id}/{safe_ver}_{safe_name}"

    storage = get_storage()
    upload_url = storage.presign_put(
        bucket=storage.bucket_archive,
        key=file_key,
        content_type=body.content_type or "application/octet-stream",
    )
    return AssetUploadInitResponse(
        asset_id=asset_id,
        upload_url=upload_url,
        file_key=file_key,
        bucket=storage.bucket_archive,
    )


@router.post("", response_model=AssetResponse, status_code=status.HTTP_201_CREATED)
async def create_asset_record(
    body: AssetCreateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> AssetResponse:
    if body.is_global and not ctx.is_super_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="仅超级管理员可发布全站通用资产",
        )

    _validate_asset_file_key(body.file_key, body.category, body.asset_id)

    if await db.get(PublicAsset, body.asset_id) is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="该资产 ID 已登记，请重新初始化上传",
        )

    storage = get_storage()
    try:
        head = await asyncio.to_thread(storage.head_object, storage.bucket_archive, body.file_key)
    except ClientError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="未检测到已上传的资产文件，请先完成直传后再提交登记",
        ) from exc

    actual_size = int(head.get("ContentLength", body.file_size))

    asset = PublicAsset(
        id=body.asset_id,
        publication_id=None if body.is_global else ctx.publication.id,
        category=body.category,
        name=body.name,
        description=body.description,
        file_key=body.file_key,
        file_size=actual_size,
        version_tag=body.version_tag,
        uploaded_by=ctx.user.id,
    )
    db.add(asset)
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="该资产记录已存在"
        ) from exc
    await db.refresh(asset)
    return AssetResponse(
        id=asset.id,
        publication_id=asset.publication_id,
        category=asset.category,
        name=asset.name,
        description=asset.description,
        file_key=asset.file_key,
        file_size=asset.file_size,
        version_tag=asset.version_tag,
        uploaded_by=asset.uploaded_by,
        uploader_name=ctx.user.display_name,
        updated_at=asset.updated_at,
    )


@router.get("/{asset_id}/download", response_model=PresignedDownloadResponse)
async def get_asset_download_url(
    asset_id: UUID,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> PresignedDownloadResponse:
    asset = await db.get(PublicAsset, asset_id)
    if not asset:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="资产不存在")
    if asset.publication_id is not None and asset.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权下载其他刊物资产")

    storage = get_storage()
    filename = asset.file_key.rsplit("/", 1)[-1]
    url = storage.presign_get(
        bucket=storage.bucket_archive,
        key=asset.file_key,
        download_filename=filename,
    )
    return PresignedDownloadResponse(download_url=url)


@router.delete("/{asset_id}", response_model=MessageResponse)
async def delete_asset(
    asset_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    asset = await db.get(PublicAsset, asset_id)
    if not asset:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="资产不存在")
    if asset.publication_id is None and not ctx.is_super_admin:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="仅超管可删除全站资产")
    if asset.publication_id is not None and asset.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权删除其他刊物资产")

    file_key = asset.file_key
    await db.delete(asset)
    await db.commit()

    storage = get_storage()
    await asyncio.to_thread(storage.delete_object, storage.bucket_archive, file_key)
    return MessageResponse(message="资产已删除")
