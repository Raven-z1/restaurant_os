from decimal import Decimal
import uuid

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.money import quantize_money
from app.models import Bill, DiningTable, Order, OrderItem, TableSession
from app.models.enums import BillStatus, OrderItemStatus, SplitType
from app.schemas.pos import (
    BillOut,
    DiningTableOut,
    OrderOut,
    SessionDetailOut,
)


def calculate_order_item_unit_price(item: OrderItem) -> Decimal:
    """Return unit price snapshot plus all modifier price deltas."""
    mod_total = sum(
        (m.price_delta_snapshot for m in item.modifiers),
        Decimal("0.00"),
    )
    return quantize_money(item.unit_price_snapshot + mod_total)


def calculate_order_item_total(item: OrderItem) -> Decimal:
    """Return total line price for an order item, or 0.00 when voided."""
    if item.status == OrderItemStatus.VOIDED:
        return Decimal("0.00")
    return quantize_money(calculate_order_item_unit_price(item) * item.quantity)


def build_bill_out(bill: Bill) -> BillOut:
    """Convert a Bill ORM model (with items and payments loaded) to BillOut."""
    paid_total = quantize_money(sum((p.amount for p in bill.payments), Decimal("0.00")))
    balance_due = max(Decimal("0.00"), quantize_money(bill.grand_total - paid_total))
    base = BillOut.model_validate(bill)
    base.paid_total = paid_total
    base.balance_due = balance_due
    return base


async def load_session_orders_and_bills(
    db: AsyncSession, tenant_id: uuid.UUID, session_id: uuid.UUID
) -> tuple[list[Order], list[Bill]]:
    """Fetch all orders and bills belonging to a session."""
    orders = (
        await db.scalars(
            select(Order)
            .where(Order.tenant_id == tenant_id, Order.session_id == session_id)
            .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
            .order_by(Order.created_at.asc())
        )
    ).all()
    bills = (
        await db.scalars(
            select(Bill)
            .where(Bill.tenant_id == tenant_id, Bill.session_id == session_id)
            .options(selectinload(Bill.items), selectinload(Bill.payments))
            .order_by(Bill.created_at.asc())
        )
    ).all()
    return list(orders), list(bills)


def compute_session_billing_state(
    orders: list[Order], bills: list[Bill]
) -> tuple[dict[uuid.UUID, int], Decimal, Decimal]:
    """Compute billed item quantities, total items subtotal, and remaining unbilled subtotal."""
    billed_qty_by_item: dict[uuid.UUID, int] = {}
    items_subtotal = Decimal("0.00")
    for order in orders:
        for item in order.items:
            if item.status != OrderItemStatus.VOIDED:
                items_subtotal += calculate_order_item_total(item)

    billed_subtotal = Decimal("0.00")
    for bill in bills:
        if bill.status == BillStatus.VOIDED:
            continue
        billed_subtotal += bill.subtotal
        for b_item in bill.items:
            if b_item.order_item_id is not None:
                billed_qty_by_item[b_item.order_item_id] = (
                    billed_qty_by_item.get(b_item.order_item_id, 0) + b_item.quantity
                )

    items_subtotal = quantize_money(items_subtotal)
    unbilled_subtotal = max(
        Decimal("0.00"), quantize_money(items_subtotal - billed_subtotal)
    )
    return billed_qty_by_item, items_subtotal, unbilled_subtotal


def is_session_fully_settled(orders: list[Order], bills: list[Bill]) -> bool:
    """Return True when non-voided bills cover all non-voided items and every bill is PAID."""
    active_bills = [b for b in bills if b.status != BillStatus.VOIDED]
    if not active_bills:
        return False
    if any(b.status != BillStatus.PAID for b in active_bills):
        return False
    billed_qty, items_subtotal, unbilled_subtotal = compute_session_billing_state(
        orders, bills
    )
    if unbilled_subtotal > Decimal("0.00"):
        return False
    has_even_split = any(b.split_type == SplitType.EVENLY for b in active_bills)
    if not has_even_split and items_subtotal > Decimal("0.00"):
        for order in orders:
            for item in order.items:
                if item.status != OrderItemStatus.VOIDED:
                    if billed_qty.get(item.id, 0) < item.quantity:
                        return False
    return True


async def load_session_detail(
    db: AsyncSession,
    tenant_id: uuid.UUID,
    branch_id: uuid.UUID,
    session_id: uuid.UUID,
) -> SessionDetailOut:
    """Load complete session details including linked tables, orders, and bills."""
    session_obj = await db.scalar(
        select(TableSession).where(
            TableSession.id == session_id,
            TableSession.tenant_id == tenant_id,
            TableSession.branch_id == branch_id,
        )
    )
    if session_obj is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Table session not found"
        )
    tables = (
        await db.scalars(
            select(DiningTable)
            .where(
                DiningTable.tenant_id == tenant_id,
                DiningTable.branch_id == branch_id,
                DiningTable.active_session_id == session_obj.id,
            )
            .order_by(DiningTable.name.asc())
        )
    ).all()
    orders, bills = await load_session_orders_and_bills(db, tenant_id, session_obj.id)
    _, items_subtotal, unbilled_subtotal = compute_session_billing_state(orders, bills)

    return SessionDetailOut(
        id=session_obj.id,
        tenant_id=session_obj.tenant_id,
        branch_id=session_obj.branch_id,
        client_uuid=session_obj.client_uuid,
        status=session_obj.status,
        guest_count=session_obj.guest_count,
        opened_by=session_obj.opened_by,
        opened_at=session_obj.opened_at,
        closed_at=session_obj.closed_at,
        tables=[DiningTableOut.model_validate(t) for t in tables],
        orders=[OrderOut.model_validate(o) for o in orders],
        bills=[build_bill_out(b) for b in bills],
        items_subtotal=items_subtotal,
        unbilled_subtotal=unbilled_subtotal,
    )
