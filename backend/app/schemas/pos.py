from datetime import date, datetime
from decimal import Decimal
import uuid

from pydantic import BaseModel, ConfigDict, Field

from app.models.enums import (
    BillStatus,
    OrderItemStatus,
    PaymentMethod,
    SessionStatus,
    ShiftStatus,
    SplitType,
    TableStatus,
)


class FloorZoneCreate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    sort_order: int = 0


class FloorZoneUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=120)
    sort_order: int | None = None


class DiningTableCreate(BaseModel):
    floor_zone_id: uuid.UUID
    name: str = Field(min_length=1, max_length=80)
    capacity: int = Field(default=4, ge=1, le=50)
    pos_x: int = 0
    pos_y: int = 0


class DiningTableUpdate(BaseModel):
    floor_zone_id: uuid.UUID | None = None
    name: str | None = Field(default=None, min_length=1, max_length=80)
    capacity: int | None = Field(default=None, ge=1, le=50)
    pos_x: int | None = None
    pos_y: int | None = None


class ActiveSessionSummary(BaseModel):
    id: uuid.UUID
    status: SessionStatus
    guest_count: int
    opened_at: datetime
    running_total: Decimal = Decimal("0.00")


class DiningTableOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    floor_zone_id: uuid.UUID
    name: str
    capacity: int
    pos_x: int
    pos_y: int
    status: TableStatus
    active_session_id: uuid.UUID | None
    session_summary: ActiveSessionSummary | None = None


class FloorZoneOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    name: str
    sort_order: int
    tables: list[DiningTableOut] = Field(default_factory=list)


class OpenSessionRequest(BaseModel):
    table_id: uuid.UUID
    guest_count: int = Field(default=2, ge=1, le=100)
    client_uuid: uuid.UUID | None = None


class TransferSessionRequest(BaseModel):
    from_table_id: uuid.UUID
    to_table_id: uuid.UUID


class MergeSessionRequest(BaseModel):
    target_table_id: uuid.UUID
    source_table_id: uuid.UUID


class OrderItemModifierOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    modifier_name_snapshot: str
    price_delta_snapshot: Decimal


class OrderItemCreate(BaseModel):
    menu_item_id: uuid.UUID
    quantity: int = Field(default=1, ge=1, le=100)
    notes: str | None = Field(default=None, max_length=500)
    modifier_option_ids: list[uuid.UUID] = Field(default_factory=list)


class OrderItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    order_id: uuid.UUID
    menu_item_id: uuid.UUID
    item_name_snapshot: str
    unit_price_snapshot: Decimal
    quantity: int
    notes: str | None
    status: OrderItemStatus
    void_reason: str | None
    voided_by: uuid.UUID | None
    voided_at: datetime | None
    cogs_unit_snapshot: Decimal = Decimal("0.00")
    cogs_total_snapshot: Decimal = Decimal("0.00")
    inventory_deducted: bool = False
    created_at: datetime
    modifiers: list[OrderItemModifierOut] = Field(default_factory=list)


class OrderCreate(BaseModel):
    session_id: uuid.UUID
    client_uuid: uuid.UUID | None = None
    items: list[OrderItemCreate] = Field(min_length=1)


class OrderOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    session_id: uuid.UUID
    client_uuid: uuid.UUID | None
    order_number: str
    created_by: uuid.UUID
    created_at: datetime
    items: list[OrderItemOut] = Field(default_factory=list)


class OrderItemStatusUpdate(BaseModel):
    status: OrderItemStatus


class OrderItemVoidRequest(BaseModel):
    void_reason: str = Field(min_length=2, max_length=500)
    restock_inventory: bool | None = None


class BillItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    bill_id: uuid.UUID
    order_item_id: uuid.UUID | None
    description: str
    quantity: int
    line_total: Decimal


class PaymentOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    bill_id: uuid.UUID
    shift_id: uuid.UUID | None
    client_uuid: uuid.UUID | None
    method: PaymentMethod
    amount: Decimal
    reference_no: str | None
    received_by: uuid.UUID
    created_at: datetime


class BillOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    session_id: uuid.UUID
    client_uuid: uuid.UUID | None = None
    bill_number: str
    subtotal: Decimal
    discount_amount: Decimal
    service_charge: Decimal
    tax_amount: Decimal
    grand_total: Decimal
    paid_total: Decimal = Decimal("0.00")
    balance_due: Decimal = Decimal("0.00")
    status: BillStatus
    split_type: SplitType
    created_at: datetime
    paid_at: datetime | None
    items: list[BillItemOut] = Field(default_factory=list)
    payments: list[PaymentOut] = Field(default_factory=list)


class SplitItemSelection(BaseModel):
    order_item_id: uuid.UUID
    quantity: int | None = Field(default=None, ge=1)


class GenerateBillRequest(BaseModel):
    session_id: uuid.UUID
    split_type: SplitType = SplitType.FULL
    selected_items: list[SplitItemSelection] = Field(default_factory=list)
    split_count: int | None = Field(default=None, ge=2, le=20)
    discount_amount: Decimal = Field(default=Decimal("0.00"), ge=0)
    service_charge_rate: Decimal | None = Field(default=None, ge=0, le=100)
    tax_rate: Decimal | None = Field(default=None, ge=0, le=100)
    client_uuid: uuid.UUID | None = None


class SessionDetailOut(BaseModel):
    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    client_uuid: uuid.UUID | None = None
    status: SessionStatus
    guest_count: int
    opened_by: uuid.UUID
    opened_at: datetime
    closed_at: datetime | None
    tables: list[DiningTableOut] = Field(default_factory=list)
    orders: list[OrderOut] = Field(default_factory=list)
    bills: list[BillOut] = Field(default_factory=list)
    items_subtotal: Decimal = Decimal("0.00")
    unbilled_subtotal: Decimal = Decimal("0.00")


class PaymentCreate(BaseModel):
    bill_id: uuid.UUID
    method: PaymentMethod
    amount: Decimal = Field(gt=0)
    reference_no: str | None = Field(default=None, max_length=120)
    client_uuid: uuid.UUID | None = None
    shift_id: uuid.UUID | None = None


class PaymentRecordResult(BaseModel):
    payment: PaymentOut
    bill: BillOut
    session_closed: bool


class OpenShiftRequest(BaseModel):
    opening_cash: Decimal = Field(default=Decimal("0.00"), ge=0)


class CloseShiftRequest(BaseModel):
    counted_cash: Decimal = Field(ge=0)


class CashShiftOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    opened_by: uuid.UUID
    closed_by: uuid.UUID | None
    opening_cash: Decimal
    expected_cash: Decimal
    counted_cash: Decimal | None
    variance: Decimal | None
    total_kbzpay: Decimal
    total_wavepay: Decimal
    total_card: Decimal
    status: ShiftStatus
    opened_at: datetime
    closed_at: datetime | None


class ShiftReportOut(BaseModel):
    shift: CashShiftOut
    cash_sales: Decimal
    kbzpay_sales: Decimal
    wavepay_sales: Decimal
    card_sales: Decimal
    total_sales: Decimal
    payment_count: int
    voided_item_count: int


class DailySummaryOut(BaseModel):
    date_yangon: date
    branch_id: uuid.UUID
    total_sales: Decimal
    cash_sales: Decimal
    kbzpay_sales: Decimal
    wavepay_sales: Decimal
    card_sales: Decimal
    paid_bill_count: int
    payment_count: int
    voided_item_count: int
