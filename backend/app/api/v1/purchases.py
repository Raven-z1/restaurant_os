import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.deps import TenantContext, require_roles, resolve_branch_id
from app.core.money import quantize_qty
from app.db.session import get_db
from app.models import Ingredient, PurchaseOrder, Supplier
from app.models.enums import UserRole
from app.schemas.inventory_finance import (
    PurchaseOrderCreate,
    PurchaseOrderItemOut,
    PurchaseOrderOut,
)
from app.services.inventory_service import InventoryService, PurchaseLineInput

router = APIRouter(prefix="/purchases", tags=["purchases"])


async def _serialize_purchase_orders(
    db: AsyncSession, tenant_id: uuid.UUID, pos: list[PurchaseOrder]
) -> list[PurchaseOrderOut]:
    if not pos:
        return []
    supplier_ids = {p.supplier_id for p in pos if p.supplier_id is not None}
    ing_ids = {item.ingredient_id for p in pos for item in p.items}

    sup_names: dict[uuid.UUID, str] = {}
    if supplier_ids:
        sups = (
            await db.scalars(
                select(Supplier).where(
                    Supplier.tenant_id == tenant_id, Supplier.id.in_(supplier_ids)
                )
            )
        ).all()
        sup_names = {s.id: s.name for s in sups}

    ing_map: dict[uuid.UUID, Ingredient] = {}
    if ing_ids:
        ings = (
            await db.scalars(
                select(Ingredient).where(
                    Ingredient.tenant_id == tenant_id, Ingredient.id.in_(ing_ids)
                )
            )
        ).all()
        ing_map = {i.id: i for i in ings}

    out: list[PurchaseOrderOut] = []
    for po in pos:
        items_out: list[PurchaseOrderItemOut] = []
        for item in po.items:
            ing = ing_map.get(item.ingredient_id)
            unit_cost = (
                quantize_qty(item.line_total_cost / item.base_qty)
                if item.base_qty > 0
                else quantize_qty(0)
            )
            items_out.append(
                PurchaseOrderItemOut(
                    id=item.id,
                    purchase_order_id=item.purchase_order_id,
                    ingredient_id=item.ingredient_id,
                    ingredient_name=ing.name if ing else None,
                    base_unit=ing.base_unit if ing else None,
                    input_qty=item.input_qty,
                    input_unit_name=item.input_unit_name,
                    to_base_factor=item.to_base_factor,
                    base_qty=item.base_qty,
                    line_total_cost=item.line_total_cost,
                    unit_cost_per_base=unit_cost,
                )
            )
        out.append(
            PurchaseOrderOut(
                id=po.id,
                tenant_id=po.tenant_id,
                branch_id=po.branch_id,
                supplier_id=po.supplier_id,
                supplier_name=sup_names.get(po.supplier_id) if po.supplier_id else None,
                invoice_no=po.invoice_no,
                status=po.status,
                total_amount=po.total_amount,
                received_at=po.received_at,
                created_by=po.created_by,
                created_at=po.created_at,
                items=items_out,
            )
        )
    return out


@router.get("", response_model=list[PurchaseOrderOut])
async def list_purchase_orders(
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[PurchaseOrderOut]:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    pos = (
        await db.scalars(
            select(PurchaseOrder)
            .where(
                PurchaseOrder.tenant_id == ctx.tenant_id,
                PurchaseOrder.branch_id == branch_id,
            )
            .options(selectinload(PurchaseOrder.items))
            .order_by(PurchaseOrder.created_at.desc())
            .limit(100)
        )
    ).all()
    return await _serialize_purchase_orders(db, ctx.tenant_id, list(pos))


@router.post("", response_model=PurchaseOrderOut, status_code=status.HTTP_201_CREATED)
async def create_purchase_order(
    payload: PurchaseOrderCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> PurchaseOrderOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    if payload.supplier_id is not None:
        sup = await db.scalar(
            select(Supplier).where(
                Supplier.id == payload.supplier_id, Supplier.tenant_id == ctx.tenant_id
            )
        )
        if sup is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Supplier not found in tenant"
            )

    ing_ids = {i.ingredient_id for i in payload.items}
    found_ings = (
        await db.scalars(
            select(Ingredient.id).where(
                Ingredient.tenant_id == ctx.tenant_id, Ingredient.id.in_(ing_ids)
            )
        )
    ).all()
    if len(found_ings) != len(ing_ids):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="One or more ingredients not found in tenant",
        )

    po = await InventoryService.create_and_receive_purchase_order(
        db,
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        user_id=ctx.user_id,
        supplier_id=payload.supplier_id,
        invoice_no=payload.invoice_no,
        receive_immediately=payload.receive_immediately,
        items=[
            PurchaseLineInput(
                ingredient_id=line.ingredient_id,
                input_qty=line.input_qty,
                input_unit_name=line.input_unit_name,
                to_base_factor=line.to_base_factor,
                line_total_cost=line.line_total_cost,
            )
            for line in payload.items
        ],
    )
    await db.commit()
    loaded = await db.scalar(
        select(PurchaseOrder)
        .where(PurchaseOrder.id == po.id)
        .options(selectinload(PurchaseOrder.items))
    )
    return (await _serialize_purchase_orders(db, ctx.tenant_id, [loaded]))[0]


@router.post("/{po_id}/receive", response_model=PurchaseOrderOut)
async def receive_purchase_order(
    po_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> PurchaseOrderOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    po = await db.scalar(
        select(PurchaseOrder)
        .where(
            PurchaseOrder.id == po_id,
            PurchaseOrder.tenant_id == ctx.tenant_id,
            PurchaseOrder.branch_id == branch_id,
        )
        .options(selectinload(PurchaseOrder.items))
        .with_for_update()
    )
    if po is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Purchase order not found"
        )
    await InventoryService.receive_existing_purchase_order(
        db,
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        user_id=ctx.user_id,
        po=po,
    )
    await db.commit()
    loaded = await db.scalar(
        select(PurchaseOrder)
        .where(PurchaseOrder.id == po.id)
        .options(selectinload(PurchaseOrder.items))
    )
    return (await _serialize_purchase_orders(db, ctx.tenant_id, [loaded]))[0]
