from __future__ import annotations

import asyncio
import logging
import secrets
import time
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import UUID

import jwt
import redis.asyncio as aioredis
from argon2 import PasswordHasher
from argon2.exceptions import VerifyMismatchError

from app.core.config import get_settings

logger = logging.getLogger(__name__)

_ph = PasswordHasher()
# Pre-computed dummy hash for constant-time login rejection when username does not exist
_DUMMY_PASSWORD_HASH = _ph.hash("sophora-dummy-timing-guard-password")

_redis_client: aioredis.Redis | None = None
_redis_loop: asyncio.AbstractEventLoop | None = None

_REVOKED_JTI_PREFIX = "sophora:auth:revoked_jti:"
_REVOKED_BEFORE_PREFIX = "sophora:auth:revoked_before:"


def hash_password(password: str) -> str:
    return _ph.hash(password)


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return _ph.verify(password_hash, password)
    except VerifyMismatchError:
        return False
    except Exception:
        return False


def verify_dummy_password(password: str) -> None:
    verify_password(password, _DUMMY_PASSWORD_HASH)


def password_needs_rehash(password_hash: str) -> bool:
    try:
        return _ph.check_needs_rehash(password_hash)
    except Exception:
        return False


def create_access_token(
    user_id: UUID,
    username: str,
    is_super_admin: bool,
    issued_at: float | None = None,
) -> str:
    settings = get_settings()
    now_ts = issued_at if issued_at is not None else time.time()
    expire = datetime.fromtimestamp(now_ts, tz=UTC) + timedelta(
        minutes=settings.jwt_access_token_expire_minutes
    )
    payload: dict[str, Any] = {
        "sub": str(user_id),
        "username": username,
        "is_super_admin": is_super_admin,
        "type": "access",
        "iat": now_ts,
        "exp": expire,
    }
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)


def create_refresh_token(user_id: UUID, issued_at: float | None = None) -> str:
    settings = get_settings()
    now_ts = issued_at if issued_at is not None else time.time()
    expire = datetime.fromtimestamp(now_ts, tz=UTC) + timedelta(
        days=settings.jwt_refresh_token_expire_days
    )
    payload: dict[str, Any] = {
        "sub": str(user_id),
        "type": "refresh",
        "jti": secrets.token_hex(16),
        "iat": now_ts,
        "exp": expire,
    }
    return jwt.encode(payload, settings.jwt_secret_key, algorithm=settings.jwt_algorithm)


def decode_token(token: str, expected_type: str) -> dict[str, Any]:
    settings = get_settings()
    payload = jwt.decode(
        token,
        settings.jwt_secret_key,
        algorithms=[settings.jwt_algorithm],
        options={"require": ["exp", "sub", "type", "iat"]},
    )
    if payload.get("type") != expected_type:
        raise jwt.InvalidTokenError("Unexpected token type")
    return payload


def generate_magic_token() -> str:
    return secrets.token_urlsafe(36)


async def get_redis_client() -> aioredis.Redis:
    """Return a loop-bound async Redis client reusing a shared pool per event loop."""
    global _redis_client, _redis_loop
    loop = asyncio.get_running_loop()
    if _redis_client is None or _redis_loop is not loop:
        settings = get_settings()
        _redis_client = aioredis.from_url(
            settings.redis_url,
            decode_responses=True,
            socket_connect_timeout=2.0,
            socket_timeout=2.0,
        )
        _redis_loop = loop
    return _redis_client


async def close_redis_client() -> None:
    global _redis_client, _redis_loop
    client = _redis_client
    _redis_client = None
    _redis_loop = None
    if client is not None:
        try:
            await client.aclose()
        except Exception as exc:  # noqa: BLE001
            logger.warning("Failed to close Redis client cleanly: %s", exc)


async def revoke_refresh_jti(jti: str, exp_ts: float | int | None) -> None:
    if not jti:
        return
    ttl = max(60, int(float(exp_ts) - time.time()) + 5) if exp_ts is not None else 86400 * 7
    try:
        client = await get_redis_client()
        await client.set(f"{_REVOKED_JTI_PREFIX}{jti}", "1", ex=ttl)
    except Exception as exc:  # noqa: BLE001
        logger.warning("Failed to revoke refresh token jti in Redis: %s", exc)


async def is_jti_revoked(jti: str | None) -> bool:
    if not jti:
        return False
    try:
        client = await get_redis_client()
        return bool(await client.exists(f"{_REVOKED_JTI_PREFIX}{jti}"))
    except Exception as exc:  # noqa: BLE001
        logger.warning("Failed to check revoked jti in Redis: %s", exc)
        return False


async def revoke_user_tokens_before(user_id: UUID, cutoff_ts: float | None = None) -> float:
    """Invalidate all tokens for `user_id` whose `iat < cutoff_ts`."""
    ts = cutoff_ts if cutoff_ts is not None else time.time()
    settings = get_settings()
    ttl = max(3600, settings.jwt_refresh_token_expire_days * 86400 + 60)
    try:
        client = await get_redis_client()
        await client.set(f"{_REVOKED_BEFORE_PREFIX}{user_id}", f"{ts:.6f}", ex=ttl)
    except Exception as exc:  # noqa: BLE001
        logger.warning("Failed to store token revocation timestamp for user %s: %s", user_id, exc)
    return ts


async def is_token_revoked_for_user(user_id: UUID, iat_val: Any) -> bool:
    try:
        client = await get_redis_client()
        raw = await client.get(f"{_REVOKED_BEFORE_PREFIX}{user_id}")
        if raw is None:
            return False
        cutoff = float(raw)
        if iat_val is None:
            return True
        return float(iat_val) < cutoff
    except Exception as exc:  # noqa: BLE001
        logger.warning("Failed to check token revocation for user %s: %s", user_id, exc)
        return False
