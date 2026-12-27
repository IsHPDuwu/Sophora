from __future__ import annotations

import asyncio
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import ValidationError
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.ast_scanner import scan_preflight_script
from app.core.database import get_db
from app.core.deps import PublicationContext, get_publication_context, require_pub_roles
from app.models.issues import Issue, IssueSlot, SlotDelivery
from app.models.preflight import PreflightProfile, PreflightRule
from app.models.submissions import Submission, SubmissionVersion
from app.schemas.common import MessageResponse
from app.schemas.preflight import (
    DryRunRequest,
    DryRunResponse,
    LLMPromptResponse,
    PreflightFinding,
    PreflightProfileCreateRequest,
    PreflightProfileResponse,
    PreflightProfileUpdateRequest,
    PreflightRuleCloneRequest,
    PreflightRuleCreateRequest,
    PreflightRuleResponse,
    PreflightRuleUpdateRequest,
    RuleBindingItem,
)
from app.services.doc_extractor import build_doc_preflight_target
from app.services.preflight_service import (
    SAMPLE_DOC_TARGET,
    SAMPLE_PDF_TARGET,
    build_llm_prompt,
)
from app.services.sandbox_runner import execute_rule_in_sandbox

router = APIRouter(prefix="/preflight", tags=["preflight"])


async def _validate_profile_bindings(
    db: AsyncSession,
    publication_id: UUID,
    target_type: str,
    bindings: list[RuleBindingItem],
) -> None:
    if not bindings:
        return
    rule_ids = {b.rule_id for b in bindings}
    rules = (
        await db.execute(select(PreflightRule).where(PreflightRule.id.in_(rule_ids)))
    ).scalars().all()
    rule_map = {r.id: r for r in rules}
    for b in bindings:
        rule = rule_map.get(b.rule_id)
        if not rule:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"绑定的预检规则不存在：{b.rule_id}",
            )
        if not rule.is_builtin and rule.publication_id != publication_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="无权绑定其他刊物的私有预检规则",
            )
        if rule.target_type != target_type:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"规则「{rule.name}」类型（{rule.target_type}）与预检方案类型（{target_type}）不匹配",
            )


@router.get("/rules", response_model=list[PreflightRuleResponse])
async def list_rules(
    target_type: str | None = Query(default=None),
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> list[PreflightRuleResponse]:
    stmt = select(PreflightRule).where(
        or_(
            PreflightRule.is_builtin.is_(True),
            PreflightRule.publication_id == ctx.publication.id,
        )
    )
    if target_type:
        stmt = stmt.where(PreflightRule.target_type == target_type)
    stmt = stmt.order_by(PreflightRule.is_builtin.desc(), PreflightRule.updated_at.desc())
    rules = (await db.execute(stmt)).scalars().all()
    return [PreflightRuleResponse.model_validate(r) for r in rules]


@router.post("/rules", response_model=PreflightRuleResponse, status_code=status.HTTP_201_CREATED)
async def create_rule(
    body: PreflightRuleCreateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> PreflightRuleResponse:
    scan = scan_preflight_script(body.script_code)
    if not scan.valid:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="AST 安全检查未通过：" + "；".join(scan.errors),
        )

    dup = (
        await db.execute(
            select(PreflightRule).where(
                PreflightRule.publication_id == ctx.publication.id,
                PreflightRule.code == body.code,
            )
        )
    ).scalar_one_or_none()
    if dup:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="本刊物下已存在同名规则标识码")

    rule = PreflightRule(
        publication_id=ctx.publication.id,
        code=body.code,
        name=body.name,
        description=body.description,
        target_type=body.target_type,
        is_builtin=False,
        parent_rule_id=None,
        script_code=body.script_code,
        default_severity=body.default_severity,
        created_by=ctx.user.id,
    )
    db.add(rule)
    await db.commit()
    await db.refresh(rule)
    return PreflightRuleResponse.model_validate(rule)


