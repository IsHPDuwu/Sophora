from __future__ import annotations

from datetime import datetime
from typing import Any
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator


class ExportTriggerRequest(BaseModel):
    version_label: str = Field(..., min_length=1, max_length=64)
    force_include_unapproved: bool = False
    inject_running_headers: bool = True

    @field_validator("version_label")
    @classmethod
    def _strip_label(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("导出版本标签不能为空白")
        return cleaned


class ExportTaskTriggerResponse(BaseModel):
    task_id: str
    status: str = "queued"
    message: str


class ExportTaskStatusResponse(BaseModel):
    task_id: str
    state: str
    progress_message: str | None = None
    export_id: UUID | None = None
    error: str | None = None


class IssueExportResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    issue_id: UUID
    version_label: str
    cover_print_pdf_key: str | None
    inner_print_pdf_key: str
    digital_reader_pdf_key: str
    cover_print_url: str | None = None
    inner_print_url: str | None = None
    digital_reader_url: str | None = None
    toc_snapshot: list[dict[str, Any]]
    created_by: UUID
    creator_name: str | None = None
    created_at: datetime
