import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.deps import TenantContext, require_roles, require_tenant, resolve_branch_id
from app.core.money import quantize_money
from app.db.base import ZERO_QTY
from app.db.session import get_db
from app.models import BranchStock, Ingredient, StockMovement, Stocktake
from app.models.enums import StockMovementType, UserRole
from app.schemas.inventory_finance import (
    BranchStockOut,
    IngredientUomOut,
    StockMovementOut,
    StockTransferCreate,
    StockTransferOut,
    StocktakeCreate,
    StocktakeItemOut,
    StocktakeOut,
    WastageCreate,
)
from app.services.inventory_service import InventoryService, StocktakeCountInput

router = APIRouter(prefix="/inventory", tags=["inventory"])


@router.get("/stock", response_model=list[BranchStockOut])
async def list_branch_stock(
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[BranchStockOut]:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    ingredients = (
        await db.scalars(
            select(Ingredient)
            .where(Ingredient.tenant_id == ctx.tenant_id, Ingredient.is_active.is_(True))
            .options(selectinload(Ingredient.uoms))
            .order_by(Ingredient.category.asc(), Ingredient.name.asc())
        )
    ).all()
    stocks = (
        await db.scalars(
            select(BranchStock).where(
                BranchStock.tenant_id == ctx.tenant_id,
                BranchStock.branch_id == branch_id,
            )
        )
    ).all()
    stock_map = {s.ingredient_id: s for s in stocks}

    out: list[BranchStockOut] = []
    for ing in ingredients:
        st = stock_map.get(ing.id)
        on_hand = st.on_hand_qty if st else ZERO_QTY
        avg_cost = st.avg_unit_cost if st else ZERO_QTY
        value = quantize_money(on_hand * avg_cost)
        out.append(
            BranchStockOut(
                ingredient_id=ing.id,
                ingredient_name=ing.name,
                sku=ing.sku,
                category=ing.category,
                base_unit=ing.base_unit,
                low_stock_threshold=ing.low_stock_threshold,
                on_hand_qty=on_hand,
                avg_unit_cost=avg_cost,
                stock_value=value,
                is_low_stock=on_hand <= ing.low_stock_threshold,
                is_negative=on_hand < ZERO_QTY,
                updated_at=st.updated_at if st else None,
                uoms=[IngredientUomOut.model_validate(u) for u in ing.uoms],
            )
        )
    return out


@router.get("/movements", response_model=list[StockMovementOut])
async def list_stock_movements(
    ingredient_id: uuid.UUID | None = Query(default=None),
    movement_type: StockMovementType | None = Query(default=None),
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[StockMovementOut]:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    stmt = select(StockMovement).where(
        StockMovement.tenant_id == ctx.tenant_id,
        StockMovement.branch_id == branch_id,
    )
    if ingredient_id is not None:
        stmt = stmt.where(StockMovement.ingredient_id == ingredient_id)
    if movement_type is not None:
        stmt = stmt.where(StockMovement.movement_type == movement_type)
    rows = (
        await db.scalars(stmt.order_by(StockMovement.created_at.desc()).limit(200))
    ).all()

    ing_ids = {r.ingredient_id for r in rows}
    ings = (
        (
            await db.scalars(
                select(Ingredient).where(
                    Ingredient.tenant_id == ctx.tenant_id, Ingredient.id.in_(ing_ids)
                )
            )
        ).all()
        if ing_ids
        else []
    )
    ing_map = {i.id: i for i in ings}

    out: list[StockMovementOut] = []
    for r in rows:
        m_out = StockMovementOut.model_validate(r)
        ing = ing_map.get(r.ingredient_id)
        if ing:
            m_out.ingredient_name = ing.name
            m_out.base_unit = ing.base_unit
        out.append(m_out)
    return out


@router.post("/wastage", response_model=StockMovementOut, status_code=status.HTTP_201_CREATED)
async def create_wastage(
    payload: WastageCreate,
    ctx: TenantContext = Depends(
        require_roles(UserRole.OWNER, UserRole.MANAGER, UserRole.CASHIER, UserRole.KITCHEN)
    ),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> StockMovementOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    movement = await InventoryService.record_wastage(
        db,
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        user_id=ctx.user_id,
        ingredient_id=payload.ingredient_id,
        qty_base=payload.qty_base,
        reason=payload.reason,
    )
    await db.commit()
    await db.refresh(movement)
    ing = await db.scalar(select(Ingredient).where(Ingredient.id == movement.ingredient_id))
    out = StockMovementOut.model_validate(movement)
    if ing:
        out.ingredient_name = ing.name
        out.base_unit = ing.base_unit
    return out


@router.get("/stocktakes", response_model=list[StocktakeOut])
async def list_stocktakes(
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[StocktakeOut]:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    rows = (
        await db.scalars(
            select(Stocktake)
            .where(Stocktake.tenant_id == ctx.tenant_id, Stocktake.branch_id == branch_id)
            .options(selectinload(Stocktake.items))
            .order_by(Stocktake.created_at.desc())
            .limit(50)
        )
    ).all()
    ing_ids = {item.ingredient_id for st in rows for item in st.items}
    ings = (
        (
            await db.scalars(
                select(Ingredient).where(
                    Ingredient.tenant_id == ctx.tenant_id, Ingredient.id.in_(ing_ids)
                )
            )
        ).all()
        if ing_ids
        else []
    )
    ing_map = {i.id: i for i in ings}

    result: list[StocktakeOut] = []
    for st in rows:
        items_out: list[StocktakeItemOut] = []
        for item in st.items:
            i_out = StocktakeItemOut.model_validate(item)
            ing = ing_map.get(item.ingredient_id)
            if ing:
                i_out.ingredient_name = ing.name
                i_out.base_unit = ing.base_unit
            items_out.append(i_out)
        result.append(
            StocktakeOut(
                id=st.id,
                tenant_id=st.tenant_id,
                branch_id=st.branch_id,
                notes=st.notes,
                created_by=st.created_by,
                created_at=st.created_at,
                items=items_out,
            )
        )
    return result


@router.post("/stocktakes", response_model=StocktakeOut, status_code=status.HTTP_201_CREATED)
async def create_stocktake(
    payload: StocktakeCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> StocktakeOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    st = await InventoryService.record_stocktake(
        db,
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        user_id=ctx.user_id,
        notes=payload.notes,
        counts=[
            StocktakeCountInput(ingredient_id=i.ingredient_id, counted_qty=i.counted_qty)
            for i in payload.items
        ],
    )
    await db.commit()
    loaded = await db.scalar(
        select(Stocktake).where(Stocktake.id == st.id).options(selectinload(Stocktake.items))
    )
    ings = (
        await db.scalars(
            select(Ingredient).where(
                Ingredient.tenant_id == ctx.tenant_id,
                Ingredient.id.in_({i.ingredient_id for i in loaded.items}),
            )
        )
    ).all()
    ing_map = {i.id: i for i in ings}
    items_out: list[StocktakeItemOut] = []
    for item in loaded.items:
        i_out = StocktakeItemOut.model_validate(item)
        ing = ing_map.get(item.ingredient_id)
        if ing:
            i_out.ingredient_name = ing.name
            i_out.base_unit = ing.base_unit
        items_out.append(i_out)
    return StocktakeOut(
        id=loaded.id,
        tenant_id=loaded.tenant_id,
        branch_id=loaded.branch_id,
        notes=loaded.notes,
        created_by=loaded.created_by,
        created_at=loaded.created_at,
        items=items_out,
    )


@router.post("/transfers", response_model=StockTransferOut, status_code=status.HTTP_201_CREATED)
async def create_stock_transfer(
    payload: StockTransferCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> StockTransferOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    from_branch_id = payload.from_branch_id or branch_id
    if ctx.branch_id is not None and from_branch_id != ctx.branch_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Branch-bound manager can only transfer from assigned branch",
        )
    out_mov, in_mov = await InventoryService.transfer_stock(
        db,
        tenant_id=ctx.tenant_id,
        from_branch_id=from_branch_id,
        to_branch_id=payload.to_branch_id,
        user_id=ctx.user_id,
        ingredient_id=payload.ingredient_id,
        qty_base=payload.qty_base,
        notes=payload.notes,
    )
    await db.commit()
    await db.refresh(out_mov)
    await db.refresh(in_mov)
    ing = await db.scalar(select(Ingredient).where(Ingredient.id == payload.ingredient_id))
    out_dto = StockMovementOut.model_validate(out_mov)
    in_dto = StockMovementOut.model_validate(in_mov)
    if ing:
        out_dto.ingredient_name = ing.name
        out_dto.base_unit = ing.base_unit
        in_dto.ingredient_name = ing.name
        in_dto.base_unit = ing.base_unit
    return StockTransferOut(out_movement=out_dto, in_movement=in_dto)
