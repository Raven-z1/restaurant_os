from decimal import Decimal
import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, require_roles, resolve_branch_id
from app.core.money import quantize_money, quantize_qty
from app.db.base import ZERO_MONEY, ZERO_QTY
from app.db.session import get_db
from app.models import (
    BranchStock,
    Ingredient,
    MenuItem,
    ModifierOption,
    RecipeItem,
)
from app.models.enums import UserRole
from app.schemas.inventory_finance import (
    RecipeItemOut,
    RecipeSetRequest,
    RecipeTargetSummaryOut,
)
from app.services.inventory_service import compute_effective_recipe_qty

router = APIRouter(prefix="/recipes", tags=["recipes"])


async def _build_target_summary(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    branch_id: uuid.UUID,
    target_type: str,
    target_id: uuid.UUID,
    target_name: str,
    selling_price: Decimal,
    recipes: list[RecipeItem],
    ingredients_map: dict[uuid.UUID, Ingredient],
    stocks_map: dict[uuid.UUID, BranchStock],
) -> RecipeTargetSummaryOut:
    items_out: list[RecipeItemOut] = []
    total_cost = ZERO_MONEY
    for r in recipes:
        ing = ingredients_map[r.ingredient_id]
        stock = stocks_map.get(r.ingredient_id)
        avg_cost = stock.avg_unit_cost if stock else ZERO_QTY
        eff_qty = compute_effective_recipe_qty(r.qty_base, r.yield_loss_pct)
        line_cost = quantize_money(eff_qty * avg_cost)
        total_cost = quantize_money(total_cost + line_cost)
        items_out.append(
            RecipeItemOut(
                id=r.id,
                ingredient_id=r.ingredient_id,
                ingredient_name=ing.name,
                base_unit=ing.base_unit,
                qty_base=r.qty_base,
                yield_loss_pct=r.yield_loss_pct,
                effective_qty_base=eff_qty,
                avg_unit_cost=avg_cost,
                line_cost=line_cost,
            )
        )
    food_cost_pct = (
        quantize_money((total_cost / selling_price) * Decimal("100"))
        if selling_price > ZERO_MONEY
        else ZERO_MONEY
    )
    return RecipeTargetSummaryOut(
        target_type=target_type,
        target_id=target_id,
        target_name=target_name,
        selling_price=quantize_money(selling_price),
        total_cost=total_cost,
        food_cost_pct=food_cost_pct,
        items=items_out,
    )


