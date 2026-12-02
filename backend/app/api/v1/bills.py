from datetime import UTC, datetime
from decimal import Decimal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.ws import ws_manager
from app.core.deps import TenantContext, require_tenant, resolve_branch_id
from app.core.money import quantize_money
from app.db.session import get_db
from app.models import Bill, BillItem, DiningTable, TableSession, Tenant
from app.models.enums import (
    BillStatus,
    OrderItemStatus,
    SessionStatus,
    SplitType,
    TableStatus,
)
from app.schemas.pos import BillOut, GenerateBillRequest
from app.services.pos_helpers import (
    build_bill_out,
    calculate_order_item_unit_price,
    compute_session_billing_state,
    is_session_fully_settled,
    load_session_orders_and_bills,
)

router = APIRouter(prefix="/bills", tags=["bills"])


def _split_decimal_evenly(total: Decimal, count: int) -> list[Decimal]:
    """Split a Decimal amount into `count` parts summing exactly to `total`."""
    total_cents = int((quantize_money(total) * 100).to_integral_value())
    base_cents, remainder = divmod(total_cents, count)
    parts = [Decimal(base_cents) / Decimal(100) for _ in range(count)]
    if remainder:
        parts[-1] = quantize_money(parts[-1] + (Decimal(remainder) / Decimal(100)))
    return [quantize_money(p) for p in parts]


async def _load_bill(
    db: AsyncSession, tenant_id: uuid.UUID, bill_id: uuid.UUID
) -> Bill | None:
    return await db.scalar(
        select(Bill)
        .where(Bill.id == bill_id, Bill.tenant_id == tenant_id)
        .options(selectinload(Bill.items), selectinload(Bill.payments))
    )


