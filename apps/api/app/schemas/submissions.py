from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

SubmissionStatus = Literal[
    "draft",
    "submitted",
    "revision_needed",
    "under_review",
    "text_locked",
    "rejected",
]


class InviteCreateRequest(BaseModel):
    invitee_name: str | None = Field(default=None, max_length=64)
    target_section: str | None = Field(default=None, max_length=64)
    submission_id: UUID | None = None
    max_uses: int = Field(default=5, ge=1, le=500)
    expires_in_days: int = Field(default=14, ge=1, le=180)


class InviteUpdateRequest(BaseModel):
    max_uses: int | None = Field(default=None, ge=1, le=500)
    expires_at: datetime | None = None
    invitee_name: str | None = Field(default=None, max_length=64)
    target_section: str | None = Field(default=None, max_length=64)


class InviteResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    publication_id: UUID
    token: str
    invite_url: str
    invitee_name: str | None
    target_section: str | None
    submission_id: UUID | None
    submission_title: str | None = None
    max_uses: int
    used_count: int
    expires_at: datetime
    created_by: UUID
    created_at: datetime


class PublicSubmittedVersionInfo(BaseModel):
    version_num: int
    filename: str | None = None
    source_file_url: str | None = None
    word_count: int = 0
    editor_notes: str | None = None
    created_at: datetime
    attachments_meta: list[dict[str, Any]] = Field(default_factory=list)


class PublicInviteInfoResponse(BaseModel):
    publication_name: str
    publication_slug: str
    invitee_name: str | None
    target_section: str | None
    existing_submission_id: UUID | None
    existing_title: str | None = None
    existing_subtitle: str | None = None
    existing_author_name: str | None = None
    existing_author_contact: str | None = None
    existing_status: str | None = None
    existing_latest_version_num: int | None = None
    existing_revision_notes: list[str] = Field(default_factory=list)
    latest_version: PublicSubmittedVersionInfo | None = None
    version_history: list[int] = Field(default_factory=list)
    remaining_uses: int
    expires_at: datetime


class StageDocxResponse(BaseModel):
    staged_file_key: str
    preview_url: str
    filename: str
    file_size: int


class AttachmentMeta(BaseModel):
    filename: str
    file_key: str
    width: int | None = None
    height: int | None = None
    mode: str | None = None
    file_size: int | None = None
    caption: str = ""


class SubmissionCreateRequest(BaseModel):
    title: str = Field(..., min_length=1, max_length=255)
    subtitle: str | None = Field(default=None, max_length=255)
    author_name: str = Field(..., min_length=1, max_length=128)
    author_contact: str | None = Field(default=None, max_length=128)
    clean_markdown: str = Field(default="")
    editor_notes: str | None = None
    status: Literal["draft", "submitted"] = "submitted"


class SubmissionUpdateRequest(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=255)
    subtitle: str | None = Field(default=None, max_length=255)
    author_name: str | None = Field(default=None, min_length=1, max_length=128)
    author_contact: str | None = Field(default=None, max_length=128)
    assigned_editor_id: UUID | None = None
    status: SubmissionStatus | None = None


class SubmissionVersionCreateRequest(BaseModel):
    clean_markdown: str
    editor_notes: str | None = None
    attachments_meta: list[AttachmentMeta] | None = None


class SubmissionCommentCreateRequest(BaseModel):
    paragraph_index: int | None = None
    quote_text: str | None = None
    comment: str = Field(..., min_length=1)


class SubmissionCommentResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    version_id: UUID
    paragraph_index: int | None
    quote_text: str | None
    comment: str
    is_resolved: bool
    author_id: UUID
    author_name: str | None = None
    created_at: datetime


class SubmissionVersionResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    submission_id: UUID
    version_num: int
    source_file_key: str | None
    source_file_url: str | None = None
    clean_markdown: str
    word_count: int
    attachments_meta: list[dict[str, Any]]
    preflight_report: list[dict[str, Any]] | None
    editor_notes: str | None
    created_by: UUID | None
    creator_name: str | None = None
    created_at: datetime
    comments: list[SubmissionCommentResponse] = Field(default_factory=list)


class SubmissionResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    publication_id: UUID
    title: str
    subtitle: str | None
    author_name: str
    author_contact: str | None
    author_user_id: UUID | None
    assigned_editor_id: UUID | None
    assigned_editor_name: str | None = None
    status: str
    current_version_id: UUID | None
    latest_version_num: int | None = None
    latest_word_count: int | None = None
    asset_package_key: str | None
    created_at: datetime


class SubmissionDetailResponse(SubmissionResponse):
    versions: list[SubmissionVersionResponse] = Field(default_factory=list)


class LockSubmissionRequest(BaseModel):
    issue_code: str = Field(default="POOL", max_length=32)


class UnlockSubmissionRequest(BaseModel):
    target_status: Literal["under_review", "revision_needed"] = "under_review"


class AnnotatedDocxResponse(BaseModel):
    preview_url: str
    download_url: str
    filename: str
    comments_count: int
    cache_key: str


class OnlyOfficeConfigResponse(BaseModel):
    document_server_url: str
    config: dict[str, Any]
    mode: Literal["edit", "view"]
    document_key: str


class OnlyOfficeForceSaveResponse(BaseModel):
    ok: bool
    error_code: int
    synced: bool
    message: str


class PublicFinishRevisionRequest(BaseModel):
    editor_notes: str | None = Field(default=None, max_length=1000)


class OnlyOfficeHistoryUser(BaseModel):
    id: str
    name: str


class OnlyOfficeHistoryItem(BaseModel):
    created: str
    key: str
    user: OnlyOfficeHistoryUser
    version: int
    serverVersion: str | None = None
    changes: list[dict[str, Any]] | None = None


class OnlyOfficeHistoryListResponse(BaseModel):
    currentVersion: int
    history: list[OnlyOfficeHistoryItem]


class OnlyOfficeHistoryPrevious(BaseModel):
    fileType: str = "docx"
    key: str
    url: str


class OnlyOfficeHistoryDataResponse(BaseModel):
    fileType: str = "docx"
    key: str
    url: str
    version: int
    changesUrl: str | None = None
    previous: OnlyOfficeHistoryPrevious | None = None
    token: str
