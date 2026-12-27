from __future__ import annotations

from uuid import UUID

import jwt
from fastapi import APIRouter, Cookie, Depends, HTTPException, Response, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.database import get_db
from app.core.deps import get_current_user, require_super_admin
from app.core.security import (
    create_access_token,
    create_refresh_token,
    decode_token,
    hash_password,
    is_jti_revoked,
    is_token_revoked_for_user,
    password_needs_rehash,
    revoke_refresh_jti,
    revoke_user_tokens_before,
    verify_dummy_password,
    verify_password,
)
from app.models.users import Publication, PublicationMember, User
from app.schemas.auth import (
    ChangePasswordRequest,
    LoginRequest,
    MeResponse,
    PublicationMembershipSummary,
    TokenResponse,
    UserCreateRequest,
    UserResponse,
    UserUpdateRequest,
)
from app.schemas.common import MessageResponse

router = APIRouter(tags=["auth"])
REFRESH_COOKIE_NAME = "sophora_refresh_token"


async def _build_me_response(user: User, db: AsyncSession) -> MeResponse:
    if user.is_super_admin:
        pubs = (
            (await db.execute(select(Publication).order_by(Publication.created_at.desc())))
            .scalars()
            .all()
        )
        member_map = {
            m.publication_id: m.roles
            for m in (
                await db.execute(
                    select(PublicationMember).where(PublicationMember.user_id == user.id)
                )
            )
            .scalars()
            .all()
        }
        memberships = [
            PublicationMembershipSummary(
                publication_id=p.id,
                publication_slug=p.slug,
                publication_name=p.name,
                roles=list(
                    set(member_map.get(p.id, []) or []).union(
                        {"chief_editor", "text_editor", "designer", "proofreader"}
                    )
                ),
                is_archived=p.is_archived,
            )
            for p in pubs
        ]
    else:
        rows = (
            await db.execute(
                select(PublicationMember, Publication)
                .join(Publication, Publication.id == PublicationMember.publication_id)
                .where(PublicationMember.user_id == user.id)
                .order_by(Publication.created_at.desc())
            )
        ).all()
        memberships = [
            PublicationMembershipSummary(
                publication_id=pub.id,
                publication_slug=pub.slug,
                publication_name=pub.name,
                roles=list(member.roles or []),
                is_archived=pub.is_archived,
            )
            for member, pub in rows
        ]

    return MeResponse(
        id=user.id,
        username=user.username,
        display_name=user.display_name,
        email=user.email,
        is_super_admin=user.is_super_admin,
        is_active=user.is_active,
        created_at=user.created_at,
        memberships=memberships,
    )


def _set_refresh_cookie(response: Response, refresh_token: str) -> None:
    settings = get_settings()
    response.set_cookie(
        key=REFRESH_COOKIE_NAME,
        value=refresh_token,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        max_age=settings.jwt_refresh_token_expire_days * 86400,
        path="/api/v1/auth",
    )


def _clear_refresh_cookie(response: Response) -> None:
    settings = get_settings()
    response.delete_cookie(
        key=REFRESH_COOKIE_NAME,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/api/v1/auth",
    )


@router.post("/auth/login", response_model=TokenResponse)
async def login(
    body: LoginRequest,
    response: Response,
    db: AsyncSession = Depends(get_db),
) -> TokenResponse:
    user = (
        await db.execute(select(User).where(User.username == body.username))
    ).scalar_one_or_none()
    if not user:
        verify_dummy_password(body.password)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="用户名或密码错误",
        )
    if not verify_password(body.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="用户名或密码错误",
        )
    if not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="该账号已被停用，请联系管理员",
        )

    if password_needs_rehash(user.password_hash):
        user.password_hash = hash_password(body.password)
        await db.commit()

    settings = get_settings()
    access = create_access_token(user.id, user.username, user.is_super_admin)
    refresh = create_refresh_token(user.id)
    _set_refresh_cookie(response, refresh)

    me = await _build_me_response(user, db)
    return TokenResponse(
        access_token=access,
        expires_in=settings.jwt_access_token_expire_minutes * 60,
        user=me,
    )


@router.post("/auth/refresh", response_model=TokenResponse)
async def refresh_token(
    response: Response,
    sophora_refresh_token: str | None = Cookie(default=None, alias=REFRESH_COOKIE_NAME),
    db: AsyncSession = Depends(get_db),
) -> TokenResponse:
    if not sophora_refresh_token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="缺少刷新令牌，请重新登录",
        )
    try:
        payload = decode_token(sophora_refresh_token, expected_type="refresh")
        user_id = UUID(payload["sub"])
    except (jwt.PyJWTError, ValueError, KeyError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="刷新令牌无效或已过期，请重新登录",
        ) from exc

    if await is_jti_revoked(payload.get("jti")) or await is_token_revoked_for_user(
        user_id, payload.get("iat")
    ):
        _clear_refresh_cookie(response)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="刷新令牌已失效，请重新登录",
        )

    user = await db.get(User, user_id)
    if not user or not user.is_active:
        _clear_refresh_cookie(response)
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="账号无效或已停用",
        )

    settings = get_settings()
    access = create_access_token(user.id, user.username, user.is_super_admin)
    new_refresh = create_refresh_token(user.id)
    _set_refresh_cookie(response, new_refresh)

    me = await _build_me_response(user, db)
    return TokenResponse(
        access_token=access,
        expires_in=settings.jwt_access_token_expire_minutes * 60,
        user=me,
    )


