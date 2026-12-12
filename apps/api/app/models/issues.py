from __future__ import annotations

import uuid
from datetime import datetime
from decimal import Decimal
from typing import Any

from sqlalchemy import (
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    UniqueConstraint,
    desc,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.core.database import Base


class Issue(Base):
    __tablename__ = "issues"
    __table_args__ = (UniqueConstraint("publication_id", "issue_code", name="uq_pub_issue_code"),)

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    publication_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("publications.id", ondelete="CASCADE"), nullable=False
    )
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    issue_code: Mapped[str] = mapped_column(String(32), nullable=False)
    status: Mapped[str] = mapped_column(
        String(32), default="planning", server_default="planning", nullable=False
    )
    page_width_mm: Mapped[Decimal] = mapped_column(
        Numeric(6, 2), default=Decimal("210.00"), server_default="210.00", nullable=False
    )
    page_height_mm: Mapped[Decimal] = mapped_column(
        Numeric(6, 2), default=Decimal("297.00"), server_default="297.00", nullable=False
    )
    bleed_mm: Mapped[Decimal] = mapped_column(
        Numeric(4, 2), default=Decimal("3.00"), server_default="3.00", nullable=False
    )
    spine_width_mm: Mapped[Decimal] = mapped_column(
        Numeric(5, 2), default=Decimal("0.00"), server_default="0.00", nullable=False
    )
    toc_mode: Mapped[str] = mapped_column(
        String(32), default="auto_render", server_default="auto_render", nullable=False
    )
    editorial_board_meta: Mapped[dict[str, Any]] = mapped_column(
        JSONB, default=dict, server_default="{}", nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    slots: Mapped[list[IssueSlot]] = relationship(
        back_populates="issue",
        cascade="all, delete-orphan",
        order_by="IssueSlot.sort_order.asc()",
    )


class IssueSlot(Base):
    __tablename__ = "issue_slots"
    __table_args__ = (Index("idx_issue_slots_flatplan", "issue_id", "sort_order"),)

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    issue_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("issues.id", ondelete="CASCADE"), nullable=False
    )
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    section_name: Mapped[str] = mapped_column(String(64), nullable=False)
    slot_type: Mapped[str] = mapped_column(
        String(32), nullable=False
    )  # cover | front_matter | toc | article
    cover_position: Mapped[str | None] = mapped_column(
        String(16), nullable=True
    )  # C1 | C2 | C3 | C4 | FULL_SPREAD
    delivery_structure_mode: Mapped[str] = mapped_column(
        String(32), default="standard", server_default="standard", nullable=False
    )  # standard | p1_blank_p2_cond_cover
    expected_pages: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    count_page_number: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", nullable=False
    )
    suppress_page_number: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default="false", nullable=False
    )
    include_in_toc: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", nullable=False
    )
    submission_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("submissions.id", ondelete="SET NULL"), nullable=True
    )
    designer_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    preflight_profile_id: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True),
        ForeignKey("preflight_profiles.id", ondelete="SET NULL"),
        nullable=True,
    )
    status: Mapped[str] = mapped_column(
        String(32), default="empty", server_default="empty", nullable=False
    )
    computed_start_page: Mapped[int | None] = mapped_column(Integer, nullable=True)
    current_delivery_id: Mapped[uuid.UUID | None] = mapped_column(UUID(as_uuid=True), nullable=True)

    issue: Mapped[Issue] = relationship(back_populates="slots")
    deliveries: Mapped[list[SlotDelivery]] = relationship(
        back_populates="slot",
        cascade="all, delete-orphan",
        order_by="SlotDelivery.version_num.desc()",
    )


class SlotDelivery(Base):
    __tablename__ = "slot_deliveries"
    __table_args__ = (Index("idx_slot_deliveries_version", "slot_id", desc("version_num")),)

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    slot_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("issue_slots.id", ondelete="CASCADE"), nullable=False
    )
    version_num: Mapped[int] = mapped_column(Integer, nullable=False)
    source_type: Mapped[str] = mapped_column(String(24), nullable=False)  # pdf | indd_archive
    source_file_key: Mapped[str] = mapped_column(String(255), nullable=False)
    normalized_pdf_key: Mapped[str | None] = mapped_column(String(255), nullable=True)
    thumbnails_meta: Mapped[list[dict[str, Any]]] = mapped_column(
        JSONB, default=list, server_default="[]", nullable=False
    )
    geometry_meta: Mapped[dict[str, Any] | None] = mapped_column(JSONB, nullable=True)
    preflight_report: Mapped[list[dict[str, Any]] | None] = mapped_column(JSONB, nullable=True)
    preflight_passed: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default="false", nullable=False
    )
    uploaded_by: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    slot: Mapped[IssueSlot] = relationship(back_populates="deliveries")
    annotations: Mapped[list[ProofreadAnnotation]] = relationship(
        back_populates="delivery",
        cascade="all, delete-orphan",
        order_by="ProofreadAnnotation.created_at.asc()",
    )


class ProofreadAnnotation(Base):
    __tablename__ = "proofread_annotations"
    __table_args__ = (Index("idx_annotations_open_check", "delivery_id", "status"),)

    id: Mapped[uuid.UUID] = mapped_column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    delivery_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("slot_deliveries.id", ondelete="CASCADE"), nullable=False
    )
    page_number: Mapped[int] = mapped_column(Integer, nullable=False)
    bbox: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    comment: Mapped[str] = mapped_column(Text, nullable=False)
    status: Mapped[str] = mapped_column(
        String(24), default="open", server_default="open", nullable=False
    )  # open | fixed | verified
    author_id: Mapped[uuid.UUID] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id"), nullable=False
    )
    resolved_by: Mapped[uuid.UUID | None] = mapped_column(
        UUID(as_uuid=True), ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )

    delivery: Mapped[SlotDelivery] = relationship(back_populates="annotations")
