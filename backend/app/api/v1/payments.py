from datetime import UTC, datetime
from decimal import Decimal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.ws import ws_manager
from app.core.deps import TenantContext, require_tenant, resolve_branch_id
from app.core.money import quantize_money
from app.db.session import get_db
from app.models import Bill, CashShift, DiningTable, Payment, TableSession
from app.models.enums import BillStatus, SessionStatus, ShiftStatus, TableStatus
from app.schemas.pos import PaymentCreate, PaymentOut, PaymentRecordResult
from app.services.pos_helpers import (
    build_bill_out,
    is_session_fully_settled,
    load_session_orders_and_bills,
)

router = APIRouter(prefix="/payments", tags=["payments"])


@router.post("", response_model=PaymentRecordResult, status_code=status.HTTP_201_CREATED)
async def create_payment(
    payload: PaymentCreate,
    response: Response,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> PaymentRecordResult:
    """Record a payment against a bill idempotently and settle session when fully paid."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    if payload.client_uuid is not None:
        existing = await db.scalar(
            select(Payment).where(
                Payment.tenant_id == ctx.tenant_id,
                Payment.client_uuid == payload.client_uuid,
            )
        )
        if existing is not None:
            existing_bill = await db.scalar(
                select(Bill)
                .where(Bill.id == existing.bill_id, Bill.tenant_id == ctx.tenant_id)
                .options(selectinload(Bill.items), selectinload(Bill.payments))
            )
            existing_session = await db.scalar(
                select(TableSession).where(TableSession.id == existing_bill.session_id)
            )
            response.status_code = status.HTTP_200_OK
            return PaymentRecordResult(
                payment=PaymentOut.model_validate(existing),
                bill=build_bill_out(existing_bill),
                session_closed=(
                    existing_session is not None
                    and existing_session.status == SessionStatus.CLOSED
                ),
            )

    bill = await db.scalar(
        select(Bill)
        .where(
            Bill.id == payload.bill_id,
            Bill.tenant_id == ctx.tenant_id,
            Bill.branch_id == branch_id,
        )
        .options(selectinload(Bill.items), selectinload(Bill.payments))
        .with_for_update()
    )
    if bill is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Bill not found")
    if bill.status in (BillStatus.PAID, BillStatus.VOIDED):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Cannot pay bill with status '{bill.status.value}'",
        )

    shift_id: uuid.UUID | None = None
    if payload.shift_id is not None:
        shift = await db.scalar(
            select(CashShift).where(
                CashShift.id == payload.shift_id,
                CashShift.tenant_id == ctx.tenant_id,
                CashShift.branch_id == branch_id,
                CashShift.status == ShiftStatus.OPEN,
            )
        )
        if shift is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Open cash shift not found in branch",
            )
        shift_id = shift.id
    else:
        open_shift = await db.scalar(
            select(CashShift).where(
                CashShift.tenant_id == ctx.tenant_id,
                CashShift.branch_id == branch_id,
                CashShift.status == ShiftStatus.OPEN,
            )
        )
        if open_shift is not None:
            shift_id = open_shift.id

    payment = Payment(
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        bill_id=bill.id,
        shift_id=shift_id,
        client_uuid=payload.client_uuid,
        method=payload.method,
        amount=quantize_money(payload.amount),
        reference_no=payload.reference_no,
        received_by=ctx.user_id,
    )
    db.add(payment)
    await db.flush()

    total_paid = quantize_money(
        sum((p.amount for p in bill.payments), Decimal("0.00")) + payment.amount
    )
    if total_paid >= bill.grand_total:
        bill.status = BillStatus.PAID
        bill.paid_at = datetime.now(UTC)
    elif total_paid > Decimal("0.00"):
        bill.status = BillStatus.PARTIALLY_PAID

    await db.flush()

    session_closed = False
    orders, session_bills = await load_session_orders_and_bills(
        db, ctx.tenant_id, bill.session_id
    )
    if is_session_fully_settled(orders, session_bills):
        session_obj = await db.scalar(
            select(TableSession)
            .where(
                TableSession.id == bill.session_id,
                TableSession.tenant_id == ctx.tenant_id,
                TableSession.branch_id == branch_id,
            )
            .with_for_update()
        )
        if session_obj is not None and session_obj.status == SessionStatus.OPEN:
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
            session_closed = True

    await db.commit()
    await db.refresh(payment)
    refreshed_bill = await db.scalar(
        select(Bill)
        .where(Bill.id == bill.id, Bill.tenant_id == ctx.tenant_id)
        .options(selectinload(Bill.items), selectinload(Bill.payments))
    )

    if refreshed_bill and refreshed_bill.status == BillStatus.PAID:
        await ws_manager.broadcast(
            ctx.tenant_id,
            branch_id,
            "bill.paid",
            {
                "bill_id": str(refreshed_bill.id),
                "session_id": str(refreshed_bill.session_id),
                "grand_total": str(refreshed_bill.grand_total),
                "session_closed": session_closed,
            },
        )
    if session_closed:
        await ws_manager.broadcast(
            ctx.tenant_id,
            branch_id,
            "table.updated",
            {
                "session_id": str(bill.session_id),
                "status": TableStatus.AVAILABLE.value,
            },
        )

    return PaymentRecordResult(
        payment=PaymentOut.model_validate(payment),
        bill=build_bill_out(refreshed_bill),
        session_closed=session_closed,
    )