@router.get("", response_model=list[RecipeTargetSummaryOut])
async def list_all_recipes(
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[RecipeTargetSummaryOut]:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    menu_items = (
        await db.scalars(
            select(MenuItem)
            .where(MenuItem.tenant_id == ctx.tenant_id)
            .order_by(MenuItem.name.asc())
        )
    ).all()
    mod_options = (
        await db.scalars(
            select(ModifierOption)
            .where(ModifierOption.tenant_id == ctx.tenant_id)
            .order_by(ModifierOption.name.asc())
        )
    ).all()
    recipe_rows = (
        await db.scalars(
            select(RecipeItem).where(RecipeItem.tenant_id == ctx.tenant_id)
        )
    ).all()
    ings = (
        await db.scalars(
            select(Ingredient).where(Ingredient.tenant_id == ctx.tenant_id)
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

    ing_map = {i.id: i for i in ings}
    stock_map = {s.ingredient_id: s for s in stocks}
    by_menu: dict[uuid.UUID, list[RecipeItem]] = {}
    by_mod: dict[uuid.UUID, list[RecipeItem]] = {}
    for r in recipe_rows:
        if r.menu_item_id is not None:
            by_menu.setdefault(r.menu_item_id, []).append(r)
        elif r.modifier_option_id is not None:
            by_mod.setdefault(r.modifier_option_id, []).append(r)

    result: list[RecipeTargetSummaryOut] = []
    for mi in menu_items:
        result.append(
            await _build_target_summary(
                db,
                tenant_id=ctx.tenant_id,
                branch_id=branch_id,
                target_type="MENU_ITEM",
                target_id=mi.id,
                target_name=mi.name,
                selling_price=mi.price,
                recipes=by_menu.get(mi.id, []),
                ingredients_map=ing_map,
                stocks_map=stock_map,
            )
        )
    for opt in mod_options:
        result.append(
            await _build_target_summary(
                db,
                tenant_id=ctx.tenant_id,
                branch_id=branch_id,
                target_type="MODIFIER_OPTION",
                target_id=opt.id,
                target_name=f"Modifier: {opt.name}",
                selling_price=opt.price_delta,
                recipes=by_mod.get(opt.id, []),
                ingredients_map=ing_map,
                stocks_map=stock_map,
            )
        )
    return result


async def _load_single_target(
    db: AsyncSession,
    *,
    tenant_id: uuid.UUID,
    branch_id: uuid.UUID,
    target_type: str,
    target_id: uuid.UUID,
    target_name: str,
    selling_price: Decimal,
) -> RecipeTargetSummaryOut:
    cond = (
        RecipeItem.menu_item_id == target_id
        if target_type == "MENU_ITEM"
        else RecipeItem.modifier_option_id == target_id
    )
    recipes = (
        await db.scalars(
            select(RecipeItem).where(RecipeItem.tenant_id == tenant_id, cond)
        )
    ).all()
    ing_ids = {r.ingredient_id for r in recipes}
    ings = (
        (
            await db.scalars(
                select(Ingredient).where(
                    Ingredient.tenant_id == tenant_id, Ingredient.id.in_(ing_ids)
                )
            )
        ).all()
        if ing_ids
        else []
    )
    stocks = (
        (
            await db.scalars(
                select(BranchStock).where(
                    BranchStock.tenant_id == tenant_id,
                    BranchStock.branch_id == branch_id,
                    BranchStock.ingredient_id.in_(ing_ids),
                )
            )
        ).all()
        if ing_ids
        else []
    )
    return await _build_target_summary(
        db,
        tenant_id=tenant_id,
        branch_id=branch_id,
        target_type=target_type,
        target_id=target_id,
        target_name=target_name,
        selling_price=selling_price,
        recipes=list(recipes),
        ingredients_map={i.id: i for i in ings},
        stocks_map={s.ingredient_id: s for s in stocks},
    )


async def _validate_recipe_ingredients(
    db: AsyncSession, tenant_id: uuid.UUID, payload: RecipeSetRequest
) -> None:
    if not payload.items:
        return
    ing_ids = {i.ingredient_id for i in payload.items}
    found = (
        await db.scalars(
            select(Ingredient.id).where(
                Ingredient.tenant_id == tenant_id, Ingredient.id.in_(ing_ids)
            )
        )
    ).all()
    if len(found) != len(ing_ids):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="One or more ingredients not found in tenant",
        )


@router.get("/menu-items/{menu_item_id}", response_model=RecipeTargetSummaryOut)
async def get_menu_item_recipe(
    menu_item_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> RecipeTargetSummaryOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    mi = await db.scalar(
        select(MenuItem).where(
            MenuItem.id == menu_item_id, MenuItem.tenant_id == ctx.tenant_id
        )
    )
    if mi is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Menu item not found")
    return await _load_single_target(
        db,
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        target_type="MENU_ITEM",
        target_id=mi.id,
        target_name=mi.name,
        selling_price=mi.price,
    )


@router.put("/menu-items/{menu_item_id}", response_model=RecipeTargetSummaryOut)
async def set_menu_item_recipe(
    menu_item_id: uuid.UUID,
    payload: RecipeSetRequest,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> RecipeTargetSummaryOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    mi = await db.scalar(
        select(MenuItem).where(
            MenuItem.id == menu_item_id, MenuItem.tenant_id == ctx.tenant_id
        )
    )
    if mi is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Menu item not found")
    await _validate_recipe_ingredients(db, ctx.tenant_id, payload)

    await db.execute(
        delete(RecipeItem).where(
            RecipeItem.tenant_id == ctx.tenant_id,
            RecipeItem.menu_item_id == mi.id,
        )
    )
    for line in payload.items:
        db.add(
            RecipeItem(
                tenant_id=ctx.tenant_id,
                menu_item_id=mi.id,
                modifier_option_id=None,
                ingredient_id=line.ingredient_id,
                qty_base=quantize_qty(line.qty_base),
                yield_loss_pct=quantize_money(line.yield_loss_pct),
            )
        )
    await db.commit()
    return await _load_single_target(
        db,
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        target_type="MENU_ITEM",
        target_id=mi.id,
        target_name=mi.name,
        selling_price=mi.price,
    )


@router.get("/modifier-options/{modifier_option_id}", response_model=RecipeTargetSummaryOut)
async def get_modifier_option_recipe(
    modifier_option_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> RecipeTargetSummaryOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    opt = await db.scalar(
        select(ModifierOption).where(
            ModifierOption.id == modifier_option_id,
            ModifierOption.tenant_id == ctx.tenant_id,
        )
    )
    if opt is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Modifier option not found"
        )
    return await _load_single_target(
        db,
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        target_type="MODIFIER_OPTION",
        target_id=opt.id,
        target_name=f"Modifier: {opt.name}",
        selling_price=opt.price_delta,
    )


@router.put("/modifier-options/{modifier_option_id}", response_model=RecipeTargetSummaryOut)
async def set_modifier_option_recipe(
    modifier_option_id: uuid.UUID,
    payload: RecipeSetRequest,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> RecipeTargetSummaryOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    opt = await db.scalar(
        select(ModifierOption).where(
            ModifierOption.id == modifier_option_id,
            ModifierOption.tenant_id == ctx.tenant_id,
        )
    )
    if opt is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Modifier option not found"
        )
    await _validate_recipe_ingredients(db, ctx.tenant_id, payload)

    await db.execute(
        delete(RecipeItem).where(
            RecipeItem.tenant_id == ctx.tenant_id,
            RecipeItem.modifier_option_id == opt.id,
        )
    )
    for line in payload.items:
        db.add(
            RecipeItem(
                tenant_id=ctx.tenant_id,
                menu_item_id=None,
                modifier_option_id=opt.id,
                ingredient_id=line.ingredient_id,
                qty_base=quantize_qty(line.qty_base),
                yield_loss_pct=quantize_money(line.yield_loss_pct),
            )
        )
    await db.commit()
    return await _load_single_target(
        db,
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        target_type="MODIFIER_OPTION",
        target_id=opt.id,
        target_name=f"Modifier: {opt.name}",
        selling_price=opt.price_delta,
    )
