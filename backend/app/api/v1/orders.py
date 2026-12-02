from datetime import UTC, datetime
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.ws import ws_manager
from app.core.deps import TenantContext, require_tenant, resolve_branch_id
from app.core.money import quantize_money
from app.db.session import get_db
from app.models import (
    MenuItem,
    ModifierGroup,
    Order,
    OrderItem,
    OrderItemModifier,
    TableSession,
    User,
)
from app.models.enums import OrderItemStatus, SessionStatus
from app.schemas.pos import (
    OrderCreate,
    OrderItemOut,
    OrderItemStatusUpdate,
    OrderItemVoidRequest,
    OrderOut,
)
from app.services.kds_helpers import (
    build_kds_ticket,
    get_menu_item_stations,
    get_order_table_names,
)
from app.services.inventory_service import InventoryService

router = APIRouter(prefix="/orders", tags=["orders"])
order_items_router = APIRouter(prefix="/order-items", tags=["orders"])


async def _load_order(
    db: AsyncSession, tenant_id: uuid.UUID, order_id: uuid.UUID
) -> Order | None:
    return await db.scalar(
        select(Order)
        .where(Order.id == order_id, Order.tenant_id == tenant_id)
        .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
    )


@router.get("", response_model=list[OrderOut])
async def list_orders(
    session_id: uuid.UUID | None = Query(default=None),
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[OrderOut]:
    """List orders for the current branch, optionally filtered by session."""
    stmt = (
        select(Order)
        .where(Order.tenant_id == ctx.tenant_id, Order.branch_id == branch_id)
        .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
    )
    if session_id is not None:
        stmt = stmt.where(Order.session_id == session_id)
    orders = (await db.scalars(stmt.order_by(Order.created_at.desc()))).all()
    return [OrderOut.model_validate(o) for o in orders]


@router.post("", response_model=OrderOut, status_code=status.HTTP_201_CREATED)
async def create_order(
    payload: OrderCreate,
    response: Response,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> OrderOut:
    """Create a kitchen/bar order idempotently using client_uuid."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    if payload.client_uuid is not None:
        existing = await db.scalar(
            select(Order)
            .where(
                Order.tenant_id == ctx.tenant_id,
                Order.client_uuid == payload.client_uuid,
            )
            .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
        )
        if existing is not None:
            response.status_code = status.HTTP_200_OK
            return OrderOut.model_validate(existing)

    session_obj = await db.scalar(
        select(TableSession).where(
            TableSession.id == payload.session_id,
            TableSession.tenant_id == ctx.tenant_id,
            TableSession.branch_id == branch_id,
        )
    )
    if session_obj is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Table session not found"
        )
    if session_obj.status != SessionStatus.OPEN:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot add orders to a closed or merged session",
        )

    menu_item_ids = {item.menu_item_id for item in payload.items}
    menu_items = (
        await db.scalars(
            select(MenuItem)
            .where(
                MenuItem.tenant_id == ctx.tenant_id,
                MenuItem.id.in_(menu_item_ids),
            )
            .options(
                selectinload(MenuItem.modifier_groups).selectinload(ModifierGroup.options)
            )
        )
    ).all()
    menu_by_id = {m.id: m for m in menu_items}
    if len(menu_by_id) != len(menu_item_ids):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="One or more menu items not found in tenant",
        )

    order_count = await db.scalar(
        select(func.count(Order.id)).where(
            Order.tenant_id == ctx.tenant_id, Order.branch_id == branch_id
        )
    )
    order_number = f"ORD-{(order_count or 0) + 1:04d}"

    order = Order(
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        session_id=session_obj.id,
        client_uuid=payload.client_uuid,
        order_number=order_number,
        created_by=ctx.user_id,
    )
    db.add(order)
    await db.flush()

    order_items_with_options: list[tuple[OrderItem, list[uuid.UUID]]] = []
    for line in payload.items:
        menu_item = menu_by_id[line.menu_item_id]
        if not menu_item.is_available:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Menu item '{menu_item.name}' is currently unavailable",
            )

        option_map = {
            opt.id: (grp, opt)
            for grp in menu_item.modifier_groups
            for opt in grp.options
        }
        selected_counts_by_group: dict[uuid.UUID, int] = {}
        selected_options = []
        for opt_id in dict.fromkeys(line.modifier_option_ids):
            if opt_id not in option_map:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Invalid modifier option for menu item",
                )
            grp, opt = option_map[opt_id]
            selected_counts_by_group[grp.id] = selected_counts_by_group.get(grp.id, 0) + 1
            if selected_counts_by_group[grp.id] > grp.max_select:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Too many selections for modifier group '{grp.name}'",
                )
            selected_options.append(opt)

        for grp in menu_item.modifier_groups:
            if grp.is_required and selected_counts_by_group.get(grp.id, 0) < 1:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail=f"Modifier group '{grp.name}' is required for '{menu_item.name}'",
                )

        order_item = OrderItem(
            tenant_id=ctx.tenant_id,
            branch_id=branch_id,
            order_id=order.id,
            menu_item_id=menu_item.id,
            item_name_snapshot=menu_item.name,
            unit_price_snapshot=quantize_money(menu_item.price),
            quantity=line.quantity,
            notes=line.notes,
            status=OrderItemStatus.PENDING,
        )
        db.add(order_item)
        await db.flush()

        for opt in selected_options:
            db.add(
                OrderItemModifier(
                    tenant_id=ctx.tenant_id,
                    order_item_id=order_item.id,
                    modifier_name_snapshot=opt.name,
                    price_delta_snapshot=quantize_money(opt.price_delta),
                )
            )
        order_items_with_options.append((order_item, [opt.id for opt in selected_options]))

    low_stock_alerts = await InventoryService.deduct_for_order(
        db,
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        user_id=ctx.user_id,
        order=order,
        order_items_with_option_ids=order_items_with_options,
    )

    await db.commit()
    loaded = await _load_order(db, ctx.tenant_id, order.id)
    kds_ticket = await build_kds_ticket(db, loaded)
    items_by_station: dict[str, list[dict]] = {}
    for k_item in kds_ticket.items:
        station_key = k_item.station.value
        items_by_station.setdefault(station_key, []).append(
            k_item.model_dump(mode="json")
        )

    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "order.created",
        {
            "order_id": str(order.id),
            "session_id": str(session_obj.id),
            "order_number": order.order_number,
        },
    )
    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "kds.ticket_created",
        {
            "order_id": str(order.id),
            "order_number": order.order_number,
            "session_id": str(session_obj.id),
            "table_names": kds_ticket.table_names,
            "waiter_name": kds_ticket.waiter_name,
            "created_at": order.created_at.isoformat(),
            "stations": sorted(items_by_station.keys()),
            "items_by_station": items_by_station,
        },
    )
    for alert in low_stock_alerts:
        await ws_manager.broadcast(
            ctx.tenant_id,
            branch_id,
            "inventory.low_stock",
            {
                "ingredient_id": str(alert.ingredient_id),
                "ingredient_name": alert.ingredient_name,
                "base_unit": alert.base_unit,
                "on_hand_qty": str(alert.on_hand_qty),
                "low_stock_threshold": str(alert.low_stock_threshold),
            },
        )
    return OrderOut.model_validate(loaded)


@router.patch("/items/{order_item_id}/status", response_model=OrderItemOut)
async def update_order_item_status(
    order_item_id: uuid.UUID,
    payload: OrderItemStatusUpdate,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> OrderItemOut:
    """Update kitchen preparation status for an order item."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    if payload.status == OrderItemStatus.VOIDED:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Use /void endpoint with void_reason to void an item",
        )
    item = await db.scalar(
        select(OrderItem)
        .where(
            OrderItem.id == order_item_id,
            OrderItem.tenant_id == ctx.tenant_id,
            OrderItem.branch_id == branch_id,
        )
        .options(selectinload(OrderItem.modifiers))
    )
    if item is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Order item not found")
    if item.status == OrderItemStatus.VOIDED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot change status of a voided item",
        )
    item.status = payload.status
    await db.commit()
    await db.refresh(item)
    order = await db.scalar(select(Order).where(Order.id == item.order_id))
    station_map = await get_menu_item_stations(db, ctx.tenant_id, {item.menu_item_id})
    item_station = station_map.get(item.menu_item_id)
    table_names = (
        await get_order_table_names(db, ctx.tenant_id, order.session_id)
        if order
        else []
    )
    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "order_item.status_changed",
        {
            "order_item_id": str(item.id),
            "order_id": str(item.order_id),
            "order_number": order.order_number if order else "",
            "item_name": item.item_name_snapshot,
            "quantity": item.quantity,
            "station": item_station.value if item_station else "KITCHEN",
            "table_names": table_names,
            "status": item.status.value,
        },
    )
    return OrderItemOut.model_validate(item)


