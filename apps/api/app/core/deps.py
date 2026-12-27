from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from uuid import UUID

import jwt
from fastapi import Depends, Header, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_db
from app.core.security import decode_token, is_token_revoked_for_user
from app.models.users import Publication, PublicationMember, User

bearer_scheme = HTTPBearer(auto_error=False)

VALID_ROLES = frozenset({"chief_editor", "text_editor", "designer", "proofreader"})
_BEARER_HEADERS = {"WWW-Authenticate": "Bearer"}


@dataclass
class PublicationContext:
    user: User
    publication: Publication
    roles: set[str]

    @property
    def is_super_admin(self) -> bool:
        return self.user.is_super_admin

    def has_any_role(self, *allowed: str) -> bool:
        if self.user.is_super_admin:
            return True
        return bool(self.roles.intersection(allowed))


async def get_current_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    db: AsyncSession = Depends(get_db),
) -> User:
    if not credentials or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="未提供访问令牌，请先登录",
            headers=_BEARER_HEADERS,
        )
    try:
        payload = decode_token(credentials.credentials, expected_type="access")
        user_id = UUID(payload["sub"])
    except (jwt.PyJWTError, ValueError, KeyError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="访问令牌无效或已过期",
            headers=_BEARER_HEADERS,
        ) from exc

    if await is_token_revoked_for_user(user_id, payload.get("iat")):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="登录凭证已失效，请重新登录",
            headers=_BEARER_HEADERS,
        )

    user = await db.get(User, user_id)
    if not user or not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="账号不存在或已被停用",
            headers=_BEARER_HEADERS,
        )
    return user


async def require_super_admin(user: User = Depends(get_current_user)) -> User:
    if not user.is_super_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="仅系统超级管理员可执行此操作",
        )
    return user


async def get_publication_context(
    x_publication_id: str | None = Header(default=None, alias="X-Publication-ID"),
    user: User = Depends(get_current_user),
    db: AsyncSession = Depends(get_db),
) -> PublicationContext:
    if not x_publication_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="缺少请求头 X-Publication-ID，请先选择刊物工作空间",
        )
    try:
        pub_id = UUID(x_publication_id)
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="X-Publication-ID 格式无效",
        ) from exc

    publication = await db.get(Publication, pub_id)
    if not publication:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="指定刊物工作空间不存在",
        )

    stmt = select(PublicationMember).where(
        PublicationMember.publication_id == pub_id,
        PublicationMember.user_id == user.id,
    )
    membership = (await db.execute(stmt)).scalar_one_or_none()

    if membership is None and not user.is_super_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="您无权访问该刊物工作空间",
        )

    roles = set(membership.roles or []) if membership else set()
    if user.is_super_admin:
        roles = roles.union(VALID_ROLES)

    return PublicationContext(user=user, publication=publication, roles=roles)


def require_pub_roles(*allowed_roles: str) -> Callable[..., PublicationContext]:
    async def _checker(
        ctx: PublicationContext = Depends(get_publication_context),
    ) -> PublicationContext:
        if not ctx.has_any_role(*allowed_roles):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"权限不足：需要以下角色之一 {', '.join(allowed_roles)}",
            )
        return ctx

    return _checker
