from datetime import UTC, date, datetime, time, timedelta
from decimal import Decimal
import uuid
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.deps import TenantContext, require_roles
from app.core.money import quantize_money
from app.db.base import ZERO_MONEY, ZERO_QTY
from app.db.session import get_db
from app.models import (
    Bill,
    Branch,
    ExpenseCategory,
    MenuItem,
    OperatingExpense,
    Order,
    OrderItem,
    StockMovement,
)
from app.models.enums import (
    BillStatus,
    OrderItemStatus,
    SplitType,
    StockMovementType,
    UserRole,
)
from app.schemas.inventory_finance import (
    ExpenseCategoryBreakdown,
    MenuProfitabilityOut,
    MenuProfitabilityRow,
    PnlDashboardOut,
    PnlMetricsOut,
)
from app.services.pos_helpers import calculate_order_item_unit_price

router = APIRouter(prefix="/analytics", tags=["analytics"])
YANGON_TZ = ZoneInfo("Asia/Yangon")
HUNDRED = Decimal("100.00")


def _resolve_date_window(
    start_date: date | None, end_date: date | None
) -> tuple[date, date, datetime, datetime]:
    today_yangon = datetime.now(YANGON_TZ).date()
    effective_start = start_date or today_yangon
    effective_end = end_date or today_yangon
    if effective_end < effective_start:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="end_date cannot be earlier than start_date",
        )
    start_local = datetime.combine(effective_start, time.min, tzinfo=YANGON_TZ)
    end_local = datetime.combine(
        effective_end + timedelta(days=1), time.min, tzinfo=YANGON_TZ
    )
    return (
        effective_start,
        effective_end,
        start_local.astimezone(UTC),
        end_local.astimezone(UTC),
    )


async def _resolve_target_branches(
    db: AsyncSession, ctx: TenantContext, branch_id: uuid.UUID | None
) -> list[Branch]:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    if ctx.branch_id is not None:
        if branch_id is not None and branch_id != ctx.branch_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Branch-scoped user cannot access another branch",
            )
        target_id = ctx.branch_id
        branch = await db.scalar(
            select(Branch).where(
                Branch.id == target_id,
                Branch.tenant_id == ctx.tenant_id,
            )
        )
        if branch is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Branch not found in tenant",
            )
        return [branch]

    if branch_id is not None:
        branch = await db.scalar(
            select(Branch).where(
                Branch.id == branch_id,
                Branch.tenant_id == ctx.tenant_id,
            )
        )
        if branch is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Branch not found in tenant",
            )
        return [branch]

    branches = (
        await db.scalars(
            select(Branch)
            .where(Branch.tenant_id == ctx.tenant_id)
            .order_by(Branch.name.asc())
        )
    ).all()
    return list(branches)


async def _load_evenly_session_details(
    db: AsyncSession,
    tenant_id: uuid.UUID,
    evenly_session_ids: set[uuid.UUID],
) -> tuple[dict[uuid.UUID, list[tuple[OrderItem, Decimal]]], dict[uuid.UUID, Decimal]]:
    """Load remaining unlinked OrderItems and total retail subtotal for EVENLY split sessions."""
    if not evenly_session_ids:
        return {}, {}

    session_orders = (
        await db.scalars(
            select(Order)
            .where(
                Order.tenant_id == tenant_id,
                Order.session_id.in_(evenly_session_ids),
            )
            .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
        )
    ).all()

    # Check if any non-voided bills in these sessions billed items explicitly by order_item_id
    linked_items = (
        await db.execute(
            select(Bill)
            .where(
                Bill.tenant_id == tenant_id,
                Bill.session_id.in_(evenly_session_ids),
                Bill.status != BillStatus.VOIDED,
            )
            .options(selectinload(Bill.items))
        )
    ).scalars().all()

    billed_qty_by_oi: dict[uuid.UUID, int] = {}
    for b in linked_items:
        for bi in b.items:
            if bi.order_item_id is not None:
                billed_qty_by_oi[bi.order_item_id] = (
                    billed_qty_by_oi.get(bi.order_item_id, 0) + bi.quantity
                )

    session_items: dict[uuid.UUID, list[tuple[OrderItem, Decimal]]] = {}
    session_retail_total: dict[uuid.UUID, Decimal] = {}

    for order in session_orders:
        for oi in order.items:
            if oi.status == OrderItemStatus.VOIDED or oi.quantity <= 0:
                continue
            covered = billed_qty_by_oi.get(oi.id, 0)
            rem_qty = max(0, oi.quantity - covered)
            if rem_qty <= 0:
                continue
            ratio = Decimal(rem_qty) / Decimal(oi.quantity)
            retail_line = calculate_order_item_unit_price(oi) * Decimal(rem_qty)
            session_items.setdefault(order.session_id, []).append((oi, ratio))
            session_retail_total[order.session_id] = (
                session_retail_total.get(order.session_id, ZERO_MONEY) + retail_line
            )

    return session_items, session_retail_total