@router.patch("/rules/{rule_id}", response_model=PreflightRuleResponse)
async def update_rule(
    rule_id: UUID,
    body: PreflightRuleUpdateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> PreflightRuleResponse:
    rule = await db.get(PreflightRule, rule_id)
    if not rule:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="规则不存在")
    if rule.is_builtin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="官方预置模板为只读，请先“复制并自定义”后再修改",
        )
    if rule.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权修改其他刊物的规则")

    if body.script_code is not None:
        scan = scan_preflight_script(body.script_code)
        if not scan.valid:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="AST 安全检查未通过：" + "；".join(scan.errors),
            )
        rule.script_code = body.script_code

    provided = body.model_fields_set
    if body.name is not None:
        rule.name = body.name
    if "description" in provided:
        rule.description = body.description
    if body.default_severity is not None:
        rule.default_severity = body.default_severity

    await db.commit()
    await db.refresh(rule)
    return PreflightRuleResponse.model_validate(rule)


@router.delete("/rules/{rule_id}", response_model=MessageResponse)
async def delete_rule(
    rule_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    rule = await db.get(PreflightRule, rule_id)
    if not rule:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="规则不存在")
    if rule.is_builtin:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="官方预置规则不可删除")
    if rule.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权删除其他刊物规则")
    await db.delete(rule)
    await db.commit()
    return MessageResponse(message="规则已删除")


@router.post(
    "/rules/{rule_id}/clone",
    response_model=PreflightRuleResponse,
    status_code=status.HTTP_201_CREATED,
)
async def clone_rule(
    rule_id: UUID,
    body: PreflightRuleCloneRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> PreflightRuleResponse:
    source = await db.get(PreflightRule, rule_id)
    if not source:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="源规则不存在")
    if not source.is_builtin and source.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权克隆该规则")

    base_code = (body.new_code or f"{source.code}_custom")[:64]
    candidate_code = base_code
    suffix = 1
    while (
        await db.execute(
            select(PreflightRule).where(
                PreflightRule.publication_id == ctx.publication.id,
                PreflightRule.code == candidate_code,
            )
        )
    ).scalar_one_or_none():
        suffix += 1
        suffix_str = f"_{suffix}"
        candidate_code = f"{base_code[: max(1, 64 - len(suffix_str))]}{suffix_str}"

    cloned = PreflightRule(
        publication_id=ctx.publication.id,
        code=candidate_code,
        name=(body.new_name or f"{source.name}（自定义副本）")[:128],
        description=source.description,
        target_type=source.target_type,
        is_builtin=False,
        parent_rule_id=source.id,
        script_code=source.script_code,
        default_severity=source.default_severity,
        created_by=ctx.user.id,
    )
    db.add(cloned)
    await db.commit()
    await db.refresh(cloned)
    return PreflightRuleResponse.model_validate(cloned)


# === Preflight Profiles ===


