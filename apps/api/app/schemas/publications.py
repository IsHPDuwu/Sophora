from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator


class PublicationCreateRequest(BaseModel):
    slug: str = Field(..., min_length=2, max_length=64, pattern=r"^[a-z0-9-]+$")
    name: str = Field(..., min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=2000)
    default_width_mm: Decimal = Field(
        default=Decimal("210.00"), gt=Decimal("0"), le=Decimal("2000.00"), allow_inf_nan=False
    )
    default_height_mm: Decimal = Field(
        default=Decimal("297.00"), gt=Decimal("0"), le=Decimal("2000.00"), allow_inf_nan=False
    )
    default_bleed_mm: Decimal = Field(
        default=Decimal("3.00"), ge=Decimal("0"), le=Decimal("50.00"), allow_inf_nan=False
    )

    @field_validator("name")
    @classmethod
    def _strip_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("刊物名称不能为空白")
        return cleaned


class PublicationUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=2000)
    default_width_mm: Decimal | None = Field(
        default=None, gt=Decimal("0"), le=Decimal("2000.00"), allow_inf_nan=False
    )
    default_height_mm: Decimal | None = Field(
        default=None, gt=Decimal("0"), le=Decimal("2000.00"), allow_inf_nan=False
    )
    default_bleed_mm: Decimal | None = Field(
        default=None, ge=Decimal("0"), le=Decimal("50.00"), allow_inf_nan=False
    )
    is_archived: bool | None = None

    @field_validator("name")
    @classmethod
    def _strip_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("刊物名称不能为空白")
        return cleaned


class PublicationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    slug: str
    name: str
    description: str | None
    default_width_mm: Decimal
    default_height_mm: Decimal
    default_bleed_mm: Decimal
    is_archived: bool
    created_by: UUID
    created_at: datetime


class MemberUpsertRequest(BaseModel):
    user_id: UUID
    roles: list[str] = Field(..., min_length=1, max_length=10)


class MemberResponse(BaseModel):
    id: UUID
    publication_id: UUID
    user_id: UUID
    username: str
    display_name: str
    email: str | None
    roles: list[str]
    joined_at: datetime
