from decimal import Decimal
import uuid

from sqlalchemy import CheckConstraint, ForeignKey, Index
from sqlalchemy.orm import Mapped, mapped_column

from app.db.base import Base, PctNumeric, QtyNumeric, ZERO_MONEY, uuid_pk


class RecipeItem(Base):
    __tablename__ = "recipe_items"
    __table_args__ = (
        CheckConstraint(
            "(menu_item_id IS NOT NULL AND modifier_option_id IS NULL) OR "
            "(menu_item_id IS NULL AND modifier_option_id IS NOT NULL)",
            name="recipe_items_exactly_one_target",
        ),
        Index("ix_recipe_items_tenant_menu", "tenant_id", "menu_item_id"),
        Index("ix_recipe_items_tenant_modifier", "tenant_id", "modifier_option_id"),
    )

    id: Mapped[uuid.UUID] = uuid_pk()
    tenant_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("tenants.id", ondelete="CASCADE"), nullable=False, index=True
    )
    menu_item_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("menu_items.id", ondelete="CASCADE"), nullable=True
    )
    modifier_option_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("modifier_options.id", ondelete="CASCADE"), nullable=True
    )
    ingredient_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("ingredients.id", ondelete="RESTRICT"), nullable=False, index=True
    )
    qty_base: Mapped[Decimal] = mapped_column(QtyNumeric, nullable=False)
    yield_loss_pct: Mapped[Decimal] = mapped_column(
        PctNumeric, nullable=False, default=ZERO_MONEY
    )
