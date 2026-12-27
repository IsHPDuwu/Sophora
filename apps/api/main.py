from __future__ import annotations

import logging
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request, Response
from fastapi.middleware.cors import CORSMiddleware

from app.api.v1 import assets, auth, exports, issues, preflight, publications, slots, submissions
from app.core.config import get_settings
from app.core.database import AsyncSessionLocal, engine
from app.core.security import close_redis_client
from app.services.bootstrap import bootstrap_system

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger(__name__)


def _warn_if_insecure_secrets() -> None:
    cfg = get_settings()
    if cfg.app_env != "production":
        return
    if (
        len(cfg.jwt_secret_key) < 32
        or cfg.jwt_secret_key.startswith("dev-insecure")
        or "CHANGE_ME" in cfg.jwt_secret_key
    ):
        logger.warning("SECURITY WARNING: JWT_SECRET_KEY is weak or still using a default placeholder")
    if (
        len(cfg.onlyoffice_jwt_secret) < 16
        or cfg.onlyoffice_jwt_secret.startswith("dev-insecure")
        or "CHANGE_ME" in cfg.onlyoffice_jwt_secret
    ):
        logger.warning(
            "SECURITY WARNING: ONLYOFFICE_JWT_SECRET is weak or still using a default placeholder"
        )


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    _warn_if_insecure_secrets()
    async with AsyncSessionLocal() as db:
        await bootstrap_system(db)
    logger.info("Sophora Press API startup bootstrap completed")
    try:
        yield
    finally:
        await close_redis_client()
        await engine.dispose()


settings = get_settings()

app = FastAPI(
    title="槐序 · Sophora Press API",
    version="1.0.0",
    description="刊物编辑部全生命周期自动化协作与排印工作台后端接口",
    lifespan=lifespan,
    openapi_url="/openapi.json",
    docs_url="/api/docs",
    redoc_url="/api/redoc",
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=[
        "Authorization",
        "Content-Type",
        "X-Publication-ID",
        "Accept",
        "Origin",
        "X-Requested-With",
    ],
    expose_headers=["Content-Disposition"],
)


@app.middleware("http")
async def add_security_headers(
    request: Request,
    call_next: Callable[[Request], Awaitable[Response]],
) -> Response:
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    return response


API_PREFIX = "/api/v1"
app.include_router(auth.router, prefix=API_PREFIX)
app.include_router(publications.router, prefix=API_PREFIX)
app.include_router(assets.router, prefix=API_PREFIX)
app.include_router(preflight.router, prefix=API_PREFIX)
app.include_router(submissions.router, prefix=API_PREFIX)
app.include_router(issues.router, prefix=API_PREFIX)
app.include_router(slots.router, prefix=API_PREFIX)
app.include_router(exports.router, prefix=API_PREFIX)


@app.get("/api/v1/health", tags=["health"])
async def health_check() -> dict[str, str]:
    return {"status": "ok", "service": "sophora-api"}
