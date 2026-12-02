from datetime import datetime
import uuid

from sqlalchemy import (
    DateTime,
    Enum as SAEnum,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.base import Base, uuid_pk
from app.models.enums import SessionStatus, TableStatus


class FloorZone(Base):
    __tablename__ = "floor_zones"
    __table_args__ = (Index("ix_floor_zones_tenant_branch", "tenant_id", "branch_id"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    sort_order: Mapped[int] = mapped_column(Integer, nullable=False, default=0)

    tables: Mapped[list["DiningTable"]] = relationship(
        back_populates="floor_zone", cascade="all, delete-orphan"
    )


class TableSession(Base):
    __tablename__ = "table_sessions"
    __table_args__ = (
        UniqueConstraint(
            "tenant_id", "client_uuid", name="uq_table_sessions_tenant_client_uuid"
        ),
        Index("ix_table_sessions_tenant_branch", "tenant_id", "branch_id"),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    client_uuid: Mapped[uuid.UUID | None] = mapped_column(nullable=True)
    status: Mapped[SessionStatus] = mapped_column(
        SAEnum(SessionStatus, native_enum=False, length=32),
        nullable=False,
        default=SessionStatus.OPEN,
    )
    guest_count: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    opened_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="RESTRICT"), nullable=False
    )
    opened_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    closed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
        index=True,
    )
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default=text("1")
    )

    tables: Mapped[list["DiningTable"]] = relationship(back_populates="active_session")


class DiningTable(Base):
    __tablename__ = "dining_tables"
    __table_args__ = (Index("ix_dining_tables_tenant_branch", "tenant_id", "branch_id"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    floor_zone_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("floor_zones.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(80), nullable=False)
    capacity: Mapped[int] = mapped_column(Integer, nullable=False, default=4)
    pos_x: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    pos_y: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    status: Mapped[TableStatus] = mapped_column(
        SAEnum(TableStatus, native_enum=False, length=32),
        nullable=False,
        default=TableStatus.AVAILABLE,
    )
    active_session_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("table_sessions.id", ondelete="SET NULL"), nullable=True, index=True
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
        index=True,
    )
    version: Mapped[int] = mapped_column(
        Integer, nullable=False, default=1, server_default=text("1")
    )

    floor_zone: Mapped["FloorZone"] = relationship(back_populates="tables")
    active_session: Mapped["TableSession | None"] = relationship(back_populates="tables")