@router.get("/profiles", response_model=list[PreflightProfileResponse])
async def list_profiles(
    target_type: str | None = Query(default=None),
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> list[PreflightProfileResponse]:
    stmt = select(PreflightProfile).where(PreflightProfile.publication_id == ctx.publication.id)
    if target_type:
        stmt = stmt.where(PreflightProfile.target_type == target_type)
    stmt = stmt.order_by(PreflightProfile.created_at.desc())
    profiles = (await db.execute(stmt)).scalars().all()
    return [PreflightProfileResponse.model_validate(p) for p in profiles]


@router.post(
    "/profiles",
    response_model=PreflightProfileResponse,
    status_code=status.HTTP_201_CREATED,
)
async def create_profile(
    body: PreflightProfileCreateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> PreflightProfileResponse:
    await _validate_profile_bindings(db, ctx.publication.id, body.target_type, body.rules_binding)
    profile = PreflightProfile(
        publication_id=ctx.publication.id,
        name=body.name,
        target_type=body.target_type,
        rules_binding=[
            {
                "rule_id": str(b.rule_id),
                "severity": b.severity,
                "params": b.params,
            }
            for b in body.rules_binding
        ],
    )
    db.add(profile)
    await db.commit()
    await db.refresh(profile)
    return PreflightProfileResponse.model_validate(profile)


@router.patch("/profiles/{profile_id}", response_model=PreflightProfileResponse)
async def update_profile(
    profile_id: UUID,
    body: PreflightProfileUpdateRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> PreflightProfileResponse:
    profile = await db.get(PreflightProfile, profile_id)
    if not profile or profile.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="预检方案不存在")
    if body.name is not None:
        profile.name = body.name
    if body.rules_binding is not None:
        await _validate_profile_bindings(
            db, ctx.publication.id, profile.target_type, body.rules_binding
        )
        profile.rules_binding = [
            {
                "rule_id": str(b.rule_id),
                "severity": b.severity,
                "params": b.params,
            }
            for b in body.rules_binding
        ]
    await db.commit()
    await db.refresh(profile)
    return PreflightProfileResponse.model_validate(profile)


@router.delete("/profiles/{profile_id}", response_model=MessageResponse)
async def delete_profile(
    profile_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    profile = await db.get(PreflightProfile, profile_id)
    if not profile or profile.publication_id != ctx.publication.id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="预检方案不存在")
    await db.delete(profile)
    await db.commit()
    return MessageResponse(message="预检方案已删除")


# === Dry-Run & LLM Prompt ===


@router.post("/dry-run", response_model=DryRunResponse)
async def dry_run_rule(
    body: DryRunRequest,
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> DryRunResponse:
    context: dict = {
        "publication_name": ctx.publication.name,
        "page_width_mm": float(ctx.publication.default_width_mm),
        "page_height_mm": float(ctx.publication.default_height_mm),
        "bleed_mm": float(ctx.publication.default_bleed_mm),
        "spine_width_mm": 6.0,
        "slot_type": "article",
        "delivery_structure_mode": "standard",
        "expected_pages": 2,
        "params": body.params or {},
    }

    if body.target_type == "pdf":
        if body.delivery_id:
            delivery = await db.get(SlotDelivery, body.delivery_id)
            if not delivery or not delivery.geometry_meta:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="未找到指定交付版本或其几何元数据尚未解析完成",
                )
            slot = await db.get(IssueSlot, delivery.slot_id)
            issue = await db.get(Issue, slot.issue_id) if slot else None
            if not issue or issue.publication_id != ctx.publication.id:
                raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权访问该交付记录")
            target = delivery.geometry_meta
            context.update(
                {
                    "issue_name": issue.name,
                    "issue_code": issue.issue_code,
                    "section_name": slot.section_name if slot else "",
                    "slot_type": slot.slot_type if slot else "article",
                    "cover_position": slot.cover_position if slot else None,
                    "delivery_structure_mode": (
                        slot.delivery_structure_mode if slot else "standard"
                    ),
                    "expected_pages": slot.expected_pages if slot else 1,
                    "page_width_mm": float(issue.page_width_mm),
                    "page_height_mm": float(issue.page_height_mm),
                    "bleed_mm": float(issue.bleed_mm),
                    "spine_width_mm": float(issue.spine_width_mm),
                }
            )
        else:
            target = SAMPLE_PDF_TARGET
    else:
        if body.submission_version_id:
            version = await db.get(SubmissionVersion, body.submission_version_id)
            if not version:
                raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="未找到指定文稿版本")
            sub = await db.get(Submission, version.submission_id)
            if not sub or sub.publication_id != ctx.publication.id:
                raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="无权访问该文稿")
            target = build_doc_preflight_target(
                clean_markdown=version.clean_markdown,
                attachments_meta=version.attachments_meta or [],
            )
            context["submission_title"] = sub.title
        else:
            target = SAMPLE_DOC_TARGET

    res = await asyncio.to_thread(execute_rule_in_sandbox, body.script_code, target, context)
    findings: list[PreflightFinding] = []
    for item in res.findings:
        try:
            findings.append(PreflightFinding.model_validate(item))
        except ValidationError:
            findings.append(
                PreflightFinding(
                    level="ERROR",
                    message=str(item.get("message", "")) if isinstance(item, dict) else str(item),
                )
            )
    return DryRunResponse(
        ok=res.ok,
        ast_errors=res.ast_errors,
        runtime_error=res.runtime_error,
        elapsed_ms=res.elapsed_ms,
        findings=findings,
    )


@router.get("/llm-prompt", response_model=LLMPromptResponse)
async def get_llm_prompt(
    target_type: str = Query(default="pdf", pattern="^(pdf|doc)$"),
    _ctx: PublicationContext = Depends(get_publication_context),
) -> LLMPromptResponse:
    return LLMPromptResponse(
        target_type=target_type,
        prompt_text=build_llm_prompt(target_type),
    )
