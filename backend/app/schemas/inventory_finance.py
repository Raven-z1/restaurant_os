from datetime import date, datetime
from decimal import Decimal
import uuid

from pydantic import BaseModel, ConfigDict, Field

from app.models.enums import (
    BaseUnit,
    ExpensePaymentMethod,
    PurchaseOrderStatus,
    StockMovementType,
)


class IngredientUomCreate(BaseModel):
    unit_name: str = Field(min_length=1, max_length=100)
    to_base_factor: Decimal = Field(gt=0)


class IngredientUomOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    ingredient_id: uuid.UUID
    unit_name: str
    to_base_factor: Decimal


class IngredientCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    sku: str | None = Field(default=None, max_length=80)
    category: str = Field(min_length=1, max_length=100)
    base_unit: BaseUnit
    low_stock_threshold: Decimal = Field(default=Decimal("0.0000"), ge=0)
    is_active: bool = True
    uoms: list[IngredientUomCreate] = Field(default_factory=list)


class IngredientUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    sku: str | None = Field(default=None, max_length=80)
    category: str | None = Field(default=None, min_length=1, max_length=100)
    low_stock_threshold: Decimal | None = Field(default=None, ge=0)
    is_active: bool | None = None


class IngredientOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    name: str
    sku: str | None
    category: str
    base_unit: BaseUnit
    low_stock_threshold: Decimal
    is_active: bool
    created_at: datetime
    uoms: list[IngredientUomOut] = Field(default_factory=list)


class BranchStockOut(BaseModel):
    ingredient_id: uuid.UUID
    ingredient_name: str
    sku: str | None
    category: str
    base_unit: BaseUnit
    low_stock_threshold: Decimal
    on_hand_qty: Decimal
    avg_unit_cost: Decimal
    stock_value: Decimal
    is_low_stock: bool
    is_negative: bool
    updated_at: datetime | None
    uoms: list[IngredientUomOut] = Field(default_factory=list)


class StockMovementOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    ingredient_id: uuid.UUID
    ingredient_name: str | None = None
    base_unit: BaseUnit | None = None
    movement_type: StockMovementType
    qty_delta: Decimal
    unit_cost_snapshot: Decimal
    total_cost: Decimal
    reference_type: str | None
    reference_id: uuid.UUID | None
    reason: str | None
    created_by: uuid.UUID
    created_at: datetime


class WastageCreate(BaseModel):
    ingredient_id: uuid.UUID
    qty_base: Decimal = Field(gt=0)
    reason: str = Field(min_length=2, max_length=500)


class StocktakeItemInput(BaseModel):
    ingredient_id: uuid.UUID
    counted_qty: Decimal = Field(ge=0)


class StocktakeCreate(BaseModel):
    notes: str | None = Field(default=None, max_length=500)
    items: list[StocktakeItemInput] = Field(min_length=1)


class StocktakeItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    ingredient_id: uuid.UUID
    ingredient_name: str | None = None
    base_unit: BaseUnit | None = None
    system_qty: Decimal
    counted_qty: Decimal
    variance_qty: Decimal
    variance_cost: Decimal


class StocktakeOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    notes: str | None
    created_by: uuid.UUID
    created_at: datetime
    items: list[StocktakeItemOut] = Field(default_factory=list)


class StockTransferCreate(BaseModel):
    from_branch_id: uuid.UUID | None = None
    to_branch_id: uuid.UUID
    ingredient_id: uuid.UUID
    qty_base: Decimal = Field(gt=0)
    notes: str | None = Field(default=None, max_length=500)


class StockTransferOut(BaseModel):
    out_movement: StockMovementOut
    in_movement: StockMovementOut


class SupplierCreate(BaseModel):
    name: str = Field(min_length=1, max_length=255)
    phone: str | None = Field(default=None, max_length=60)
    address: str | None = None
    notes: str | None = None
    is_active: bool = True


class SupplierUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=255)
    phone: str | None = Field(default=None, max_length=60)
    address: str | None = None
    notes: str | None = None
    is_active: bool | None = None


class SupplierOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    name: str
    phone: str | None
    address: str | None
    notes: str | None
    is_active: bool
    created_at: datetime


class PurchaseOrderItemCreate(BaseModel):
    ingredient_id: uuid.UUID
    input_qty: Decimal = Field(gt=0)
    input_unit_name: str = Field(min_length=1, max_length=100)
    to_base_factor: Decimal = Field(gt=0)
    line_total_cost: Decimal = Field(ge=0)


