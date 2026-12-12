from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from app.api.v1 import assets, auth, exports, issues, preflight, publications, slots, submissions
from app.core.config import get_settings
from app.core.database import AsyncSessionLocal
from app.services.bootstrap import bootstrap_system

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
)
logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    async with AsyncSessionLocal() as db:
        await bootstrap_system(db)
    logger.info("Sophora Press API startup bootstrap completed")
    yield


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
    allow_methods=["*"],
    allow_headers=["*"],
)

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