@router.get("", response_model=list[BillOut])
async def list_bills(
    session_id: uuid.UUID | None = Query(default=None),
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[BillOut]:
    stmt = (
        select(Bill)
        .where(Bill.tenant_id == ctx.tenant_id, Bill.branch_id == branch_id)
        .options(selectinload(Bill.items), selectinload(Bill.payments))
    )
    if session_id is not None:
        stmt = stmt.where(Bill.session_id == session_id)
    bills = (await db.scalars(stmt.order_by(Bill.created_at.desc()))).all()
    return [build_bill_out(b) for b in bills]


@router.post("/generate", response_model=list[BillOut], status_code=status.HTTP_201_CREATED)
async def generate_bills(
    payload: GenerateBillRequest,
    response: Response,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[BillOut]:
    """Generate full, by-item split, or evenly split bills for a session."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    if payload.client_uuid is not None:
        existing_bill = await db.scalar(
            select(Bill)
            .where(
                Bill.tenant_id == ctx.tenant_id,
                Bill.client_uuid == payload.client_uuid,
            )
            .options(selectinload(Bill.items), selectinload(Bill.payments))
        )
        if existing_bill is not None:
            response.status_code = status.HTTP_200_OK
            return [build_bill_out(existing_bill)]

    tenant = await db.scalar(select(Tenant).where(Tenant.id == ctx.tenant_id))
    if tenant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tenant not found")

    session_obj = await db.scalar(
        select(TableSession)
        .where(
            TableSession.id == payload.session_id,
            TableSession.tenant_id == ctx.tenant_id,
            TableSession.branch_id == branch_id,
        )
        .with_for_update()
    )
    if session_obj is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Table session not found"
        )
    if session_obj.status != SessionStatus.OPEN:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot generate bills for a closed or merged session",
        )

    orders, existing_bills = await load_session_orders_and_bills(
        db, ctx.tenant_id, session_obj.id
    )
    billed_qty_by_item, _, unbilled_subtotal = compute_session_billing_state(
        orders, existing_bills
    )

    if unbilled_subtotal <= Decimal("0.00"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No unbilled items remaining in this session",
        )

    service_rate = (
        payload.service_charge_rate
        if payload.service_charge_rate is not None
        else tenant.service_charge_default
    )
    tax_rate = payload.tax_rate if payload.tax_rate is not None else tenant.tax_rate_default

    existing_bill_count = await db.scalar(
        select(func.count(Bill.id)).where(
            Bill.tenant_id == ctx.tenant_id, Bill.branch_id == branch_id
        )
    )
    next_seq = (existing_bill_count or 0) + 1

    created_bill_ids: list[uuid.UUID] = []

    if payload.split_type == SplitType.EVENLY:
        if payload.split_count is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="split_count is required for EVENLY split",
            )
        discount_total = min(quantize_money(payload.discount_amount), unbilled_subtotal)
        net_subtotal = quantize_money(unbilled_subtotal - discount_total)
        service_total = quantize_money(net_subtotal * service_rate / Decimal("100"))
        tax_total = quantize_money(net_subtotal * tax_rate / Decimal("100"))

        sub_parts = _split_decimal_evenly(unbilled_subtotal, payload.split_count)
        disc_parts = _split_decimal_evenly(discount_total, payload.split_count)
        sc_parts = _split_decimal_evenly(service_total, payload.split_count)
        tax_parts = _split_decimal_evenly(tax_total, payload.split_count)

        for idx in range(payload.split_count):
            part_sub = sub_parts[idx]
            part_disc = disc_parts[idx]
            part_sc = sc_parts[idx]
            part_tax = tax_parts[idx]
            part_grand = quantize_money(part_sub - part_disc + part_sc + part_tax)
            bill_status = (
                BillStatus.PAID if part_grand == Decimal("0.00") else BillStatus.UNPAID
            )
            bill = Bill(
                tenant_id=ctx.tenant_id,
                branch_id=branch_id,
                session_id=session_obj.id,
                client_uuid=payload.client_uuid if idx == 0 else None,
                bill_number=f"BILL-{next_seq + idx:04d}",
                subtotal=part_sub,
                discount_amount=part_disc,
                service_charge=part_sc,
                tax_amount=part_tax,
                grand_total=part_grand,
                status=bill_status,
                split_type=SplitType.EVENLY,
                paid_at=datetime.now(UTC) if bill_status == BillStatus.PAID else None,
            )
            db.add(bill)
            await db.flush()
            db.add(
                BillItem(
                    tenant_id=ctx.tenant_id,
                    bill_id=bill.id,
                    order_item_id=None,
                    description=f"Even Split Share ({idx + 1}/{payload.split_count})",
                    quantity=1,
                    line_total=part_sub,
                )
            )
            created_bill_ids.append(bill.id)

    else:
        all_items = {
            item.id: item
            for order in orders
            for item in order.items
            if item.status != OrderItemStatus.VOIDED
        }
        line_entries: list[tuple[uuid.UUID, str, int, Decimal]] = []

        if payload.split_type == SplitType.BY_ITEM:
            if not payload.selected_items:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="selected_items is required for BY_ITEM split",
                )
            requested_by_id: dict[uuid.UUID, int] = {}
            for sel in payload.selected_items:
                item = all_items.get(sel.order_item_id)
                if item is None:
                    raise HTTPException(
                        status_code=status.HTTP_404_NOT_FOUND,
                        detail="Selected order item not found in active session",
                    )
                remaining = item.quantity - billed_qty_by_item.get(item.id, 0)
                qty = sel.quantity if sel.quantity is not None else remaining
                if qty <= 0 or (requested_by_id.get(item.id, 0) + qty) > remaining:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail=f"Requested quantity exceeds remaining unbilled quantity for '{item.item_name_snapshot}'",
                    )
                requested_by_id[item.id] = requested_by_id.get(item.id, 0) + qty

            for item_id, qty in requested_by_id.items():
                item = all_items[item_id]
                unit_price = calculate_order_item_unit_price(item)
                line_total = quantize_money(unit_price * qty)
                mod_suffix = (
                    f" ({', '.join(m.modifier_name_snapshot for m in item.modifiers)})"
                    if item.modifiers
                    else ""
                )
                line_entries.append(
                    (
                        item.id,
                        f"{item.item_name_snapshot}{mod_suffix}",
                        qty,
                        line_total,
                    )
                )
        else:
            for item in all_items.values():
                remaining = item.quantity - billed_qty_by_item.get(item.id, 0)
                if remaining <= 0:
                    continue
                unit_price = calculate_order_item_unit_price(item)
                line_total = quantize_money(unit_price * remaining)
                mod_suffix = (
                    f" ({', '.join(m.modifier_name_snapshot for m in item.modifiers)})"
                    if item.modifiers
                    else ""
                )
                line_entries.append(
                    (
                        item.id,
                        f"{item.item_name_snapshot}{mod_suffix}",
                        remaining,
                        line_total,
                    )
                )

        if not line_entries:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="No billable items found for bill generation",
            )

        subtotal = quantize_money(sum((entry[3] for entry in line_entries), Decimal("0.00")))
        discount_amount = min(quantize_money(payload.discount_amount), subtotal)
        net_subtotal = quantize_money(subtotal - discount_amount)
        service_charge = quantize_money(net_subtotal * service_rate / Decimal("100"))
        tax_amount = quantize_money(net_subtotal * tax_rate / Decimal("100"))
        grand_total = quantize_money(net_subtotal + service_charge + tax_amount)
        bill_status = (
            BillStatus.PAID if grand_total == Decimal("0.00") else BillStatus.UNPAID
        )

        bill = Bill(
            tenant_id=ctx.tenant_id,
            branch_id=branch_id,
            session_id=session_obj.id,
            client_uuid=payload.client_uuid,
            bill_number=f"BILL-{next_seq:04d}",
            subtotal=subtotal,
            discount_amount=discount_amount,
            service_charge=service_charge,
            tax_amount=tax_amount,
            grand_total=grand_total,
            status=bill_status,
            split_type=payload.split_type,
            paid_at=datetime.now(UTC) if bill_status == BillStatus.PAID else None,
        )
        db.add(bill)
        await db.flush()
        for order_item_id, desc, qty, line_total in line_entries:
            db.add(
                BillItem(
                    tenant_id=ctx.tenant_id,
                    bill_id=bill.id,
                    order_item_id=order_item_id,
                    description=desc[:255],
                    quantity=qty,
                    line_total=line_total,
                )
            )
        created_bill_ids.append(bill.id)

    await db.flush()
    orders_after, bills_after = await load_session_orders_and_bills(
        db, ctx.tenant_id, session_obj.id
    )
    session_settled = is_session_fully_settled(orders_after, bills_after)
    if session_settled:
        session_obj.status = SessionStatus.CLOSED
        session_obj.closed_at = datetime.now(UTC)
        await db.execute(
            update(DiningTable)
            .where(
                DiningTable.tenant_id == ctx.tenant_id,
                DiningTable.branch_id == branch_id,
                DiningTable.active_session_id == session_obj.id,
            )
            .values(
                status=TableStatus.AVAILABLE,
                active_session_id=None,
                updated_at=datetime.now(UTC),
                version=DiningTable.version + 1,
            )
        )

    await db.commit()

    created_bills: list[BillOut] = []
    for b_id in created_bill_ids:
        loaded_bill = await _load_bill(db, ctx.tenant_id, b_id)
        if loaded_bill is not None:
            created_bills.append(build_bill_out(loaded_bill))

    if session_settled:
        await ws_manager.broadcast(
            ctx.tenant_id,
            branch_id,
            "table.updated",
            {"session_id": str(session_obj.id), "status": TableStatus.AVAILABLE.value},
        )
    return created_bills


@router.post("/{bill_id}/void", response_model=BillOut)
async def void_unpaid_bill(
    bill_id: uuid.UUID,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> BillOut:
    """Void an UNPAID bill with zero payments so cashier can regenerate splits."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    bill = await db.scalar(
        select(Bill)
        .where(
            Bill.id == bill_id,
            Bill.tenant_id == ctx.tenant_id,
            Bill.branch_id == branch_id,
        )
        .options(selectinload(Bill.items), selectinload(Bill.payments))
    )
    if bill is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Bill not found")
    if bill.status != BillStatus.UNPAID or len(bill.payments) > 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Only unpaid bills with no payments can be voided",
        )
    bill.status = BillStatus.VOIDED
    await db.commit()
    loaded = await _load_bill(db, ctx.tenant_id, bill.id)
    return build_bill_out(loaded)
