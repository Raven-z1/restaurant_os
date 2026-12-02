from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
import uuid
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, require_tenant, resolve_branch_id
from app.core.money import quantize_money
from app.db.session import get_db
from app.models import Bill, CashShift, OrderItem, Payment
from app.models.enums import BillStatus, OrderItemStatus, PaymentMethod, ShiftStatus
from app.schemas.pos import (
    CashShiftOut,
    CloseShiftRequest,
    DailySummaryOut,
    OpenShiftRequest,
    ShiftReportOut,
)

router = APIRouter(prefix="/shifts", tags=["shifts"])
YANGON_TZ = ZoneInfo("Asia/Yangon")


async def _compute_shift_report(
    db: AsyncSession, shift: CashShift, end_time: datetime | None = None
) -> ShiftReportOut:
    payments = (
        await db.scalars(
            select(Payment).where(
                Payment.tenant_id == shift.tenant_id,
                Payment.branch_id == shift.branch_id,
                Payment.shift_id == shift.id,
            )
        )
    ).all()

    cash_sales = Decimal("0.00")
    kbz_sales = Decimal("0.00")
    wave_sales = Decimal("0.00")
    card_sales = Decimal("0.00")

    for p in payments:
        if p.method == PaymentMethod.CASH:
            cash_sales += p.amount
        elif p.method == PaymentMethod.KBZPAY:
            kbz_sales += p.amount
        elif p.method == PaymentMethod.WAVEPAY:
            wave_sales += p.amount
        elif p.method == PaymentMethod.CARD:
            card_sales += p.amount

    cash_sales = quantize_money(cash_sales)
    kbz_sales = quantize_money(kbz_sales)
    wave_sales = quantize_money(wave_sales)
    card_sales = quantize_money(card_sales)
    total_sales = quantize_money(cash_sales + kbz_sales + wave_sales + card_sales)

    effective_end = end_time or shift.closed_at or datetime.now(UTC)
    voided_count = await db.scalar(
        select(func.count(OrderItem.id)).where(
            OrderItem.tenant_id == shift.tenant_id,
            OrderItem.branch_id == shift.branch_id,
            OrderItem.status == OrderItemStatus.VOIDED,
            OrderItem.voided_at.is_not(None),
            OrderItem.voided_at >= shift.opened_at,
            OrderItem.voided_at <= effective_end,
        )
    )

    shift_out = CashShiftOut.model_validate(shift)
    if shift.status == ShiftStatus.OPEN:
        shift_out.expected_cash = quantize_money(shift.opening_cash + cash_sales)
        shift_out.total_kbzpay = kbz_sales
        shift_out.total_wavepay = wave_sales
        shift_out.total_card = card_sales

    return ShiftReportOut(
        shift=shift_out,
        cash_sales=cash_sales,
        kbzpay_sales=kbz_sales,
        wavepay_sales=wave_sales,
        card_sales=card_sales,
        total_sales=total_sales,
        payment_count=len(payments),
        voided_item_count=voided_count or 0,
    )


@router.get("/current", response_model=ShiftReportOut | None)
async def get_current_shift(
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> ShiftReportOut | None:
    """Return the active OPEN cash shift with live sales totals for this branch."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    shift = await db.scalar(
        select(CashShift).where(
            CashShift.tenant_id == ctx.tenant_id,
            CashShift.branch_id == branch_id,
            CashShift.status == ShiftStatus.OPEN,
        )
    )
    if shift is None:
        return None
    return await _compute_shift_report(db, shift)


@router.get("", response_model=list[CashShiftOut])
async def list_shifts(
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[CashShiftOut]:
    shifts = (
        await db.scalars(
            select(CashShift)
            .where(CashShift.tenant_id == ctx.tenant_id, CashShift.branch_id == branch_id)
            .order_by(CashShift.opened_at.desc())
            .limit(30)
        )
    ).all()
    return [CashShiftOut.model_validate(s) for s in shifts]


@router.post("/open", response_model=ShiftReportOut, status_code=status.HTTP_201_CREATED)
async def open_shift(
    payload: OpenShiftRequest,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> ShiftReportOut:
    """Open a new cash shift for the branch."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    existing = await db.scalar(
        select(CashShift).where(
            CashShift.tenant_id == ctx.tenant_id,
            CashShift.branch_id == branch_id,
            CashShift.status == ShiftStatus.OPEN,
        )
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="An open cash shift already exists for this branch",
        )
    opening_cash = quantize_money(payload.opening_cash)
    shift = CashShift(
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        opened_by=ctx.user_id,
        opening_cash=opening_cash,
        expected_cash=opening_cash,
        status=ShiftStatus.OPEN,
    )
    db.add(shift)
    await db.commit()
    await db.refresh(shift)
    return await _compute_shift_report(db, shift)


