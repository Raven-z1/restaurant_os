from datetime import datetime
import uuid

from sqlalchemy import (
    Boolean,
    DateTime,
    Enum as SAEnum,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    func,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base, uuid_pk
from app.models.enums import (
    PrintJobStatus,
    PrintJobType,
    PrinterConnectionType,
    PrinterRole,
)


class Printer(Base):
    __tablename__ = "printers"
    __table_args__ = (Index("ix_printers_tenant_branch", "tenant_id", "branch_id"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    name: Mapped[str] = mapped_column(String(120), nullable=False)
    connection_type: Mapped[PrinterConnectionType] = mapped_column(
        SAEnum(PrinterConnectionType, native_enum=False, length=32), nullable=False
    )
    ip_address: Mapped[str | None] = mapped_column(String(64), nullable=True)
    tcp_port: Mapped[int] = mapped_column(Integer, nullable=False, default=9100)
    bt_mac_address: Mapped[str | None] = mapped_column(String(64), nullable=True)
    bt_device_name: Mapped[str | None] = mapped_column(String(120), nullable=True)
    paper_width_mm: Mapped[int] = mapped_column(Integer, nullable=False, default=80)
    role: Mapped[PrinterRole] = mapped_column(
        SAEnum(PrinterRole, native_enum=False, length=32), nullable=False
    )
    auto_cut: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    open_cash_drawer: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False
    )
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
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


class PrintJob(Base):
    __tablename__ = "print_jobs"
    __table_args__ = (Index("ix_print_jobs_tenant_branch", "tenant_id", "branch_id"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    printer_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("printers.id", ondelete="SET NULL"), nullable=True, index=True
    )
    job_type: Mapped[PrintJobType] = mapped_column(
        SAEnum(PrintJobType, native_enum=False, length=32), nullable=False
    )
    reference_id: Mapped[uuid.UUID] = mapped_column(nullable=False, index=True)
    status: Mapped[PrintJobStatus] = mapped_column(
        SAEnum(PrintJobStatus, native_enum=False, length=32),
        nullable=False,
        default=PrintJobStatus.PENDING,
    )
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    attempts: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
