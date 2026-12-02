from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
import uuid

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.money import quantize_money, quantize_qty
from app.db.base import ZERO_MONEY, ZERO_QTY
from app.models import (
    Branch,
    BranchStock,
    Ingredient,
    Order,
    OrderItem,
    PurchaseOrder,
    PurchaseOrderItem,
    RecipeItem,
    StockMovement,
    Stocktake,
    StocktakeItem,
)
from app.models.enums import (
    OrderItemStatus,
    PurchaseOrderStatus,
    StockMovementType,
)


@dataclass(frozen=True)
class LowStockAlert:
    ingredient_id: uuid.UUID
    ingredient_name: str
    base_unit: str
    on_hand_qty: Decimal
    low_stock_threshold: Decimal


@dataclass(frozen=True)
class PurchaseLineInput:
    ingredient_id: uuid.UUID
    input_qty: Decimal
    input_unit_name: str
    to_base_factor: Decimal
    line_total_cost: Decimal


@dataclass(frozen=True)
class StocktakeCountInput:
    ingredient_id: uuid.UUID
    counted_qty: Decimal


def compute_effective_recipe_qty(qty_base: Decimal, yield_loss_pct: Decimal) -> Decimal:
    """Return gross base ingredient quantity accounting for yield loss percentage."""
    if yield_loss_pct < Decimal("0") or yield_loss_pct >= Decimal("100"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="yield_loss_pct must be >= 0 and < 100",
        )
    divisor = Decimal("1") - (yield_loss_pct / Decimal("100"))
    return quantize_qty(qty_base / divisor)


def compute_new_wac(
    old_qty: Decimal, old_cost: Decimal, in_qty: Decimal, in_cost: Decimal
) -> Decimal:
    """Compute moving weighted average cost per base unit."""
    if old_qty <= ZERO_QTY:
        return quantize_qty(in_cost)
    total_qty = old_qty + in_qty
    if total_qty <= ZERO_QTY:
        return quantize_qty(in_cost)
    weighted = ((old_qty * old_cost) + (in_qty * in_cost)) / total_qty
    return quantize_qty(weighted)


