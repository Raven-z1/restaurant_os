from datetime import datetime
from decimal import Decimal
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

from app.db.base import Base, MoneyNumeric, ZERO_MONEY, uuid_pk
from app.models.enums import BillStatus, PaymentMethod, ShiftStatus, SplitType


class Bill(Base):
    __tablename__ = "bills"
    __table_args__ = (
        UniqueConstraint("tenant_id", "client_uuid", name="uq_bills_tenant_client_uuid"),
        Index("ix_bills_tenant_branch", "tenant_id", "branch_id"),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    session_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("table_sessions.id", ondelete="CASCADE"), nullable=False, index=True
    )
    client_uuid: Mapped[uuid.UUID | None] = mapped_column(nullable=True)
    bill_number: Mapped[str] = mapped_column(String(50), nullable=False)
    subtotal: Mapped[Decimal] = mapped_column(MoneyNumeric, nullable=False)
    discount_amount: Mapped[Decimal] = mapped_column(
        MoneyNumeric, nullable=False, default=ZERO_MONEY
    )
    service_charge: Mapped[Decimal] = mapped_column(
        MoneyNumeric, nullable=False, default=ZERO_MONEY
    )
    tax_amount: Mapped[Decimal] = mapped_column(
        MoneyNumeric, nullable=False, default=ZERO_MONEY
    )
    grand_total: Mapped[Decimal] = mapped_column(MoneyNumeric, nullable=False)
    status: Mapped[BillStatus] = mapped_column(
        SAEnum(BillStatus, native_enum=False, length=32),
        nullable=False,
        default=BillStatus.UNPAID,
    )
    split_type: Mapped[SplitType] = mapped_column(
        SAEnum(SplitType, native_enum=False, length=32),
        nullable=False,
        default=SplitType.FULL,
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    paid_at: Mapped[datetime | None] = mapped_column(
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

    items: Mapped[list["BillItem"]] = relationship(
        back_populates="bill", cascade="all, delete-orphan"
    )
    payments: Mapped[list["Payment"]] = relationship(back_populates="bill")


class BillItem(Base):
    __tablename__ = "bill_items"

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    bill_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("bills.id", ondelete="CASCADE"), nullable=False, index=True
    )
    order_item_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("order_items.id", ondelete="SET NULL"), nullable=True
    )
    description: Mapped[str] = mapped_column(String(255), nullable=False)
    quantity: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
    line_total: Mapped[Decimal] = mapped_column(MoneyNumeric, nullable=False)

    bill: Mapped["Bill"] = relationship(back_populates="items")


class CashShift(Base):
    __tablename__ = "cash_shifts"
    __table_args__ = (Index("ix_cash_shifts_tenant_branch", "tenant_id", "branch_id"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    opened_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="RESTRICT"), nullable=False
    )
    closed_by: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), nullable=True
    )
    opening_cash: Mapped[Decimal] = mapped_column(
        MoneyNumeric, nullable=False, default=ZERO_MONEY
    )
    expected_cash: Mapped[Decimal] = mapped_column(
        MoneyNumeric, nullable=False, default=ZERO_MONEY
    )
    counted_cash: Mapped[Decimal | None] = mapped_column(MoneyNumeric, nullable=True)
    variance: Mapped[Decimal | None] = mapped_column(MoneyNumeric, nullable=True)
    total_kbzpay: Mapped[Decimal] = mapped_column(
        MoneyNumeric, nullable=False, default=ZERO_MONEY
    )
    total_wavepay: Mapped[Decimal] = mapped_column(
        MoneyNumeric, nullable=False, default=ZERO_MONEY
    )
    total_card: Mapped[Decimal] = mapped_column(
        MoneyNumeric, nullable=False, default=ZERO_MONEY
    )
    status: Mapped[ShiftStatus] = mapped_column(
        SAEnum(ShiftStatus, native_enum=False, length=32),
        nullable=False,
        default=ShiftStatus.OPEN,
    )
    opened_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
    closed_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), nullable=True
    )


class Payment(Base):
    __tablename__ = "payments"
    __table_args__ = (
        UniqueConstraint("tenant_id", "client_uuid", name="uq_payments_tenant_client_uuid"),
        Index("ix_payments_tenant_branch", "tenant_id", "branch_id"),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    bill_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("bills.id", ondelete="RESTRICT"), nullable=False, index=True
    )
    shift_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("cash_shifts.id", ondelete="SET NULL"), nullable=True, index=True
    )
    client_uuid: Mapped[uuid.UUID | None] = mapped_column(nullable=True)
    method: Mapped[PaymentMethod] = mapped_column(
        SAEnum(PaymentMethod, native_enum=False, length=32), nullable=False
    )
    amount: Mapped[Decimal] = mapped_column(MoneyNumeric, nullable=False)
    reference_no: Mapped[str | None] = mapped_column(String(120), nullable=True)
    received_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    bill: Mapped["Bill"] = relationship(back_populates="payments")