async def _perform_void_order_item(
    order_item_id: uuid.UUID,
    payload: OrderItemVoidRequest,
    ctx: TenantContext,
    branch_id: uuid.UUID,
    db: AsyncSession,
) -> OrderItemOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    item = await db.scalar(
        select(OrderItem)
        .where(
            OrderItem.id == order_item_id,
            OrderItem.tenant_id == ctx.tenant_id,
            OrderItem.branch_id == branch_id,
        )
        .options(selectinload(OrderItem.modifiers))
    )
    if item is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Order item not found")
    if item.status == OrderItemStatus.VOIDED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT, detail="Order item is already voided"
        )

    prior_status = item.status
    item.status = OrderItemStatus.VOIDED
    item.void_reason = payload.void_reason
    item.voided_by = ctx.user_id
    item.voided_at = datetime.now(UTC)

    await InventoryService.handle_void(
        db,
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        user_id=ctx.user_id,
        order_item=item,
        prior_status=prior_status,
        void_reason=payload.void_reason,
        restock_inventory=payload.restock_inventory,
    )
    await db.commit()
    await db.refresh(item)

    order = await db.scalar(select(Order).where(Order.id == item.order_id))
    station_map = await get_menu_item_stations(db, ctx.tenant_id, {item.menu_item_id})
    item_station = station_map.get(item.menu_item_id)
    table_names = (
        await get_order_table_names(db, ctx.tenant_id, order.session_id)
        if order
        else []
    )
    actor_name = (
        await db.scalar(select(User.full_name).where(User.id == ctx.user_id))
    ) or "Staff"

    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "order_item.status_changed",
        {
            "order_item_id": str(item.id),
            "order_id": str(item.order_id),
            "status": item.status.value,
        },
    )
    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "kds.item_voided",
        {
            "order_id": str(item.order_id),
            "order_number": order.order_number if order else "",
            "session_id": str(order.session_id) if order else "",
            "order_item_id": str(item.id),
            "item_name": item.item_name_snapshot,
            "quantity": item.quantity,
            "station": item_station.value if item_station else "KITCHEN",
            "table_names": table_names,
            "void_reason": item.void_reason,
            "voided_by_name": actor_name,
            "voided_at": item.voided_at.isoformat() if item.voided_at else None,
        },
    )
    return OrderItemOut.model_validate(item)


@router.post("/items/{order_item_id}/void", response_model=OrderItemOut)
async def void_order_item(
    order_item_id: uuid.UUID,
    payload: OrderItemVoidRequest,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> OrderItemOut:
    """Soft-void an order item while preserving immutable audit trail."""
    return await _perform_void_order_item(order_item_id, payload, ctx, branch_id, db)


@order_items_router.patch("/{order_item_id}/void", response_model=OrderItemOut)
async def patch_void_order_item(
    order_item_id: uuid.UUID,
    payload: OrderItemVoidRequest,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> OrderItemOut:
    """Soft-void an order item via /order-items/{id}/void."""
    return await _perform_void_order_item(order_item_id, payload, ctx, branch_id, db)