class InventoryService:
    """Atomic, deadlock-safe multi-branch inventory and COGS engine."""

    @staticmethod
    async def lock_branch_stocks(
        db: AsyncSession,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        ingredient_ids: list[uuid.UUID] | set[uuid.UUID],
    ) -> dict[uuid.UUID, BranchStock]:
        """Ensure branch_stocks rows exist and lock them in ascending ingredient_id order."""
        sorted_ids = sorted(set(ingredient_ids))
        if not sorted_ids:
            return {}

        # Validate all ingredients belong to tenant
        found_ingredients = (
            await db.scalars(
                select(Ingredient.id).where(
                    Ingredient.tenant_id == tenant_id,
                    Ingredient.id.in_(sorted_ids),
                )
            )
        ).all()
        if len(found_ingredients) != len(sorted_ids):
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="One or more ingredients not found in tenant",
            )

        # Idempotent upsert in sorted order to avoid race conditions
        insert_rows = [
            {
                "id": uuid.uuid4(),
                "tenant_id": tenant_id,
                "branch_id": branch_id,
                "ingredient_id": ing_id,
                "on_hand_qty": ZERO_QTY,
                "avg_unit_cost": ZERO_QTY,
            }
            for ing_id in sorted_ids
        ]
        stmt = (
            pg_insert(BranchStock)
            .values(insert_rows)
            .on_conflict_do_nothing(constraint="uq_branch_stocks_branch_ingredient")
        )
        await db.execute(stmt)

        locked = (
            await db.scalars(
                select(BranchStock)
                .where(
                    BranchStock.tenant_id == tenant_id,
                    BranchStock.branch_id == branch_id,
                    BranchStock.ingredient_id.in_(sorted_ids),
                )
                .order_by(BranchStock.ingredient_id.asc())
                .with_for_update()
            )
        ).all()
        return {row.ingredient_id: row for row in locked}

    @staticmethod
    async def create_and_receive_purchase_order(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        user_id: uuid.UUID,
        supplier_id: uuid.UUID | None,
        invoice_no: str | None,
        items: list[PurchaseLineInput],
        receive_immediately: bool = True,
    ) -> PurchaseOrder:
        """Create a purchase order and optionally receive it atomically with WAC updates."""
        if not items:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Purchase order requires at least one item",
            )

        total_amount = ZERO_MONEY
        po = PurchaseOrder(
            tenant_id=tenant_id,
            branch_id=branch_id,
            supplier_id=supplier_id,
            invoice_no=invoice_no.strip() if invoice_no else None,
            status=(
                PurchaseOrderStatus.RECEIVED
                if receive_immediately
                else PurchaseOrderStatus.DRAFT
            ),
            total_amount=ZERO_MONEY,
            received_at=datetime.now(UTC) if receive_immediately else None,
            created_by=user_id,
        )
        db.add(po)
        await db.flush()

        po_items: list[PurchaseOrderItem] = []
        for line in items:
            if line.input_qty <= ZERO_QTY or line.to_base_factor <= ZERO_QTY:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="input_qty and to_base_factor must be > 0",
                )
            if line.line_total_cost < ZERO_MONEY:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="line_total_cost cannot be negative",
                )
            base_qty = quantize_qty(line.input_qty * line.to_base_factor)
            line_cost = quantize_money(line.line_total_cost)
            total_amount = quantize_money(total_amount + line_cost)

            poi = PurchaseOrderItem(
                tenant_id=tenant_id,
                purchase_order_id=po.id,
                ingredient_id=line.ingredient_id,
                input_qty=quantize_qty(line.input_qty),
                input_unit_name=line.input_unit_name,
                to_base_factor=quantize_qty(line.to_base_factor),
                base_qty=base_qty,
                line_total_cost=line_cost,
            )
            db.add(poi)
            po_items.append(poi)

        po.total_amount = total_amount
        await db.flush()

        if receive_immediately:
            await InventoryService._apply_purchase_receive(
                db, tenant_id, branch_id, user_id, po, po_items
            )

        return po

    @staticmethod
    async def receive_existing_purchase_order(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        user_id: uuid.UUID,
        po: PurchaseOrder,
    ) -> PurchaseOrder:
        """Receive a DRAFT purchase order and update branch WAC."""
        if po.status != PurchaseOrderStatus.DRAFT:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Purchase order status is '{po.status.value}', expected DRAFT",
            )
        po.status = PurchaseOrderStatus.RECEIVED
        po.received_at = datetime.now(UTC)
        await InventoryService._apply_purchase_receive(
            db, tenant_id, branch_id, user_id, po, po.items
        )
        return po

    @staticmethod
    async def _apply_purchase_receive(
        db: AsyncSession,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        user_id: uuid.UUID,
        po: PurchaseOrder,
        items: list[PurchaseOrderItem],
    ) -> None:
        stocks = await InventoryService.lock_branch_stocks(
            db, tenant_id, branch_id, [i.ingredient_id for i in items]
        )
        for item in items:
            stock = stocks[item.ingredient_id]
            in_qty = item.base_qty
            in_cost = quantize_qty(item.line_total_cost / in_qty)
            new_wac = compute_new_wac(
                stock.on_hand_qty, stock.avg_unit_cost, in_qty, in_cost
            )
            stock.on_hand_qty = quantize_qty(stock.on_hand_qty + in_qty)
            stock.avg_unit_cost = new_wac

            db.add(
                StockMovement(
                    tenant_id=tenant_id,
                    branch_id=branch_id,
                    ingredient_id=item.ingredient_id,
                    movement_type=StockMovementType.PURCHASE_IN,
                    qty_delta=in_qty,
                    unit_cost_snapshot=in_cost,
                    total_cost=quantize_money(item.line_total_cost),
                    reference_type="PURCHASE",
                    reference_id=po.id,
                    reason=f"Purchase receive {po.invoice_no or po.id}",
                    created_by=user_id,
                )
            )

    @staticmethod
    async def deduct_for_order(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        user_id: uuid.UUID,
        order: Order,
        order_items_with_option_ids: list[tuple[OrderItem, list[uuid.UUID]]],
    ) -> list[LowStockAlert]:
        """Deduct BOM ingredients for order items & modifiers and snapshot COGS."""
        menu_item_ids = {oi.menu_item_id for oi, _ in order_items_with_option_ids}
        modifier_opt_ids = {
            opt_id
            for _, opt_ids in order_items_with_option_ids
            for opt_id in opt_ids
        }

        menu_recipes: dict[uuid.UUID, list[RecipeItem]] = {}
        if menu_item_ids:
            rows = (
                await db.scalars(
                    select(RecipeItem).where(
                        RecipeItem.tenant_id == tenant_id,
                        RecipeItem.menu_item_id.in_(menu_item_ids),
                    )
                )
            ).all()
            for r in rows:
                if r.menu_item_id is not None:
                    menu_recipes.setdefault(r.menu_item_id, []).append(r)

        mod_recipes: dict[uuid.UUID, list[RecipeItem]] = {}
        if modifier_opt_ids:
            rows = (
                await db.scalars(
                    select(RecipeItem).where(
                        RecipeItem.tenant_id == tenant_id,
                        RecipeItem.modifier_option_id.in_(modifier_opt_ids),
                    )
                )
            ).all()
            for r in rows:
                if r.modifier_option_id is not None:
                    mod_recipes.setdefault(r.modifier_option_id, []).append(r)

        involved_ingredient_ids: set[uuid.UUID] = set()
        for oi, opt_ids in order_items_with_option_ids:
            for r in menu_recipes.get(oi.menu_item_id, []):
                involved_ingredient_ids.add(r.ingredient_id)
            for opt_id in opt_ids:
                for r in mod_recipes.get(opt_id, []):
                    involved_ingredient_ids.add(r.ingredient_id)

        if not involved_ingredient_ids:
            return []

        stocks = await InventoryService.lock_branch_stocks(
            db, tenant_id, branch_id, involved_ingredient_ids
        )

        for oi, opt_ids in order_items_with_option_ids:
            qty_per_ing: dict[uuid.UUID, Decimal] = {}
            for r in menu_recipes.get(oi.menu_item_id, []):
                eff = compute_effective_recipe_qty(r.qty_base, r.yield_loss_pct)
                qty_per_ing[r.ingredient_id] = quantize_qty(
                    qty_per_ing.get(r.ingredient_id, ZERO_QTY)
                    + (eff * Decimal(oi.quantity))
                )
            for opt_id in opt_ids:
                for r in mod_recipes.get(opt_id, []):
                    eff = compute_effective_recipe_qty(r.qty_base, r.yield_loss_pct)
                    qty_per_ing[r.ingredient_id] = quantize_qty(
                        qty_per_ing.get(r.ingredient_id, ZERO_QTY)
                        + (eff * Decimal(oi.quantity))
                    )

            if not qty_per_ing:
                continue

            item_cogs_total = ZERO_MONEY
            for ing_id in sorted(qty_per_ing.keys()):
                deduct_qty = qty_per_ing[ing_id]
                if deduct_qty <= ZERO_QTY:
                    continue
                stock = stocks[ing_id]
                unit_cost = stock.avg_unit_cost
                line_cost = quantize_money(deduct_qty * unit_cost)
                stock.on_hand_qty = quantize_qty(stock.on_hand_qty - deduct_qty)
                item_cogs_total = quantize_money(item_cogs_total + line_cost)

                db.add(
                    StockMovement(
                        tenant_id=tenant_id,
                        branch_id=branch_id,
                        ingredient_id=ing_id,
                        movement_type=StockMovementType.SALE_DEDUCTION,
                        qty_delta=-deduct_qty,
                        unit_cost_snapshot=unit_cost,
                        total_cost=line_cost,
                        reference_type="ORDER_ITEM",
                        reference_id=oi.id,
                        reason=f"Sale {order.order_number}: {oi.item_name_snapshot}",
                        created_by=user_id,
                    )
                )

            oi.cogs_total_snapshot = item_cogs_total
            oi.cogs_unit_snapshot = quantize_money(
                item_cogs_total / Decimal(oi.quantity)
            )
            oi.inventory_deducted = True

        # Check low stock thresholds on affected ingredients
        ingredients = (
            await db.scalars(
                select(Ingredient).where(
                    Ingredient.tenant_id == tenant_id,
                    Ingredient.id.in_(involved_ingredient_ids),
                )
            )
        ).all()
        alerts: list[LowStockAlert] = []
        for ing in ingredients:
            stock = stocks[ing.id]
            if stock.on_hand_qty <= ing.low_stock_threshold:
                alerts.append(
                    LowStockAlert(
                        ingredient_id=ing.id,
                        ingredient_name=ing.name,
                        base_unit=ing.base_unit.value,
                        on_hand_qty=stock.on_hand_qty,
                        low_stock_threshold=ing.low_stock_threshold,
                    )
                )
        return alerts

    @staticmethod
    async def handle_void(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        user_id: uuid.UUID,
        order_item: OrderItem,
        prior_status: OrderItemStatus,
        void_reason: str,
        restock_inventory: bool | None = None,
    ) -> None:
        """Restock ingredients if voided pre-prep, or log wastage cost if voided post-prep."""
        should_restock = (
            (prior_status == OrderItemStatus.PENDING)
            if restock_inventory is None
            else restock_inventory
        )

        if not order_item.inventory_deducted:
            order_item.cogs_unit_snapshot = ZERO_MONEY
            order_item.cogs_total_snapshot = ZERO_MONEY
            return

        deductions = (
            await db.scalars(
                select(StockMovement)
                .where(
                    StockMovement.tenant_id == tenant_id,
                    StockMovement.branch_id == branch_id,
                    StockMovement.reference_type == "ORDER_ITEM",
                    StockMovement.reference_id == order_item.id,
                    StockMovement.movement_type == StockMovementType.SALE_DEDUCTION,
                )
                .order_by(StockMovement.ingredient_id.asc())
            )
        ).all()

        if not deductions:
            order_item.cogs_unit_snapshot = ZERO_MONEY
            order_item.cogs_total_snapshot = ZERO_MONEY
            return

        if should_restock:
            stocks = await InventoryService.lock_branch_stocks(
                db, tenant_id, branch_id, [m.ingredient_id for m in deductions]
            )
            for ded in deductions:
                restore_qty = quantize_qty(abs(ded.qty_delta))
                stock = stocks[ded.ingredient_id]
                stock.on_hand_qty = quantize_qty(stock.on_hand_qty + restore_qty)
                db.add(
                    StockMovement(
                        tenant_id=tenant_id,
                        branch_id=branch_id,
                        ingredient_id=ded.ingredient_id,
                        movement_type=StockMovementType.VOID_RETURN,
                        qty_delta=restore_qty,
                        unit_cost_snapshot=ded.unit_cost_snapshot,
                        total_cost=ded.total_cost,
                        reference_type="ORDER_ITEM",
                        reference_id=order_item.id,
                        reason=f"Void return: {void_reason}",
                        created_by=user_id,
                    )
                )
        else:
            for ded in deductions:
                db.add(
                    StockMovement(
                        tenant_id=tenant_id,
                        branch_id=branch_id,
                        ingredient_id=ded.ingredient_id,
                        movement_type=StockMovementType.WASTAGE,
                        qty_delta=ZERO_QTY,
                        unit_cost_snapshot=ded.unit_cost_snapshot,
                        total_cost=ded.total_cost,
                        reference_type="ORDER_ITEM",
                        reference_id=order_item.id,
                        reason=f"Voided after prep: {void_reason}",
                        created_by=user_id,
                    )
                )

        order_item.cogs_unit_snapshot = ZERO_MONEY
        order_item.cogs_total_snapshot = ZERO_MONEY

    @staticmethod
    async def record_wastage(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        user_id: uuid.UUID,
        ingredient_id: uuid.UUID,
        qty_base: Decimal,
        reason: str,
    ) -> StockMovement:
        """Deduct manual wastage quantity at current branch WAC."""
        if qty_base <= ZERO_QTY:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Wastage quantity must be > 0",
            )
        stocks = await InventoryService.lock_branch_stocks(
            db, tenant_id, branch_id, [ingredient_id]
        )
        stock = stocks[ingredient_id]
        qty_q = quantize_qty(qty_base)
        unit_cost = stock.avg_unit_cost
        total_cost = quantize_money(qty_q * unit_cost)
        stock.on_hand_qty = quantize_qty(stock.on_hand_qty - qty_q)

        movement = StockMovement(
            tenant_id=tenant_id,
            branch_id=branch_id,
            ingredient_id=ingredient_id,
            movement_type=StockMovementType.WASTAGE,
            qty_delta=-qty_q,
            unit_cost_snapshot=unit_cost,
            total_cost=total_cost,
            reference_type="MANUAL",
            reference_id=None,
            reason=reason.strip(),
            created_by=user_id,
        )
        db.add(movement)
        await db.flush()
        return movement

    @staticmethod
    async def record_stocktake(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        user_id: uuid.UUID,
        notes: str | None,
        counts: list[StocktakeCountInput],
    ) -> Stocktake:
        """Reconcile physical counted stock against system on_hand_qty."""
        if not counts:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Stocktake requires at least one ingredient count",
            )
        stocks = await InventoryService.lock_branch_stocks(
            db, tenant_id, branch_id, [c.ingredient_id for c in counts]
        )
        stocktake = Stocktake(
            tenant_id=tenant_id,
            branch_id=branch_id,
            notes=notes.strip() if notes else None,
            created_by=user_id,
        )
        db.add(stocktake)
        await db.flush()

        for entry in counts:
            if entry.counted_qty < ZERO_QTY:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Counted quantity cannot be negative",
                )
            stock = stocks[entry.ingredient_id]
            system_qty = stock.on_hand_qty
            counted_qty = quantize_qty(entry.counted_qty)
            variance_qty = quantize_qty(counted_qty - system_qty)
            unit_cost = stock.avg_unit_cost
            variance_cost = quantize_money(variance_qty * unit_cost)
            abs_cost = quantize_money(abs(variance_qty) * unit_cost)

            db.add(
                StocktakeItem(
                    tenant_id=tenant_id,
                    stocktake_id=stocktake.id,
                    ingredient_id=entry.ingredient_id,
                    system_qty=system_qty,
                    counted_qty=counted_qty,
                    variance_qty=variance_qty,
                    variance_cost=variance_cost,
                )
            )

            stock.on_hand_qty = counted_qty
            if variance_qty != ZERO_QTY:
                db.add(
                    StockMovement(
                        tenant_id=tenant_id,
                        branch_id=branch_id,
                        ingredient_id=entry.ingredient_id,
                        movement_type=StockMovementType.STOCKTAKE_ADJ,
                        qty_delta=variance_qty,
                        unit_cost_snapshot=unit_cost,
                        total_cost=abs_cost,
                        reference_type="STOCKTAKE",
                        reference_id=stocktake.id,
                        reason=notes or "Physical stocktake reconciliation",
                        created_by=user_id,
                    )
                )

        await db.flush()
        return stocktake

    @staticmethod
    async def transfer_stock(
        db: AsyncSession,
        *,
        tenant_id: uuid.UUID,
        from_branch_id: uuid.UUID,
        to_branch_id: uuid.UUID,
        user_id: uuid.UUID,
        ingredient_id: uuid.UUID,
        qty_base: Decimal,
        notes: str | None,
    ) -> tuple[StockMovement, StockMovement]:
        """Transfer stock atomically between two branches within the same tenant."""
        if from_branch_id == to_branch_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Source and destination branches must be different",
            )
        if qty_base <= ZERO_QTY:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Transfer quantity must be > 0",
            )

        branches = (
            await db.scalars(
                select(Branch.id).where(
                    Branch.tenant_id == tenant_id,
                    Branch.id.in_([from_branch_id, to_branch_id]),
                )
            )
        ).all()
        if len(branches) != 2:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="One or more branches not found in tenant",
            )

        # Lock branches in deterministic UUID order to prevent deadlocks
        branch_order = sorted([from_branch_id, to_branch_id])
        stocks_by_branch: dict[uuid.UUID, BranchStock] = {}
        for b_id in branch_order:
            locked = await InventoryService.lock_branch_stocks(
                db, tenant_id, b_id, [ingredient_id]
            )
            stocks_by_branch[b_id] = locked[ingredient_id]

        src_stock = stocks_by_branch[from_branch_id]
        dst_stock = stocks_by_branch[to_branch_id]
        qty_q = quantize_qty(qty_base)
        transfer_unit_cost = src_stock.avg_unit_cost
        transfer_total_cost = quantize_money(qty_q * transfer_unit_cost)
        transfer_ref = uuid.uuid4()

        src_stock.on_hand_qty = quantize_qty(src_stock.on_hand_qty - qty_q)
        dst_new_wac = compute_new_wac(
            dst_stock.on_hand_qty, dst_stock.avg_unit_cost, qty_q, transfer_unit_cost
        )
        dst_stock.on_hand_qty = quantize_qty(dst_stock.on_hand_qty + qty_q)
        dst_stock.avg_unit_cost = dst_new_wac

        out_mov = StockMovement(
            tenant_id=tenant_id,
            branch_id=from_branch_id,
            ingredient_id=ingredient_id,
            movement_type=StockMovementType.TRANSFER_OUT,
            qty_delta=-qty_q,
            unit_cost_snapshot=transfer_unit_cost,
            total_cost=transfer_total_cost,
            reference_type="TRANSFER",
            reference_id=transfer_ref,
            reason=notes or "Inter-branch transfer out",
            created_by=user_id,
        )
        in_mov = StockMovement(
            tenant_id=tenant_id,
            branch_id=to_branch_id,
            ingredient_id=ingredient_id,
            movement_type=StockMovementType.TRANSFER_IN,
            qty_delta=qty_q,
            unit_cost_snapshot=transfer_unit_cost,
            total_cost=transfer_total_cost,
            reference_type="TRANSFER",
            reference_id=transfer_ref,
            reason=notes or "Inter-branch transfer in",
            created_by=user_id,
        )
        db.add_all([out_mov, in_mov])
        await db.flush()
        return out_mov, in_mov
