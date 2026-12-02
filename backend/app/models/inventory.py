from datetime import datetime
from decimal import Decimal
import uuid

from sqlalchemy import (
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
from sqlalchemy.orm import Mapped, mapped_column, relationship

from app.db.base import (
    Base,
    FinanceMoneyNumeric,
    QtyNumeric,
    ZERO_QTY,
    uuid_pk,
)
from app.models.enums import BaseUnit, StockMovementType


class Ingredient(Base):
    __tablename__ = "ingredients"
    __table_args__ = (Index("ix_ingredients_tenant_category", "tenant_id", "category"),)

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    sku: Mapped[str | None] = mapped_column(String(80), nullable=True)
    category: Mapped[str] = mapped_column(String(100), nullable=False)
    base_unit: Mapped[BaseUnit] = mapped_column(
        SAEnum(
            BaseUnit,
            values_callable=lambda obj: [e.value for e in obj],
            native_enum=False,
            length=16,
        ),
        nullable=False,
    )
    low_stock_threshold: Mapped[Decimal] = mapped_column(
        QtyNumeric, nullable=False, default=ZERO_QTY
    )
    is_active: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )

    uoms: Mapped[list["IngredientUom"]] = relationship(
        back_populates="ingredient", cascade="all, delete-orphan"
    )


class IngredientUom(Base):
    __tablename__ = "ingredient_uoms"
    __table_args__ = (
        UniqueConstraint(
            "ingredient_id", "unit_name", name="uq_ingredient_uoms_ingredient_unit"
        ),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    ingredient_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("ingredients.id", ondelete="CASCADE"), nullable=False, index=True
    )
    unit_name: Mapped[str] = mapped_column(String(100), nullable=False)
    to_base_factor: Mapped[Decimal] = mapped_column(QtyNumeric, nullable=False)

    ingredient: Mapped["Ingredient"] = relationship(back_populates="uoms")


class BranchStock(Base):
    __tablename__ = "branch_stocks"
    __table_args__ = (
        UniqueConstraint(
            "branch_id", "ingredient_id", name="uq_branch_stocks_branch_ingredient"
        ),
        Index("ix_branch_stocks_tenant_branch", "tenant_id", "branch_id"),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    ingredient_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("ingredients.id", ondelete="CASCADE"), nullable=False, index=True
    )
    on_hand_qty: Mapped[Decimal] = mapped_column(
        QtyNumeric, nullable=False, default=ZERO_QTY
    )
    avg_unit_cost: Mapped[Decimal] = mapped_column(
        QtyNumeric, nullable=False, default=ZERO_QTY
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        nullable=False,
        server_default=func.now(),
        onupdate=func.now(),
    )


class StockMovement(Base):
    __tablename__ = "stock_movements"
    __table_args__ = (
        Index(
            "ix_stock_movements_tenant_branch_created",
            "tenant_id",
            "branch_id",
            "created_at",
        ),
        Index(
            "ix_stock_movements_ingredient",
            "tenant_id",
            "branch_id",
            "ingredient_id",
        ),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False
    )
    branch_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("branches.id", ondelete="CASCADE"), nullable=False
    )
    ingredient_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("ingredients.id", ondelete="RESTRICT"), nullable=False
    )
    movement_type: Mapped[StockMovementType] = mapped_column(
        SAEnum(StockMovementType, native_enum=False, length=32), nullable=False
    )
    qty_delta: Mapped[Decimal] = mapped_column(QtyNumeric, nullable=False)
    unit_cost_snapshot: Mapped[Decimal] = mapped_column(QtyNumeric, nullable=False)
    total_cost: Mapped[Decimal] = mapped_column(FinanceMoneyNumeric, nullable=False)
    reference_type: Mapped[str | None] = mapped_column(String(32), nullable=True)
    reference_id: Mapped[uuid.UUID | None] = mapped_column(nullable=True)
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_by: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="RESTRICT"), nullable=False
    )
    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), nullable=False, server_default=func.now()
    )
