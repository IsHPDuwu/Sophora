from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

AssetCategory = Literal["indesign_template", "font_pack", "graphic_element"]


class AssetUploadInitRequest(BaseModel):
    category: AssetCategory
    filename: str = Field(..., min_length=1, max_length=200)
    version_tag: str = Field(default="v1.0", max_length=32)
    content_type: str = Field(default="application/octet-stream", max_length=128)
    is_global: bool = False

    @field_validator("filename", "version_tag")
    @classmethod
    def _strip_non_empty(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("字段不能为空白")
        return cleaned

    @field_validator("content_type")
    @classmethod
    def _sanitize_content_type(cls, v: str) -> str:
        cleaned = v.strip()
        if "\r" in cleaned or "\n" in cleaned:
            raise ValueError("Content-Type 包含非法换行符")
        return cleaned or "application/octet-stream"


class AssetUploadInitResponse(BaseModel):
    asset_id: UUID
    upload_url: str
    file_key: str
    bucket: str
    expires_in: int = 3600


class AssetCreateRequest(BaseModel):
    asset_id: UUID
    category: AssetCategory
    name: str = Field(..., min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=2000)
    file_key: str = Field(..., min_length=1, max_length=255)
    file_size: int = Field(..., ge=0)
    version_tag: str = Field(default="v1.0", max_length=32)
    is_global: bool = False

    @field_validator("name", "version_tag")
    @classmethod
    def _strip_non_empty(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("字段不能为空白")
        return cleaned


class AssetResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    publication_id: UUID | None
    category: str
    name: str
    description: str | None
    file_key: str
    file_size: int
    version_tag: str
    uploaded_by: UUID
    uploader_name: str | None = None
    updated_at: datetime
