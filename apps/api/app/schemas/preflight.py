from __future__ import annotations

import re
from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

TargetType = Literal["pdf", "doc"]
SeverityLevel = Literal["ERROR", "WARNING", "INFO"]

_RULE_CODE_RE = re.compile(r"^[a-zA-Z0-9_-]{2,64}$")


class PreflightFinding(BaseModel):
    rule_code: str | None = None
    rule_name: str | None = None
    level: SeverityLevel = "ERROR"
    page: int | None = None
    location: str = ""
    bbox: list[float] | None = None
    message: str = ""
    suggestion: str = ""


class PreflightRuleCreateRequest(BaseModel):
    code: str = Field(..., min_length=2, max_length=64, pattern=r"^[a-zA-Z0-9_-]+$")
    name: str = Field(..., min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=2000)
    target_type: TargetType
    script_code: str = Field(..., min_length=10, max_length=65536)
    default_severity: Literal["ERROR", "WARNING"] = "ERROR"

    @field_validator("name")
    @classmethod
    def _strip_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("规则名称不能为空白")
        return cleaned


class PreflightRuleUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    description: str | None = Field(default=None, max_length=2000)
    script_code: str | None = Field(default=None, min_length=10, max_length=65536)
    default_severity: Literal["ERROR", "WARNING"] | None = None

    @field_validator("name")
    @classmethod
    def _strip_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("规则名称不能为空白")
        return cleaned


class PreflightRuleCloneRequest(BaseModel):
    new_code: str | None = Field(default=None, max_length=64)
    new_name: str | None = Field(default=None, max_length=128)

    @field_validator("new_code")
    @classmethod
    def _validate_new_code(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            return None
        if not _RULE_CODE_RE.match(cleaned):
            raise ValueError("规则标识码仅允许 2-64 位字母、数字、下划线或连字符")
        return cleaned

    @field_validator("new_name")
    @classmethod
    def _strip_new_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        return cleaned or None


class PreflightRuleResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    publication_id: UUID | None
    code: str
    name: str
    description: str | None
    target_type: str
    is_builtin: bool
    parent_rule_id: UUID | None
    script_code: str
    default_severity: str
    created_by: UUID | None
    updated_at: datetime


class RuleBindingItem(BaseModel):
    rule_id: UUID
    severity: Literal["ERROR", "WARNING"] = "ERROR"
    params: dict[str, Any] = Field(default_factory=dict)


class PreflightProfileCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    target_type: TargetType
    rules_binding: list[RuleBindingItem] = Field(default_factory=list, max_length=100)

    @field_validator("name")
    @classmethod
    def _strip_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("方案名称不能为空白")
        return cleaned


class PreflightProfileUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    rules_binding: list[RuleBindingItem] | None = Field(default=None, max_length=100)

    @field_validator("name")
    @classmethod
    def _strip_name(cls, v: str | None) -> str | None:
        if v is None:
            return None
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("方案名称不能为空白")
        return cleaned


class PreflightProfileResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    publication_id: UUID
    name: str
    target_type: str
    rules_binding: list[dict[str, Any]]
    created_at: datetime


class DryRunRequest(BaseModel):
    script_code: str = Field(..., min_length=10, max_length=65536)
    target_type: TargetType
    delivery_id: UUID | None = None
    submission_version_id: UUID | None = None
    params: dict[str, Any] = Field(default_factory=dict)


class DryRunResponse(BaseModel):
    ok: bool
    ast_errors: list[str] = Field(default_factory=list)
    runtime_error: str | None = None
    elapsed_ms: int = 0
    findings: list[PreflightFinding] = Field(default_factory=list)


class LLMPromptResponse(BaseModel):
    target_type: str
    prompt_text: str
