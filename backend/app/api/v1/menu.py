import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.core.deps import TenantContext, require_roles, require_tenant
from app.core.money import quantize_money
from app.db.session import get_db
from app.models import (
    Category,
    MenuItem,
    MenuItemModifierGroup,
    ModifierGroup,
    ModifierOption,
)
from app.models.enums import UserRole
from app.schemas.menu import (
    CategoryCreate,
    CategoryOut,
    CategoryUpdate,
    MenuItemCreate,
    MenuItemOut,
    MenuItemUpdate,
    ModifierGroupCreate,
    ModifierGroupOut,
    ModifierGroupUpdate,
    ModifierOptionCreate,
    ModifierOptionOut,
    ModifierOptionUpdate,
)

router = APIRouter(prefix="/menu", tags=["menu"])


async def _load_menu_item(
    db: AsyncSession, tenant_id: uuid.UUID, item_id: uuid.UUID
) -> MenuItem | None:
    return await db.scalar(
        select(MenuItem)
        .where(MenuItem.id == item_id, MenuItem.tenant_id == tenant_id)
        .options(
            selectinload(MenuItem.modifier_groups).selectinload(ModifierGroup.options)
        )
    )


async def _load_modifier_group(
    db: AsyncSession, tenant_id: uuid.UUID, group_id: uuid.UUID
) -> ModifierGroup | None:
    return await db.scalar(
        select(ModifierGroup)
        .where(ModifierGroup.id == group_id, ModifierGroup.tenant_id == tenant_id)
        .options(selectinload(ModifierGroup.options))
    )


# --- Categories ---