async def _load_paid_bills_context(
    db: AsyncSession,
    tenant_id: uuid.UUID,
    branch_ids: list[uuid.UUID],
    start_utc: datetime,
    end_utc: datetime,
) -> tuple[
    list[Bill],
    dict[uuid.UUID, OrderItem],
    dict[uuid.UUID, list[tuple[OrderItem, Decimal]]],
    dict[uuid.UUID, Decimal],
]:
    """Load PAID bills in window along with linked and evenly split OrderItems."""
    paid_bills = (
        await db.scalars(
            select(Bill)
            .where(
                Bill.tenant_id == tenant_id,
                Bill.branch_id.in_(branch_ids),
                Bill.status == BillStatus.PAID,
                Bill.paid_at.is_not(None),
                Bill.paid_at >= start_utc,
                Bill.paid_at < end_utc,
            )
            .options(selectinload(Bill.items))
        )
    ).all()

    linked_oi_ids: set[uuid.UUID] = set()
    evenly_session_ids: set[uuid.UUID] = set()
    for bill in paid_bills:
        has_linked = False
        for bi in bill.items:
            if bi.order_item_id is not None:
                linked_oi_ids.add(bi.order_item_id)
                has_linked = True
        if bill.split_type == SplitType.EVENLY or not has_linked:
            evenly_session_ids.add(bill.session_id)

    order_items_by_id: dict[uuid.UUID, OrderItem] = {}
    if linked_oi_ids:
        ois = (
            await db.scalars(
                select(OrderItem).where(
                    OrderItem.tenant_id == tenant_id,
                    OrderItem.id.in_(linked_oi_ids),
                )
            )
        ).all()
        order_items_by_id = {oi.id: oi for oi in ois}

    even_session_items, even_session_retail = await _load_evenly_session_details(
        db, tenant_id, evenly_session_ids
    )
    return list(paid_bills), order_items_by_id, even_session_items, even_session_retail


def _compute_pct(numerator: Decimal, denominator: Decimal) -> Decimal:
    if denominator <= ZERO_MONEY:
        return ZERO_MONEY
    return quantize_money((numerator / denominator) * HUNDRED)


