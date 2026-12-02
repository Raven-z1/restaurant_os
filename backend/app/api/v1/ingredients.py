import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.deps import TenantContext, require_roles, require_tenant
from app.core.money import quantize_qty
from app.db.session import get_db
from app.models import Ingredient, IngredientUom
from app.models.enums import UserRole
from app.schemas.inventory_finance import (
    IngredientCreate,
    IngredientOut,
    IngredientUomCreate,
    IngredientUomOut,
    IngredientUpdate,
)

router = APIRouter(prefix="/ingredients", tags=["ingredients"])


async def _load_ingredient(
    db: AsyncSession, tenant_id: uuid.UUID, ingredient_id: uuid.UUID
) -> Ingredient | None:
    return await db.scalar(
        select(Ingredient)
        .where(Ingredient.id == ingredient_id, Ingredient.tenant_id == tenant_id)
        .options(selectinload(Ingredient.uoms))
    )


@router.get("", response_model=list[IngredientOut])
async def list_ingredients(
    include_inactive: bool = Query(default=False),
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> list[IngredientOut]:
    stmt = (
        select(Ingredient)
        .where(Ingredient.tenant_id == ctx.tenant_id)
        .options(selectinload(Ingredient.uoms))
    )
    if not include_inactive:
        stmt = stmt.where(Ingredient.is_active.is_(True))
    rows = (
        await db.scalars(stmt.order_by(Ingredient.category.asc(), Ingredient.name.asc()))
    ).all()
    return [IngredientOut.model_validate(r) for r in rows]


@router.post("", response_model=IngredientOut, status_code=status.HTTP_201_CREATED)
async def create_ingredient(
    payload: IngredientCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> IngredientOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    ingredient = Ingredient(
        tenant_id=ctx.tenant_id,
        name=payload.name.strip(),
        sku=payload.sku.strip() if payload.sku else None,
        category=payload.category.strip(),
        base_unit=payload.base_unit,
        low_stock_threshold=quantize_qty(payload.low_stock_threshold),
        is_active=payload.is_active,
    )
    db.add(ingredient)
    await db.flush()

    seen_units: set[str] = set()
    for uom in payload.uoms:
        u_name = uom.unit_name.strip()
        if u_name.lower() in seen_units:
            continue
        seen_units.add(u_name.lower())
        db.add(
            IngredientUom(
                tenant_id=ctx.tenant_id,
                ingredient_id=ingredient.id,
                unit_name=u_name,
                to_base_factor=quantize_qty(uom.to_base_factor),
            )
        )

    await db.commit()
    loaded = await _load_ingredient(db, ctx.tenant_id, ingredient.id)
    return IngredientOut.model_validate(loaded)


@router.patch("/{ingredient_id}", response_model=IngredientOut)
async def update_ingredient(
    ingredient_id: uuid.UUID,
    payload: IngredientUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> IngredientOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    ing = await _load_ingredient(db, ctx.tenant_id, ingredient_id)
    if ing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Ingredient not found")

    if payload.name is not None:
        ing.name = payload.name.strip()
    if payload.sku is not None:
        ing.sku = payload.sku.strip() or None
    if payload.category is not None:
        ing.category = payload.category.strip()
    if payload.low_stock_threshold is not None:
        ing.low_stock_threshold = quantize_qty(payload.low_stock_threshold)
    if payload.is_active is not None:
        ing.is_active = payload.is_active

    await db.commit()
    loaded = await _load_ingredient(db, ctx.tenant_id, ing.id)
    return IngredientOut.model_validate(loaded)


@router.post(
    "/{ingredient_id}/uoms",
    response_model=IngredientUomOut,
    status_code=status.HTTP_201_CREATED,
)
async def add_ingredient_uom(
    ingredient_id: uuid.UUID,
    payload: IngredientUomCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> IngredientUomOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    ing = await _load_ingredient(db, ctx.tenant_id, ingredient_id)
    if ing is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Ingredient not found")

    u_name = payload.unit_name.strip()
    dup = await db.scalar(
        select(IngredientUom).where(
            IngredientUom.ingredient_id == ing.id,
            IngredientUom.unit_name == u_name,
        )
    )
    if dup is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="UOM already exists for ingredient",
        )

    uom = IngredientUom(
        tenant_id=ctx.tenant_id,
        ingredient_id=ing.id,
        unit_name=u_name,
        to_base_factor=quantize_qty(payload.to_base_factor),
    )
    db.add(uom)
    await db.commit()
    await db.refresh(uom)
    return IngredientUomOut.model_validate(uom)


@router.delete("/{ingredient_id}/uoms/{uom_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_ingredient_uom(
    ingredient_id: uuid.UUID,
    uom_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> None:
    uom = await db.scalar(
        select(IngredientUom).where(
            IngredientUom.id == uom_id,
            IngredientUom.ingredient_id == ingredient_id,
            IngredientUom.tenant_id == ctx.tenant_id,
        )
    )
    if uom is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="UOM not found")
    await db.delete(uom)
    await db.commit()