@router.get("/categories", response_model=list[CategoryOut])
async def list_categories(
    include_inactive: bool = Query(default=False),
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> list[CategoryOut]:
    stmt = select(Category).where(Category.tenant_id == ctx.tenant_id)
    if not include_inactive:
        stmt = stmt.where(Category.is_active.is_(True))
    rows = (await db.scalars(stmt.order_by(Category.sort_order.asc(), Category.name.asc()))).all()
    return [CategoryOut.model_validate(c) for c in rows]


@router.post("/categories", response_model=CategoryOut, status_code=status.HTTP_201_CREATED)
async def create_category(
    payload: CategoryCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> CategoryOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    cat = Category(
        tenant_id=ctx.tenant_id,
        name=payload.name,
        sort_order=payload.sort_order,
        station=payload.station,
        is_active=payload.is_active,
    )
    db.add(cat)
    await db.commit()
    await db.refresh(cat)
    return CategoryOut.model_validate(cat)


@router.patch("/categories/{category_id}", response_model=CategoryOut)
async def update_category(
    category_id: uuid.UUID,
    payload: CategoryUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> CategoryOut:
    cat = await db.scalar(
        select(Category).where(Category.id == category_id, Category.tenant_id == ctx.tenant_id)
    )
    if cat is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Category not found")
    for field in ("name", "sort_order", "station", "is_active"):
        value = getattr(payload, field)
        if value is not None:
            setattr(cat, field, value)
    await db.commit()
    await db.refresh(cat)
    return CategoryOut.model_validate(cat)


@router.delete("/categories/{category_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_category(
    category_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> None:
    cat = await db.scalar(
        select(Category).where(Category.id == category_id, Category.tenant_id == ctx.tenant_id)
    )
    if cat is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Category not found")
    has_items = await db.scalar(
        select(MenuItem.id).where(
            MenuItem.category_id == category_id, MenuItem.tenant_id == ctx.tenant_id
        )
    )
    if has_items is not None:
        cat.is_active = False
        await db.commit()
        return
    await db.delete(cat)
    await db.commit()


# --- Modifier Groups & Options ---


@router.get("/modifier-groups", response_model=list[ModifierGroupOut])
async def list_modifier_groups(
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> list[ModifierGroupOut]:
    groups = (
        await db.scalars(
            select(ModifierGroup)
            .where(ModifierGroup.tenant_id == ctx.tenant_id)
            .options(selectinload(ModifierGroup.options))
            .order_by(ModifierGroup.name.asc())
        )
    ).all()
    return [ModifierGroupOut.model_validate(g) for g in groups]


@router.post(
    "/modifier-groups", response_model=ModifierGroupOut, status_code=status.HTTP_201_CREATED
)
async def create_modifier_group(
    payload: ModifierGroupCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> ModifierGroupOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    group = ModifierGroup(
        tenant_id=ctx.tenant_id,
        name=payload.name,
        is_required=payload.is_required,
        max_select=payload.max_select,
    )
    db.add(group)
    await db.flush()
    for opt in payload.options:
        db.add(
            ModifierOption(
                tenant_id=ctx.tenant_id,
                modifier_group_id=group.id,
                name=opt.name,
                price_delta=quantize_money(opt.price_delta),
            )
        )
    await db.commit()
    loaded = await _load_modifier_group(db, ctx.tenant_id, group.id)
    return ModifierGroupOut.model_validate(loaded)


@router.patch("/modifier-groups/{group_id}", response_model=ModifierGroupOut)
async def update_modifier_group(
    group_id: uuid.UUID,
    payload: ModifierGroupUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> ModifierGroupOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    group = await _load_modifier_group(db, ctx.tenant_id, group_id)
    if group is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Modifier group not found"
        )
    if payload.name is not None:
        group.name = payload.name
    if payload.is_required is not None:
        group.is_required = payload.is_required
    if payload.max_select is not None:
        group.max_select = payload.max_select
    await db.commit()
    loaded = await _load_modifier_group(db, ctx.tenant_id, group.id)
    return ModifierGroupOut.model_validate(loaded)


@router.delete("/modifier-groups/{group_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_modifier_group(
    group_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> None:
    group = await db.scalar(
        select(ModifierGroup).where(
            ModifierGroup.id == group_id, ModifierGroup.tenant_id == ctx.tenant_id
        )
    )
    if group is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Modifier group not found"
        )
    await db.delete(group)
    await db.commit()


@router.post(
    "/modifier-groups/{group_id}/options",
    response_model=ModifierOptionOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_modifier_option(
    group_id: uuid.UUID,
    payload: ModifierOptionCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> ModifierOptionOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    group = await db.scalar(
        select(ModifierGroup).where(
            ModifierGroup.id == group_id, ModifierGroup.tenant_id == ctx.tenant_id
        )
    )
    if group is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Modifier group not found"
        )
    option = ModifierOption(
        tenant_id=ctx.tenant_id,
        modifier_group_id=group.id,
        name=payload.name,
        price_delta=quantize_money(payload.price_delta),
    )
    db.add(option)
    await db.commit()
    await db.refresh(option)
    return ModifierOptionOut.model_validate(option)


@router.patch("/modifier-options/{option_id}", response_model=ModifierOptionOut)
async def update_modifier_option(
    option_id: uuid.UUID,
    payload: ModifierOptionUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> ModifierOptionOut:
    option = await db.scalar(
        select(ModifierOption).where(
            ModifierOption.id == option_id, ModifierOption.tenant_id == ctx.tenant_id
        )
    )
    if option is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Modifier option not found"
        )
    if payload.name is not None:
        option.name = payload.name
    if payload.price_delta is not None:
        option.price_delta = quantize_money(payload.price_delta)
    await db.commit()
    await db.refresh(option)
    return ModifierOptionOut.model_validate(option)


@router.delete("/modifier-options/{option_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_modifier_option(
    option_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> None:
    option = await db.scalar(
        select(ModifierOption).where(
            ModifierOption.id == option_id, ModifierOption.tenant_id == ctx.tenant_id
        )
    )
    if option is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Modifier option not found"
        )
    await db.delete(option)
    await db.commit()


# --- Menu Items ---


async def _validate_category_and_groups(
    db: AsyncSession,
    tenant_id: uuid.UUID,
    category_id: uuid.UUID | None,
    group_ids: list[uuid.UUID] | None,
) -> None:
    if category_id is not None:
        cat = await db.scalar(
            select(Category).where(Category.id == category_id, Category.tenant_id == tenant_id)
        )
        if cat is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Category not found in tenant"
            )
    if group_ids:
        unique_ids = set(group_ids)
        found = (
            await db.scalars(
                select(ModifierGroup.id).where(
                    ModifierGroup.tenant_id == tenant_id,
                    ModifierGroup.id.in_(unique_ids),
                )
            )
        ).all()
        if len(found) != len(unique_ids):
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="One or more modifier groups not found in tenant",
            )


@router.get("/items", response_model=list[MenuItemOut])
async def list_menu_items(
    category_id: uuid.UUID | None = Query(default=None),
    include_unavailable: bool = Query(default=True),
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> list[MenuItemOut]:
    stmt = (
        select(MenuItem)
        .where(MenuItem.tenant_id == ctx.tenant_id)
        .options(
            selectinload(MenuItem.modifier_groups).selectinload(ModifierGroup.options)
        )
    )
    if category_id is not None:
        stmt = stmt.where(MenuItem.category_id == category_id)
    if not include_unavailable:
        stmt = stmt.where(MenuItem.is_available.is_(True))
    items = (await db.scalars(stmt.order_by(MenuItem.name.asc()))).all()
    return [MenuItemOut.model_validate(item) for item in items]


@router.post("/items", response_model=MenuItemOut, status_code=status.HTTP_201_CREATED)
async def create_menu_item(
    payload: MenuItemCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> MenuItemOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    await _validate_category_and_groups(
        db, ctx.tenant_id, payload.category_id, payload.modifier_group_ids
    )
    item = MenuItem(
        tenant_id=ctx.tenant_id,
        category_id=payload.category_id,
        name=payload.name,
        price=quantize_money(payload.price),
        description=payload.description,
        image_url=payload.image_url,
        is_available=payload.is_available,
    )
    db.add(item)
    await db.flush()
    for group_id in dict.fromkeys(payload.modifier_group_ids):
        db.add(
            MenuItemModifierGroup(
                tenant_id=ctx.tenant_id,
                menu_item_id=item.id,
                modifier_group_id=group_id,
            )
        )
    await db.commit()
    loaded = await _load_menu_item(db, ctx.tenant_id, item.id)
    return MenuItemOut.model_validate(loaded)


@router.get("/items/{item_id}", response_model=MenuItemOut)
async def get_menu_item(
    item_id: uuid.UUID,
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> MenuItemOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    item = await _load_menu_item(db, ctx.tenant_id, item_id)
    if item is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Menu item not found")
    return MenuItemOut.model_validate(item)


@router.patch("/items/{item_id}", response_model=MenuItemOut)
async def update_menu_item(
    item_id: uuid.UUID,
    payload: MenuItemUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> MenuItemOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    item = await _load_menu_item(db, ctx.tenant_id, item_id)
    if item is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Menu item not found")

    await _validate_category_and_groups(
        db, ctx.tenant_id, payload.category_id, payload.modifier_group_ids
    )
    if payload.category_id is not None:
        item.category_id = payload.category_id
    if payload.name is not None:
        item.name = payload.name
    if payload.price is not None:
        item.price = quantize_money(payload.price)
    if payload.description is not None:
        item.description = payload.description
    if payload.image_url is not None:
        item.image_url = payload.image_url
    if payload.is_available is not None:
        item.is_available = payload.is_available

    if payload.modifier_group_ids is not None:
        await db.execute(
            delete(MenuItemModifierGroup).where(
                MenuItemModifierGroup.menu_item_id == item.id,
                MenuItemModifierGroup.tenant_id == ctx.tenant_id,
            )
        )
        for group_id in dict.fromkeys(payload.modifier_group_ids):
            db.add(
                MenuItemModifierGroup(
                    tenant_id=ctx.tenant_id,
                    menu_item_id=item.id,
                    modifier_group_id=group_id,
                )
            )

    await db.commit()
    db.expire_all()
    loaded = await _load_menu_item(db, ctx.tenant_id, item.id)
    return MenuItemOut.model_validate(loaded)


@router.delete("/items/{item_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_menu_item(
    item_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> None:
    item = await db.scalar(
        select(MenuItem).where(MenuItem.id == item_id, MenuItem.tenant_id == ctx.tenant_id)
    )
    if item is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Menu item not found")
    item.is_available = False
    await db.commit()