def _build_metrics_out(
    *,
    branch_id: uuid.UUID | None,
    branch_name: str | None,
    gross_sales: Decimal,
    total_discounts: Decimal,
    tax_collected: Decimal,
    service_charge_collected: Decimal,
    cogs: Decimal,
    wastage_and_shrinkage: Decimal,
    opex_by_cat: dict[uuid.UUID, tuple[str, Decimal]],
    paid_bill_count: int,
) -> PnlMetricsOut:
    gross_q = quantize_money(gross_sales)
    disc_q = quantize_money(total_discounts)
    net_sales = quantize_money(gross_q - disc_q)
    tax_q = quantize_money(tax_collected)
    sc_q = quantize_money(service_charge_collected)
    cogs_q = quantize_money(cogs)
    waste_q = quantize_money(wastage_and_shrinkage)
    total_food_cost = quantize_money(cogs_q + waste_q)
    food_cost_pct = _compute_pct(total_food_cost, net_sales)
    gross_profit = quantize_money(net_sales - total_food_cost)
    gross_margin_pct = _compute_pct(gross_profit, net_sales)

    breakdown = [
        ExpenseCategoryBreakdown(
            category_id=cat_id,
            category_name=cat_name,
            total_amount=quantize_money(amount),
        )
        for cat_id, (cat_name, amount) in opex_by_cat.items()
        if amount > ZERO_MONEY
    ]
    breakdown.sort(key=lambda row: (-row.total_amount, row.category_name.lower()))
    total_opex = quantize_money(sum((row.total_amount for row in breakdown), ZERO_MONEY))

    net_profit = quantize_money(gross_profit - total_opex)
    net_margin_pct = _compute_pct(net_profit, net_sales)

    return PnlMetricsOut(
        branch_id=branch_id,
        branch_name=branch_name,
        gross_sales=gross_q,
        total_discounts=disc_q,
        net_sales=net_sales,
        tax_collected=tax_q,
        service_charge_collected=sc_q,
        cogs=cogs_q,
        wastage_and_shrinkage=waste_q,
        total_food_cost=total_food_cost,
        food_cost_pct=food_cost_pct,
        gross_profit=gross_profit,
        gross_margin_pct=gross_margin_pct,
        total_operating_expenses=total_opex,
        operating_expenses_by_category=breakdown,
        net_profit=net_profit,
        net_margin_pct=net_margin_pct,
        paid_bill_count=paid_bill_count,
    )


