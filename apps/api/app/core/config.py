from functools import lru_cache
from pathlib import Path
from typing import Literal

from pydantic_settings import BaseSettings, SettingsConfigDict

REPO_ROOT = Path(__file__).resolve().parents[4]
ENV_FILE = REPO_ROOT / ".env"


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(ENV_FILE),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # Application
    app_env: str = "production"
    app_url: str = "https://sop.hpdnya.com"
    api_host: str = "127.0.0.1"
    api_port: int = 8100

    # Auth / JWT
    jwt_secret_key: str = "dev-insecure-secret-change-me"
    jwt_algorithm: Literal["HS256", "HS384", "HS512"] = "HS256"
    jwt_access_token_expire_minutes: int = 15
    jwt_refresh_token_expire_days: int = 7
    cookie_secure: bool = True

    # Upload guardrails
    max_direct_upload_bytes: int = 200 * 1024 * 1024

    # Bootstrap Super Admin
    initial_super_admin_user: str = "admin"
    initial_super_admin_password: str = "ChangeMeNow123!"
    initial_super_admin_display_name: str = "系统管理员"

    # Database
    database_url: str = "postgresql+asyncpg://sophora:sophora@127.0.0.1:15432/sophora"

    # Redis & Celery
    redis_url: str = "redis://127.0.0.1:16379/0"
    celery_broker_url: str = "redis://127.0.0.1:16379/0"
    celery_result_backend: str = "redis://127.0.0.1:16379/1"

    # MinIO / S3
    s3_internal_endpoint: str = "http://127.0.0.1:19000"
    s3_public_endpoint: str = "https://storage.sop.hpdnya.com"
    s3_access_key: str = "sophora_minio"
    s3_secret_key: str = "sophora_minio_secret"
    s3_region: str = "us-east-1"
    s3_bucket_archive: str = "sophora-archive"
    s3_bucket_drafts: str = "sophora-drafts"
    s3_bucket_cache: str = "sophora-cache"

    # CORS
    cors_origins: str = "https://sop.hpdnya.com"

    # Sandbox
    sandbox_image: str = "sophora-sandbox:latest"
    sandbox_timeout_seconds: int = 5
    sandbox_memory_limit: str = "256m"
    sandbox_cpus: float = 0.5

    # Fonts
    sophora_fonts_dir: str = "/usr/local/share/fonts/sophora"

    # OnlyOffice Docs
    onlyoffice_public_url: str = "https://sop.hpdnya.com/onlyoffice"
    onlyoffice_internal_url: str = "http://127.0.0.1:8088"
    onlyoffice_jwt_secret: str = "dev-insecure-onlyoffice-secret"

    @property
    def cors_origin_list(self) -> list[str]:
        return [
            o.strip().rstrip("/")
            for o in self.cors_origins.split(",")
            if o.strip() and o.strip() != "*"
        ]

    @property
    def presets_dir(self) -> Path:
        return REPO_ROOT / "packages" / "sandbox-presets"


@lru_cache
def get_settings() -> Settings:
    return Settings()