@router.post("/auth/logout", response_model=MessageResponse)
async def logout(
    response: Response,
    sophora_refresh_token: str | None = Cookie(default=None, alias=REFRESH_COOKIE_NAME),
) -> MessageResponse:
    if sophora_refresh_token:
        try:
            payload = decode_token(sophora_refresh_token, expected_type="refresh")
            jti = payload.get("jti")
            if isinstance(jti, str):
                await revoke_refresh_jti(jti, payload.get("exp"))
        except jwt.PyJWTError:
            pass
    _clear_refresh_cookie(response)
    return MessageResponse(message="已退出登录")


@router.get("/auth/me", response_model=MeResponse)
async def get_me(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> MeResponse:
    return await _build_me_response(user, db)


@router.post("/auth/change-password", response_model=MessageResponse)
async def change_password(
    body: ChangePasswordRequest,
    response: Response,
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> MessageResponse:
    if not verify_password(body.old_password, user.password_hash):
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="原密码不正确")
    user.password_hash = hash_password(body.new_password)
    await db.commit()

    # Revoke all previously issued sessions/tokens, and issue a fresh refresh cookie
    # so the current browser seamlessly rotates its access token on the next request.
    cutoff = await revoke_user_tokens_before(user.id)
    new_refresh = create_refresh_token(user.id, issued_at=cutoff + 0.001)
    _set_refresh_cookie(response, new_refresh)
    return MessageResponse(message="密码修改成功")


# === Global User Management (Super Admin & Chief Editor Read) ===


@router.get("/users", response_model=list[UserResponse])
async def list_users(
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> list[UserResponse]:
    if not user.is_super_admin:
        role_lists = (
            await db.execute(
                select(PublicationMember.roles).where(PublicationMember.user_id == user.id)
            )
        ).scalars().all()
        if not any("chief_editor" in (r or []) for r in role_lists):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="仅系统超管或刊物主编可查看全局用户目录",
            )
    users = (await db.execute(select(User).order_by(User.created_at.asc()))).scalars().all()
    return [UserResponse.model_validate(u) for u in users]


@router.post("/users", response_model=UserResponse, status_code=status.HTTP_201_CREATED)
async def create_user(
    body: UserCreateRequest,
    _admin: User = Depends(require_super_admin),
    db: AsyncSession = Depends(get_db),
) -> UserResponse:
    exists = (
        await db.execute(select(User).where(User.username == body.username))
    ).scalar_one_or_none()
    if exists:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="用户名已存在")
    if body.email:
        email_exists = (
            await db.execute(select(User).where(User.email == body.email))
        ).scalar_one_or_none()
        if email_exists:
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="邮箱已被占用")

    new_user = User(
        username=body.username,
        display_name=body.display_name,
        email=body.email or None,
        password_hash=hash_password(body.password),
        is_super_admin=body.is_super_admin,
        is_active=True,
    )
    db.add(new_user)
    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="用户名或邮箱已被占用"
        ) from exc
    await db.refresh(new_user)
    return UserResponse.model_validate(new_user)


@router.patch("/users/{user_id}", response_model=UserResponse)
async def update_user(
    user_id: UUID,
    body: UserUpdateRequest,
    admin: User = Depends(require_super_admin),
    db: AsyncSession = Depends(get_db),
) -> UserResponse:
    target = await db.get(User, user_id)
    if not target:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="用户不存在")
    if target.id == admin.id and body.is_active is False:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="不能停用当前登录的超管账号"
        )
    if target.id == admin.id and body.is_super_admin is False:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail="不能撤销当前登录账号的超管权限"
        )

    provided = body.model_fields_set
    should_revoke = False

    if body.display_name is not None:
        target.display_name = body.display_name
    if "email" in provided:
        new_email = body.email or None
        if new_email is not None:
            email_exists = (
                await db.execute(
                    select(User).where(User.email == new_email, User.id != target.id)
                )
            ).scalar_one_or_none()
            if email_exists:
                raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="邮箱已被其他账号占用")
        target.email = new_email
    if body.password is not None:
        target.password_hash = hash_password(body.password)
        should_revoke = True
    if body.is_super_admin is not None:
        if target.is_super_admin and not body.is_super_admin:
            should_revoke = True
        target.is_super_admin = body.is_super_admin
    if body.is_active is not None:
        if not body.is_active:
            should_revoke = True
        target.is_active = body.is_active

    try:
        await db.commit()
    except IntegrityError as exc:
        await db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="邮箱已被其他账号占用"
        ) from exc
    await db.refresh(target)

    if should_revoke:
        await revoke_user_tokens_before(target.id)

    return UserResponse.model_validate(target)