class PurchaseOrderCreate(BaseModel):
    supplier_id: uuid.UUID | None = None
    invoice_no: str | None = Field(default=None, max_length=100)
    receive_immediately: bool = True
    items: list[PurchaseOrderItemCreate] = Field(min_length=1)


class PurchaseOrderItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    purchase_order_id: uuid.UUID
    ingredient_id: uuid.UUID
    ingredient_name: str | None = None
    base_unit: BaseUnit | None = None
    input_qty: Decimal
    input_unit_name: str
    to_base_factor: Decimal
    base_qty: Decimal
    line_total_cost: Decimal
    unit_cost_per_base: Decimal = Decimal("0.0000")


class PurchaseOrderOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    supplier_id: uuid.UUID | None
    supplier_name: str | None = None
    invoice_no: str | None
    status: PurchaseOrderStatus
    total_amount: Decimal
    received_at: datetime | None
    created_by: uuid.UUID
    created_at: datetime
    items: list[PurchaseOrderItemOut] = Field(default_factory=list)


class RecipeItemInput(BaseModel):
    ingredient_id: uuid.UUID
    qty_base: Decimal = Field(gt=0)
    yield_loss_pct: Decimal = Field(default=Decimal("0.00"), ge=0, lt=100)


class RecipeSetRequest(BaseModel):
    items: list[RecipeItemInput] = Field(default_factory=list)


class RecipeItemOut(BaseModel):
    id: uuid.UUID
    ingredient_id: uuid.UUID
    ingredient_name: str
    base_unit: BaseUnit
    qty_base: Decimal
    yield_loss_pct: Decimal
    effective_qty_base: Decimal
    avg_unit_cost: Decimal
    line_cost: Decimal


class RecipeTargetSummaryOut(BaseModel):
    target_type: str  # "MENU_ITEM" | "MODIFIER_OPTION"
    target_id: uuid.UUID
    target_name: str
    selling_price: Decimal
    total_cost: Decimal
    food_cost_pct: Decimal
    items: list[RecipeItemOut] = Field(default_factory=list)


class ExpenseCategoryCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class ExpenseCategoryOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    name: str


class OperatingExpenseCreate(BaseModel):
    category_id: uuid.UUID
    amount: Decimal = Field(gt=0)
    expense_date: date
    payment_method: ExpensePaymentMethod
    description: str = Field(min_length=1, max_length=500)
    reference_no: str | None = Field(default=None, max_length=120)


class OperatingExpenseOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    category_id: uuid.UUID
    category_name: str | None = None
    amount: Decimal
    expense_date: date
    payment_method: ExpensePaymentMethod
    description: str
    reference_no: str | None
    created_by: uuid.UUID
    created_at: datetime


class ExpenseCategoryBreakdown(BaseModel):
    category_id: uuid.UUID
    category_name: str
    total_amount: Decimal


class PnlMetricsOut(BaseModel):
    branch_id: uuid.UUID | None = None
    branch_name: str | None = None
    gross_sales: Decimal
    total_discounts: Decimal
    net_sales: Decimal
    tax_collected: Decimal
    service_charge_collected: Decimal
    cogs: Decimal
    wastage_and_shrinkage: Decimal
    total_food_cost: Decimal
    food_cost_pct: Decimal
    gross_profit: Decimal
    gross_margin_pct: Decimal
    total_operating_expenses: Decimal
    operating_expenses_by_category: list[ExpenseCategoryBreakdown] = Field(
        default_factory=list
    )
    net_profit: Decimal
    net_margin_pct: Decimal
    paid_bill_count: int


class PnlDashboardOut(BaseModel):
    start_date: date
    end_date: date
    consolidated: PnlMetricsOut
    branches: list[PnlMetricsOut] = Field(default_factory=list)


class MenuProfitabilityRow(BaseModel):
    menu_item_id: uuid.UUID
    item_name: str
    qty_sold: int
    revenue: Decimal
    total_cogs: Decimal
    gross_profit: Decimal
    food_cost_pct: Decimal
    margin_pct: Decimal
    classification: str  # "STAR" | "HIGH_VOLUME" | "HIGH_MARGIN" | "LOW_MARGIN"


class MenuProfitabilityOut(BaseModel):
    start_date: date
    end_date: date
    items: list[MenuProfitabilityRow] = Field(default_factory=list)
