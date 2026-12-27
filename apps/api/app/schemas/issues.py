from __future__ import annotations

from datetime import datetime
from decimal import Decimal
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

IssueStatus = Literal["planning", "in_production", "ready_to_publish", "archived"]
TocMode = Literal["auto_render", "indd_placeholder"]
SlotType = Literal["cover", "front_matter", "toc", "article"]
CoverPosition = Literal["C1", "C2", "C3", "C4", "FULL_SPREAD"]
DeliveryStructureMode = Literal["standard", "p1_blank_p2_cond_cover"]
SlotStatus = Literal[
    "empty",
    "assigned",
    "preflight_running",
    "preflight_failed",
    "in_proofreading",
    "layout_revision",
    "approved",
]
AnnotationStatus = Literal["open", "fixed", "verified"]


class IssueCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    issue_code: str = Field(..., min_length=1, max_length=32)
    page_width_mm: Decimal | None = Field(
        default=None, gt=Decimal("0"), le=Decimal("2000.00"), allow_inf_nan=False
    )
    page_height_mm: Decimal | None = Field(
        default=None, gt=Decimal("0"), le=Decimal("2000.00"), allow_inf_nan=False
    )
    bleed_mm: Decimal | None = Field(
        default=None, ge=Decimal("0"), le=Decimal("50.00"), allow_inf_nan=False
    )
    spine_width_mm: Decimal = Field(
        default=Decimal("0.00"), ge=Decimal("0"), le=Decimal("500.00"), allow_inf_nan=False
    )
    toc_mode: TocMode = "auto_render"
    editorial_board_meta: dict[str, Any] = Field(default_factory=dict)

    @field_validator("name", "issue_code")
    @classmethod
    def _strip_non_empty(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("字段不能为空白")
        return cleaned


class IssueUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    status: IssueStatus | None = None
    page_width_mm: Decimal | None = Field(
        default=None, gt=Decimal("0"), le=Decimal("2000.00"), allow_inf_nan=False
    )
    page_height_mm: Decimal | None = Field(
        default=None, gt=Decimal("0"), le=Decimal("2000.00"), allow_inf_nan=False
    )
    bleed_mm: Decimal | None = Field(
        default=None, ge=Decimal("0"), le=Decimal("50.00"), allow_inf_nan=False
    )
    spine_width_mm: Decimal | None = Field(
        default=None, ge=Decimal("0"), le=Decimal("500.00"), allow_inf_nan=False
    )
    toc_mode: TocMode | None = None
    editorial_board_meta: dict[str, Any] | None = None

    @field_validator("name")
    @classmethod
    def _strip_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("刊期名称不能为空白")
        return cleaned


class IssueResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    publication_id: UUID
    name: str
    issue_code: str
    status: str
    page_width_mm: Decimal
    page_height_mm: Decimal
    bleed_mm: Decimal
    spine_width_mm: Decimal
    toc_mode: str
    editorial_board_meta: dict[str, Any]
    created_at: datetime
    slot_count: int = 0
    approved_slot_count: int = 0
    total_inner_pages: int = 0


class SlotCreateRequest(BaseModel):
    section_name: str = Field(..., min_length=1, max_length=64)
    slot_type: SlotType
    cover_position: CoverPosition | None = None
    delivery_structure_mode: DeliveryStructureMode | None = None
    expected_pages: int = Field(default=1, ge=1, le=200)
    count_page_number: bool | None = None
    suppress_page_number: bool | None = None
    include_in_toc: bool | None = None
    submission_id: UUID | None = None
    designer_id: UUID | None = None
    preflight_profile_id: UUID | None = None
    sort_order: int | None = Field(default=None, ge=0, le=10000)

    @field_validator("section_name")
    @classmethod
    def _strip_section_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("栏目名称不能为空白")
        return cleaned


class SlotUpdateRequest(BaseModel):
    section_name: str | None = Field(default=None, min_length=1, max_length=64)
    cover_position: CoverPosition | None = None
    delivery_structure_mode: DeliveryStructureMode | None = None
    expected_pages: int | None = Field(default=None, ge=1, le=200)
    count_page_number: bool | None = None
    suppress_page_number: bool | None = None
    include_in_toc: bool | None = None
    submission_id: UUID | None = None
    designer_id: UUID | None = None
    preflight_profile_id: UUID | None = None
    status: SlotStatus | None = None

    @field_validator("section_name")
    @classmethod
    def _strip_section_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("栏目名称不能为空白")
        return cleaned


class FlatplanReorderRequest(BaseModel):
    ordered_slot_ids: list[UUID] = Field(..., min_length=1)


class SlotDeliveryResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    slot_id: UUID
    version_num: int
    source_type: str
    source_file_key: str
    normalized_pdf_key: str | None
    normalized_pdf_url: str | None = None
    thumbnails_meta: list[dict[str, Any]]
    preflight_report: list[dict[str, Any]] | None
    preflight_passed: bool
    uploaded_by: UUID
    uploader_name: str | None = None
    open_annotations_count: int = 0
    fixed_annotations_count: int = 0
    verified_annotations_count: int = 0
    created_at: datetime


class SlotResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    issue_id: UUID
    sort_order: int
    section_name: str
    slot_type: str
    cover_position: str | None
    delivery_structure_mode: str = "standard"
    expected_pages: int
    effective_pages: int = 1
    includes_p2_cover: bool | None = None
    count_page_number: bool
    suppress_page_number: bool
    include_in_toc: bool
    submission_id: UUID | None
    submission_title: str | None = None
    submission_author: str | None = None
    submission_status: str | None = None
    submission_word_count: int | None = None
    submission_editor_id: UUID | None = None
    submission_editor_name: str | None = None
    submission_has_bundle: bool = False
    designer_id: UUID | None
    designer_name: str | None = None
    preflight_profile_id: UUID | None
    preflight_profile_name: str | None = None
    status: str
    computed_start_page: int | None
    current_delivery_id: UUID | None
    latest_delivery: SlotDeliveryResponse | None = None
    open_annotations_count: int = 0
    fixed_annotations_count: int = 0
    preflight_error_count: int = 0
    preflight_warning_count: int = 0


class DeliveryUploadInitRequest(BaseModel):
    filename: str = Field(..., min_length=1, max_length=255)
    source_type: Literal["pdf", "indd_archive"] = "pdf"
    content_type: str = Field(default="application/pdf", max_length=128)

    @field_validator("filename")
    @classmethod
    def _strip_filename(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("文件名不能为空白")
        return cleaned

    @field_validator("content_type")
    @classmethod
    def _sanitize_content_type(cls, v: str) -> str:
        cleaned = v.strip()
        if "\r" in cleaned or "\n" in cleaned:
            raise ValueError("Content-Type 包含非法换行符")
        return cleaned or "application/octet-stream"


class DeliveryUploadInitResponse(BaseModel):
    version_num: int
    upload_url: str
    file_key: str
    bucket: str
    expires_in: int = 3600


class DeliveryCompleteRequest(BaseModel):
    version_num: int = Field(..., ge=1)
    source_type: Literal["pdf", "indd_archive"] = "pdf"
    source_file_key: str = Field(..., min_length=1, max_length=255)


class AnnotationBBox(BaseModel):
    x: float = Field(..., ge=0.0, le=1.0, allow_inf_nan=False)
    y: float = Field(..., ge=0.0, le=1.0, allow_inf_nan=False)
    w: float = Field(..., gt=0.0, le=1.0, allow_inf_nan=False)
    h: float = Field(..., gt=0.0, le=1.0, allow_inf_nan=False)


class AnnotationCreateRequest(BaseModel):
    page_number: int = Field(..., ge=1, le=5000)
    bbox: AnnotationBBox
    comment: str = Field(..., min_length=1, max_length=4000)

    @field_validator("comment")
    @classmethod
    def _strip_comment(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("批注内容不能为空白")
        return cleaned


class AnnotationStatusUpdateRequest(BaseModel):
    status: AnnotationStatus


class AnnotationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    delivery_id: UUID
    page_number: int
    bbox: dict[str, Any]
    comment: str
    status: str
    author_id: UUID
    author_name: str | None = None
    resolved_by: UUID | None
    resolver_name: str | None = None
    created_at: datetime


class MemberWorkloadItem(BaseModel):
    user_id: UUID
    display_name: str
    roles: list[str]
    assigned_slots: int
    approved_slots: int
    failed_slots: int
    assigned_submissions: int


class IssueDashboardResponse(BaseModel):
    issue: IssueResponse
    total_submissions: int
    locked_submissions: int
    submission_lock_rate: float
    total_slots: int
    approved_slots: int
    slot_approval_rate: float
    preflight_failed_slots: int
    open_annotations_total: int
    fixed_annotations_total: int
    verified_annotations_total: int
    workloads: list[MemberWorkloadItem]
    cover_slots: list[SlotResponse]
    inner_slots: list[SlotResponse]
