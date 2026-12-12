from __future__ import annotations

import json
import logging

from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import get_settings
from app.core.security import hash_password
from app.core.storage import get_storage
from app.models.preflight import PreflightRule
from app.models.users import User

logger = logging.getLogger(__name__)


async def bootstrap_system(db: AsyncSession) -> None:
    """Initialize MinIO buckets, initial super admin (if users empty), and 7 builtin sandbox rules."""
    settings = get_settings()

    # Prevent multi-worker startup race using PostgreSQL transaction-scoped advisory lock
    await db.execute(text("SELECT pg_advisory_xact_lock(78234192)"))

    # 1. Ensure MinIO buckets & policies
    try:
        get_storage().ensure_buckets()
    except Exception as exc:  # noqa: BLE001
        logger.error("Failed to ensure MinIO buckets during bootstrap: %s", exc)

    # 2. Create initial super admin if users table is completely empty
    user_count = (await db.execute(select(func.count(User.id)))).scalar_one()
    if user_count == 0:
        admin = User(
            username=settings.initial_super_admin_user,
            display_name=settings.initial_super_admin_display_name,
            email=None,
            password_hash=hash_password(settings.initial_super_admin_password),
            is_super_admin=True,
            is_active=True,
        )
        db.add(admin)
        await db.flush()
        logger.info("Bootstrapped initial super admin user: %s", admin.username)

    # 3. Sync 7 official builtin preflight preset scripts from packages/sandbox-presets
    presets_dir = settings.presets_dir
    manifest_path = presets_dir / "manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        for entry in manifest:
            script_path = presets_dir / entry["filename"]
            if not script_path.exists():
                logger.warning("Preset script missing: %s", script_path)
                continue
            script_code = script_path.read_text(encoding="utf-8")
            stmt = select(PreflightRule).where(
                PreflightRule.code == entry["code"],
                PreflightRule.is_builtin.is_(True),
            )
            existing = (await db.execute(stmt)).scalar_one_or_none()
            if existing is None:
                db.add(
                    PreflightRule(
                        publication_id=None,
                        code=entry["code"],
                        name=entry["name"],
                        description=entry.get("description"),
                        target_type=entry["target_type"],
                        is_builtin=True,
                        parent_rule_id=None,
                        script_code=script_code,
                        default_severity=entry.get("default_severity", "ERROR"),
                        created_by=None,
                    )
                )
                logger.info("Inserted builtin preflight preset: %s", entry["code"])
            else:
                existing.name = entry["name"]
                existing.description = entry.get("description")
                existing.target_type = entry["target_type"]
                existing.script_code = script_code
                existing.default_severity = entry.get("default_severity", "ERROR")
    else:
        logger.warning("Presets manifest not found at %s", manifest_path)

    await db.commit()
