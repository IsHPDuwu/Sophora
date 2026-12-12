from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.deps import (
    VALID_ROLES,
    PublicationContext,
    get_current_user,
    get_publication_context,
    require_pub_roles,
    require_super_admin,
)
from app.models.users import Publication, PublicationMember, User
from app.schemas.common import MessageResponse
from app.schemas.publications import (
    MemberResponse,
    MemberUpsertRequest,
    PublicationCreateRequest,
    PublicationResponse,
    PublicationUpdateRequest,
)

router = APIRouter(prefix="/publications", tags=["publications"])


@router.get("", response_model=list[PublicationResponse])
async def list_publications(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[PublicationResponse]:
    if user.is_super_admin:
        pubs = (
            await db.execute(select(Publication).order_by(Publication.created_at.desc()))
        ).scalars().all()
    else:
        pubs = (
            await db.execute(
                select(Publication)
                .join(PublicationMember, PublicationMember.publication_id == Publication.id)
                .where(PublicationMember.user_id == user.id)
                .order_by(Publication.created_at.desc())
            )
        ).scalars().all()
    return [PublicationResponse.model_validate(p) for p in pubs]


@router.post("", response_model=PublicationResponse, status_code=status.HTTP_201_CREATED)
async def create_publication(
    body: PublicationCreateRequest,
    admin: User = Depends(require_super_admin),
    db: AsyncSession = Depends(get_db),
) -> PublicationResponse:
    exists = (
        await db.execute(select(Publication).where(Publication.slug == body.slug))
    ).scalar_one_or_none()
    if exists:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="刊物 Slug 标识已存在")

    pub = Publication(
        slug=body.slug,
        name=body.name,
        description=body.description,
        default_width_mm=body.default_width_mm,
        default_height_mm=body.default_height_mm,
        default_bleed_mm=body.default_bleed_mm,
        created_by=admin.id,
    )
    db.add(pub)
    await db.flush()

    # Automatically add creator as chief_editor member
    db.add(
        PublicationMember(
            publication_id=pub.id,
            user_id=admin.id,
            roles=["chief_editor", "text_editor", "designer", "proofreader"],
        )
    )
    await db.commit()
    await db.refresh(pub)
    return PublicationResponse.model_validate(pub)


@router.patch("/{publication_id}", response_model=PublicationResponse)
async def update_publication(
    publication_id: UUID,
    body: PublicationUpdateRequest,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> PublicationResponse:
    pub = await db.get(Publication, publication_id)
    if not pub:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="刊物不存在")

    if not user.is_super_admin:
        membership = (
            await db.execute(
                select(PublicationMember).where(
                    PublicationMember.publication_id == publication_id,
                    PublicationMember.user_id == user.id,
                )
            )
        ).scalar_one_or_none()
        if not membership or "chief_editor" not in (membership.roles or []):
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="仅超管或本刊主编可修改刊物规格")
        if body.is_archived is not None:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="仅系统超管可归档或启封刊物")

    for field in (
        "name",
        "description",
        "default_width_mm",
        "default_height_mm",
        "default_bleed_mm",
        "is_archived",
    ):
        val = getattr(body, field)
        if val is not None:
            setattr(pub, field, val)
    await db.commit()
    await db.refresh(pub)
    return PublicationResponse.model_validate(pub)


@router.get("/current/members", response_model=list[MemberResponse])
async def list_current_members(
    ctx: PublicationContext = Depends(get_publication_context),
    db: AsyncSession = Depends(get_db),
) -> list[MemberResponse]:
    rows = (
        await db.execute(
            select(PublicationMember, User)
            .join(User, User.id == PublicationMember.user_id)
            .where(PublicationMember.publication_id == ctx.publication.id)
            .order_by(PublicationMember.joined_at.asc())
        )
    ).all()
    return [
        MemberResponse(
            id=m.id,
            publication_id=m.publication_id,
            user_id=u.id,
            username=u.username,
            display_name=u.display_name,
            email=u.email,
            roles=list(m.roles or []),
            joined_at=m.joined_at,
        )
        for m, u in rows
    ]


@router.post("/current/members", response_model=MemberResponse)
async def upsert_current_member(
    body: MemberUpsertRequest,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> MemberResponse:
    invalid = set(body.roles) - VALID_ROLES
    if invalid:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"包含无效角色：{', '.join(sorted(invalid))}",
        )
    user = await db.get(User, body.user_id)
    if not user:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="目标用户不存在")

    existing = (
        await db.execute(
            select(PublicationMember).where(
                PublicationMember.publication_id == ctx.publication.id,
                PublicationMember.user_id == body.user_id,
            )
        )
    ).scalar_one_or_none()
    dedup_roles = list(dict.fromkeys(body.roles))
    if existing:
        existing.roles = dedup_roles
        member = existing
    else:
        member = PublicationMember(
            publication_id=ctx.publication.id,
            user_id=body.user_id,
            roles=dedup_roles,
        )
        db.add(member)

    await db.commit()
    await db.refresh(member)
    return MemberResponse(
        id=member.id,
        publication_id=member.publication_id,
        user_id=user.id,
        username=user.username,
        display_name=user.display_name,
        email=user.email,
        roles=list(member.roles or []),
        joined_at=member.joined_at,
    )


@router.delete("/current/members/{user_id}", response_model=MessageResponse)
async def remove_current_member(
    user_id: UUID,
    ctx: PublicationContext = Depends(require_pub_roles("chief_editor")),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    existing = (
        await db.execute(
            select(PublicationMember).where(
                PublicationMember.publication_id == ctx.publication.id,
                PublicationMember.user_id == user_id,
            )
        )
    ).scalar_one_or_none()
    if not existing:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="成员不存在")
    await db.delete(existing)
    await db.commit()
    return MessageResponse(message="已移出刊物工作空间")
