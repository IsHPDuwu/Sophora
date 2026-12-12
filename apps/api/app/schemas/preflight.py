from __future__ import annotations

from datetime import datetime
from typing import Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

TargetType = Literal["pdf", "doc"]
SeverityLevel = Literal["ERROR", "WARNING", "INFO"]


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
    description: str | None = None
    target_type: TargetType
    script_code: str = Field(..., min_length=10)
    default_severity: Literal["ERROR", "WARNING"] = "ERROR"


class PreflightRuleUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    description: str | None = None
    script_code: str | None = None
    default_severity: Literal["ERROR", "WARNING"] | None = None


class PreflightRuleCloneRequest(BaseModel):
    new_code: str | None = Field(default=None, max_length=64)
    new_name: str | None = Field(default=None, max_length=128)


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
    rules_binding: list[RuleBindingItem] = Field(default_factory=list)


class PreflightProfileUpdateRequest(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=128)
    rules_binding: list[RuleBindingItem] | None = None


class PreflightProfileResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    publication_id: UUID
    name: str
    target_type: str
    rules_binding: list[dict[str, Any]]
    created_at: datetime


class DryRunRequest(BaseModel):
    script_code: str = Field(..., min_length=10)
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