@router.get("/pnl", response_model=PnlDashboardOut)
async def get_pnl_dashboard(
    start_date: date | None = Query(default=None),
    end_date: date | None = Query(default=None),
    branch_id: uuid.UUID | None = Query(default=None),
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> PnlDashboardOut:
    """Compute multi-branch or single-branch P&L using Asia/Yangon day boundaries."""
    eff_start, eff_end, start_utc, end_utc = _resolve_date_window(start_date, end_date)
    branches = await _resolve_target_branches(db, ctx, branch_id)
    branch_ids = [b.id for b in branches]

    if not branch_ids:
        empty = _build_metrics_out(
            branch_id=None,
            branch_name="All Branches",
            gross_sales=ZERO_MONEY,
            total_discounts=ZERO_MONEY,
            tax_collected=ZERO_MONEY,
            service_charge_collected=ZERO_MONEY,
            cogs=ZERO_MONEY,
            wastage_and_shrinkage=ZERO_MONEY,
            opex_by_cat={},
            paid_bill_count=0,
        )
        return PnlDashboardOut(
            start_date=eff_start,
            end_date=eff_end,
            consolidated=empty,
            branches=[],
        )

    assert ctx.tenant_id is not None

    (
        paid_bills,
        order_items_by_id,
        even_session_items,
        even_session_retail,
    ) = await _load_paid_bills_context(
        db, ctx.tenant_id, branch_ids, start_utc, end_utc
    )

    # Stock movements for Wastage and negative Stocktake variance
    movements = (
        await db.scalars(
            select(StockMovement).where(
                StockMovement.tenant_id == ctx.tenant_id,
                StockMovement.branch_id.in_(branch_ids),
                StockMovement.movement_type.in_(
                    [StockMovementType.WASTAGE, StockMovementType.STOCKTAKE_ADJ]
                ),
                StockMovement.created_at >= start_utc,
                StockMovement.created_at < end_utc,
            )
        )
    ).all()

    # Operating expenses (expense_date is a local calendar DATE column)
    expense_rows = (
        await db.execute(
            select(OperatingExpense, ExpenseCategory.name)
            .join(
                ExpenseCategory,
                (OperatingExpense.category_id == ExpenseCategory.id)
                & (ExpenseCategory.tenant_id == ctx.tenant_id),
            )
            .where(
                OperatingExpense.tenant_id == ctx.tenant_id,
                OperatingExpense.branch_id.in_(branch_ids),
                OperatingExpense.expense_date >= eff_start,
                OperatingExpense.expense_date <= eff_end,
            )
        )
    ).all()

    # Initialize per-branch accumulators
    acc_by_branch: dict[uuid.UUID, dict] = {
        b.id: {
            "gross_sales": ZERO_MONEY,
            "total_discounts": ZERO_MONEY,
            "tax_collected": ZERO_MONEY,
            "service_charge_collected": ZERO_MONEY,
            "cogs": Decimal("0"),
            "wastage_and_shrinkage": ZERO_MONEY,
            "opex_by_cat": {},
            "paid_bill_count": 0,
        }
        for b in branches
    }

    for bill in paid_bills:
        acc = acc_by_branch[bill.branch_id]
        acc["gross_sales"] += bill.subtotal
        acc["total_discounts"] += bill.discount_amount
        acc["tax_collected"] += bill.tax_amount
        acc["service_charge_collected"] += bill.service_charge
        acc["paid_bill_count"] += 1

        linked_items_in_bill = [bi for bi in bill.items if bi.order_item_id is not None]
        if linked_items_in_bill:
            for bi in linked_items_in_bill:
                assert bi.order_item_id is not None
                oi = order_items_by_id.get(bi.order_item_id)
                if (
                    oi is None
                    or oi.status == OrderItemStatus.VOIDED
                    or oi.quantity <= 0
                ):
                    continue
                acc["cogs"] += (
                    oi.cogs_total_snapshot * Decimal(bi.quantity)
                ) / Decimal(oi.quantity)
        elif bill.split_type == SplitType.EVENLY:
            retail_total = even_session_retail.get(bill.session_id, ZERO_MONEY)
            if retail_total > ZERO_MONEY:
                share = bill.subtotal / retail_total
                for oi, ratio in even_session_items.get(bill.session_id, []):
                    acc["cogs"] += oi.cogs_total_snapshot * ratio * share

    for mv in movements:
        acc = acc_by_branch[mv.branch_id]
        if mv.movement_type == StockMovementType.WASTAGE:
            acc["wastage_and_shrinkage"] += mv.total_cost
        elif (
            mv.movement_type == StockMovementType.STOCKTAKE_ADJ
            and mv.qty_delta < ZERO_QTY
        ):
            acc["wastage_and_shrinkage"] += mv.total_cost

    for exp, cat_name in expense_rows:
        acc = acc_by_branch[exp.branch_id]
        prev_name, prev_amt = acc["opex_by_cat"].get(
            exp.category_id, (cat_name, ZERO_MONEY)
        )
        acc["opex_by_cat"][exp.category_id] = (prev_name, prev_amt + exp.amount)

    branch_metrics: list[PnlMetricsOut] = []
    cons_gross = ZERO_MONEY
    cons_disc = ZERO_MONEY
    cons_tax = ZERO_MONEY
    cons_sc = ZERO_MONEY
    cons_cogs = Decimal("0")
    cons_waste = ZERO_MONEY
    cons_bills = 0
    cons_opex_by_cat: dict[uuid.UUID, tuple[str, Decimal]] = {}

    for b in branches:
        acc = acc_by_branch[b.id]
        branch_metrics.append(
            _build_metrics_out(
                branch_id=b.id,
                branch_name=b.name,
                gross_sales=acc["gross_sales"],
                total_discounts=acc["total_discounts"],
                tax_collected=acc["tax_collected"],
                service_charge_collected=acc["service_charge_collected"],
                cogs=acc["cogs"],
                wastage_and_shrinkage=acc["wastage_and_shrinkage"],
                opex_by_cat=acc["opex_by_cat"],
                paid_bill_count=acc["paid_bill_count"],
            )
        )
        cons_gross += acc["gross_sales"]
        cons_disc += acc["total_discounts"]
        cons_tax += acc["tax_collected"]
        cons_sc += acc["service_charge_collected"]
        cons_cogs += acc["cogs"]
        cons_waste += acc["wastage_and_shrinkage"]
        cons_bills += acc["paid_bill_count"]
        for cat_id, (cat_name, amt) in acc["opex_by_cat"].items():
            prev_name, prev_amt = cons_opex_by_cat.get(cat_id, (cat_name, ZERO_MONEY))
            cons_opex_by_cat[cat_id] = (prev_name, prev_amt + amt)

    consolidated = _build_metrics_out(
        branch_id=branches[0].id if branch_id is not None and len(branches) == 1 else None,
        branch_name=branches[0].name if branch_id is not None and len(branches) == 1 else "All Branches",
        gross_sales=cons_gross,
        total_discounts=cons_disc,
        tax_collected=cons_tax,
        service_charge_collected=cons_sc,
        cogs=cons_cogs,
        wastage_and_shrinkage=cons_waste,
        opex_by_cat=cons_opex_by_cat,
        paid_bill_count=cons_bills,
    )

    return PnlDashboardOut(
        start_date=eff_start,
        end_date=eff_end,
        consolidated=consolidated,
        branches=branch_metrics,
    )


@router.get("/menu-profitability", response_model=MenuProfitabilityOut)
async def get_menu_profitability(
    start_date: date | None = Query(default=None),
    end_date: date | None = Query(default=None),
    branch_id: uuid.UUID | None = Query(default=None),
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> MenuProfitabilityOut:
    """Rank sold menu items by margin & volume into STAR / HIGH_VOLUME / HIGH_MARGIN / LOW_MARGIN."""
    eff_start, eff_end, start_utc, end_utc = _resolve_date_window(start_date, end_date)
    branches = await _resolve_target_branches(db, ctx, branch_id)
    branch_ids = [b.id for b in branches]

    if not branch_ids:
        return MenuProfitabilityOut(start_date=eff_start, end_date=eff_end, items=[])

    assert ctx.tenant_id is not None

    (
        paid_bills,
        order_items_by_id,
        even_session_items,
        even_session_retail,
    ) = await _load_paid_bills_context(
        db, ctx.tenant_id, branch_ids, start_utc, end_utc
    )

    menu_items = (
        await db.scalars(select(MenuItem).where(MenuItem.tenant_id == ctx.tenant_id))
    ).all()
    menu_names = {m.id: m.name for m in menu_items}

    stats: dict[uuid.UUID, dict] = {}

    def _add_item_stat(
        menu_item_id: uuid.UUID,
        fallback_name: str,
        qty_dec: Decimal,
        rev_dec: Decimal,
        cogs_dec: Decimal,
    ) -> None:
        entry = stats.get(menu_item_id)
        if entry is None:
            entry = {
                "item_name": menu_names.get(menu_item_id, fallback_name),
                "qty": Decimal("0"),
                "revenue": Decimal("0"),
                "cogs": Decimal("0"),
            }
            stats[menu_item_id] = entry
        entry["qty"] += qty_dec
        entry["revenue"] += rev_dec
        entry["cogs"] += cogs_dec

    for bill in paid_bills:
        if bill.subtotal > ZERO_MONEY:
            net_bill_rev = max(ZERO_MONEY, bill.subtotal - bill.discount_amount)
            net_factor = net_bill_rev / bill.subtotal
        else:
            net_factor = Decimal("1")

        linked_items_in_bill = [bi for bi in bill.items if bi.order_item_id is not None]
        if linked_items_in_bill:
            for bi in linked_items_in_bill:
                assert bi.order_item_id is not None
                oi = order_items_by_id.get(bi.order_item_id)
                if (
                    oi is None
                    or oi.status == OrderItemStatus.VOIDED
                    or oi.quantity <= 0
                ):
                    continue
                cogs_part = (oi.cogs_total_snapshot * Decimal(bi.quantity)) / Decimal(
                    oi.quantity
                )
                _add_item_stat(
                    oi.menu_item_id,
                    oi.item_name_snapshot,
                    Decimal(bi.quantity),
                    bi.line_total * net_factor,
                    cogs_part,
                )
        elif bill.split_type == SplitType.EVENLY:
            retail_total = even_session_retail.get(bill.session_id, ZERO_MONEY)
            if retail_total > ZERO_MONEY:
                share = bill.subtotal / retail_total
                for oi, ratio in even_session_items.get(bill.session_id, []):
                    qty_part = Decimal(oi.quantity) * ratio * share
                    retail_part = (
                        calculate_order_item_unit_price(oi)
                        * Decimal(oi.quantity)
                        * ratio
                        * share
                    )
                    cogs_part = oi.cogs_total_snapshot * ratio * share
                    _add_item_stat(
                        oi.menu_item_id,
                        oi.item_name_snapshot,
                        qty_part,
                        retail_part * net_factor,
                        cogs_part,
                    )

    if not stats:
        return MenuProfitabilityOut(start_date=eff_start, end_date=eff_end, items=[])

    raw_rows: list[dict] = []
    for menu_item_id, s in stats.items():
        qty_sold = int(round(s["qty"]))
        if qty_sold <= 0 and s["revenue"] <= ZERO_MONEY:
            continue
        revenue = quantize_money(s["revenue"])
        total_cogs = quantize_money(s["cogs"])
        gross_profit = quantize_money(revenue - total_cogs)
        food_cost_pct = _compute_pct(total_cogs, revenue)
        margin_pct = _compute_pct(gross_profit, revenue)
        raw_rows.append(
            {
                "menu_item_id": menu_item_id,
                "item_name": s["item_name"],
                "qty_sold": max(qty_sold, 1) if s["qty"] > Decimal("0") else 0,
                "revenue": revenue,
                "total_cogs": total_cogs,
                "gross_profit": gross_profit,
                "food_cost_pct": food_cost_pct,
                "margin_pct": margin_pct,
            }
        )

    if not raw_rows:
        return MenuProfitabilityOut(start_date=eff_start, end_date=eff_end, items=[])

    if len(raw_rows) == 1:
        margin_benchmark = Decimal("65.00")
        qty_benchmark = Decimal("1")
    else:
        total_rev = sum((r["revenue"] for r in raw_rows), ZERO_MONEY)
        total_gp = sum((r["gross_profit"] for r in raw_rows), ZERO_MONEY)
        margin_benchmark = _compute_pct(total_gp, total_rev)
        qty_benchmark = Decimal(sum(r["qty_sold"] for r in raw_rows)) / Decimal(
            len(raw_rows)
        )

    items_out: list[MenuProfitabilityRow] = []
    for r in raw_rows:
        high_margin = r["margin_pct"] >= margin_benchmark
        high_volume = Decimal(r["qty_sold"]) >= qty_benchmark
        if high_margin and high_volume:
            classification = "STAR"
        elif high_margin:
            classification = "HIGH_MARGIN"
        elif high_volume:
            classification = "HIGH_VOLUME"
        else:
            classification = "LOW_MARGIN"

        items_out.append(
            MenuProfitabilityRow(
                menu_item_id=r["menu_item_id"],
                item_name=r["item_name"],
                qty_sold=r["qty_sold"],
                revenue=r["revenue"],
                total_cogs=r["total_cogs"],
                gross_profit=r["gross_profit"],
                food_cost_pct=r["food_cost_pct"],
                margin_pct=r["margin_pct"],
                classification=classification,
            )
        )

    items_out.sort(
        key=lambda row: (-row.gross_profit, -row.revenue, -row.qty_sold, row.item_name.lower())
    )
    return MenuProfitabilityOut(start_date=eff_start, end_date=eff_end, items=items_out)
