from datetime import datetime
from typing import Any
import uuid

from sqlalchemy import (
    JSON,
    Boolean,
    DateTime,
    Enum as SAEnum,
    ForeignKey,
    Index,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base, uuid_pk
from app.models.enums import (
    SyncConflictCode,
    SyncConflictStatus,
    SyncEntityType,
    SyncMutationStatus,
)

JsonPayload = JSON().with_variant(JSONB(), "postgresql")


class SyncMutationsLog(Base):
    __tablename__ = "sync_mutations_log"
    __table_args__ = (
        UniqueConstraint(
            "tenant_id",
            "mutation_id",
            name="uq_sync_mutations_log_tenant_mutation",
        ),
        Index(
            "ix_sync_mutations_log_tenant_branch_time",
            "tenant_id",
            "branch_id",
            "processed_at",
        ),
        Index("ix_sync_mutations_log_client_uuid", "tenant_id", "client_uuid"),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    device_id: Mapped[str] = mapped_column(String(120), nullable=False)
    mutation_id: Mapped[uuid.UUID] = mapped_column(nullable=False)
    entity_type: Mapped[SyncEntityType] = mapped_column(
        SAEnum(SyncEntityType, native_enum=False, length=32), nullable=False
    )
    action: Mapped[str] = mapped_column(String(64), nullable=False)
    status: Mapped[SyncMutationStatus] = mapped_column(
        SAEnum(SyncMutationStatus, native_enum=False, length=32), nullable=False
    )
    server_entity_id: Mapped[uuid.UUID | None] = mapped_column(nullable=True)
    client_uuid: Mapped[uuid.UUID | None] = mapped_column(nullable=True)
    resolution_note: Mapped[str | None] = mapped_column(Text, nullable=True)
    device_created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False
    )
    processed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class SyncConflict(Base):
    __tablename__ = "sync_conflicts"
    __table_args__ = (
        Index(
            "ix_sync_conflicts_tenant_branch_status",
            "tenant_id",
            "branch_id",
            "status",
        ),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    device_id: Mapped[str] = mapped_column(String(120), nullable=False)
    mutation_id: Mapped[uuid.UUID] = mapped_column(nullable=False, index=True)
    entity_type: Mapped[str] = mapped_column(String(32), nullable=False)
    client_uuid: Mapped[uuid.UUID] = mapped_column(nullable=False)
    conflict_code: Mapped[SyncConflictCode] = mapped_column(
        SAEnum(SyncConflictCode, native_enum=False, length=32), nullable=False
    )
    local_payload: Mapped[dict[str, Any]] = mapped_column(JsonPayload, nullable=False)
    server_snapshot: Mapped[dict[str, Any]] = mapped_column(JsonPayload, nullable=False)
    status: Mapped[SyncConflictStatus] = mapped_column(
        SAEnum(SyncConflictStatus, native_enum=False, length=32),
        nullable=False,
        default=SyncConflictStatus.OPEN,
    )
    resolved_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    resolved_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    notes: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )


class BranchHub(Base):
    __tablename__ = "branch_hubs"
    __table_args__ = (
        Index("ix_branch_hubs_tenant_branch", "tenant_id", "branch_id"),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    hub_name: Mapped[str] = mapped_column(String(120), nullable=False)
    hub_token_hash: Mapped[str] = mapped_column(String(64), nullable=False, unique=True)
    last_seen_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    last_pull_cursor: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