@router.post("/{shift_id}/close", response_model=ShiftReportOut)
async def close_shift(
    shift_id: uuid.UUID,
    payload: CloseShiftRequest,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> ShiftReportOut:
    """Close an active shift and compute Z-Report cash variance and payment totals."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    shift = await db.scalar(
        select(CashShift)
        .where(
            CashShift.id == shift_id,
            CashShift.tenant_id == ctx.tenant_id,
            CashShift.branch_id == branch_id,
        )
        .with_for_update()
    )
    if shift is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Shift not found")
    if shift.status != ShiftStatus.OPEN:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="Shift is already closed"
        )

    closed_at = datetime.now(UTC)
    live_report = await _compute_shift_report(db, shift, end_time=closed_at)
    counted_cash = quantize_money(payload.counted_cash)
    expected_cash = quantize_money(shift.opening_cash + live_report.cash_sales)
    variance = quantize_money(counted_cash - expected_cash)

    shift.expected_cash = expected_cash
    shift.counted_cash = counted_cash
    shift.variance = variance
    shift.total_kbzpay = live_report.kbzpay_sales
    shift.total_wavepay = live_report.wavepay_sales
    shift.total_card = live_report.card_sales
    shift.status = ShiftStatus.CLOSED
    shift.closed_by = ctx.user_id
    shift.closed_at = closed_at

    await db.commit()
    await db.refresh(shift)
    return await _compute_shift_report(db, shift, end_time=closed_at)


@router.get("/daily-summary", response_model=DailySummaryOut)
async def get_daily_summary(
    summary_date: date | None = Query(default=None, alias="date"),
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> DailySummaryOut:
    """Summarize daily sales and payment mix using Asia/Yangon (+06:30) day boundaries."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    target_date = summary_date or datetime.now(YANGON_TZ).date()
    start_local = datetime.combine(target_date, time.min, tzinfo=YANGON_TZ)
    end_local = start_local + timedelta(days=1)
    start_utc = start_local.astimezone(UTC)
    end_utc = end_local.astimezone(UTC)

    payments = (
        await db.scalars(
            select(Payment).where(
                Payment.tenant_id == ctx.tenant_id,
                Payment.branch_id == branch_id,
                Payment.created_at >= start_utc,
                Payment.created_at < end_utc,
            )
        )
    ).all()

    cash = Decimal("0.00")
    kbz = Decimal("0.00")
    wave = Decimal("0.00")
    card = Decimal("0.00")
    for p in payments:
        if p.method == PaymentMethod.CASH:
            cash += p.amount
        elif p.method == PaymentMethod.KBZPAY:
            kbz += p.amount
        elif p.method == PaymentMethod.WAVEPAY:
            wave += p.amount
        elif p.method == PaymentMethod.CARD:
            card += p.amount

    cash = quantize_money(cash)
    kbz = quantize_money(kbz)
    wave = quantize_money(wave)
    card = quantize_money(card)
    total = quantize_money(cash + kbz + wave + card)

    paid_bill_count = await db.scalar(
        select(func.count(Bill.id)).where(
            Bill.tenant_id == ctx.tenant_id,
            Bill.branch_id == branch_id,
            Bill.status == BillStatus.PAID,
            Bill.paid_at.is_not(None),
            Bill.paid_at >= start_utc,
            Bill.paid_at < end_utc,
        )
    )
    voided_item_count = await db.scalar(
        select(func.count(OrderItem.id)).where(
            OrderItem.tenant_id == ctx.tenant_id,
            OrderItem.branch_id == branch_id,
            OrderItem.status == OrderItemStatus.VOIDED,
            OrderItem.voided_at.is_not(None),
            OrderItem.voided_at >= start_utc,
            OrderItem.voided_at < end_utc,
        )
    )

    return DailySummaryOut(
        date_yangon=target_date,
        branch_id=branch_id,
        total_sales=total,
        cash_sales=cash,
        kbzpay_sales=kbz,
        wavepay_sales=wave,
        card_sales=card,
        paid_bill_count=paid_bill_count or 0,
        payment_count=len(payments),
        voided_item_count=voided_item_count or 0,
    )
