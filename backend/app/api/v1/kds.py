from datetime import UTC, datetime, timedelta
import uuid

from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.ws import ws_manager
from app.core.deps import TenantContext, require_roles, resolve_branch_id
from app.db.session import get_db
from app.models import Order, OrderItem, User
from app.models.enums import OrderItemStatus, Station, UserRole
from app.schemas.pos import OrderItemStatusUpdate
from app.schemas.printing_kds import KdsOrderItemOut, KdsStationBody, KdsTicketOut
from app.services.kds_helpers import (
    build_kds_ticket,
    get_menu_item_stations,
    get_order_table_names,
)

router = APIRouter(prefix="/kds", tags=["kds"])

KDS_ROLES = (UserRole.KITCHEN, UserRole.MANAGER, UserRole.OWNER)
ACTIVE_KDS_STATUSES = {
    OrderItemStatus.PENDING,
    OrderItemStatus.PREPARING,
    OrderItemStatus.READY,
}


@router.get("/orders", response_model=list[KdsTicketOut])
async def list_kds_orders(
    station: Station | None = Query(default=None),
    include_bumped: bool = Query(default=False),
    ctx: TenantContext = Depends(require_roles(*KDS_ROLES)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[KdsTicketOut]:
    """List active or bumped KDS tickets filtered by kitchen/bar station."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    cutoff = datetime.now(UTC) - timedelta(hours=24)
    orders = (
        await db.scalars(
            select(Order)
            .where(
                Order.tenant_id == ctx.tenant_id,
                Order.branch_id == branch_id,
                Order.created_at >= cutoff,
            )
            .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
            .order_by(Order.created_at.asc())
        )
    ).all()

    tickets: list[KdsTicketOut] = []
    for order in orders:
        ticket = await build_kds_ticket(db, order, station_filter=station)
        if not ticket.items:
            continue
        has_active = any(item.status in ACTIVE_KDS_STATUSES for item in ticket.items)
        has_served = any(item.status == OrderItemStatus.SERVED for item in ticket.items)
        if include_bumped:
            if not has_active and has_served:
                tickets.append(ticket)
        else:
            if has_active:
                tickets.append(ticket)

    if include_bumped:
        tickets.sort(key=lambda t: t.created_at, reverse=True)
    return tickets


@router.patch("/items/{order_item_id}/status", response_model=KdsOrderItemOut)
async def update_kds_item_status(
    order_item_id: uuid.UUID,
    payload: OrderItemStatusUpdate,
    ctx: TenantContext = Depends(require_roles(*KDS_ROLES)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> KdsOrderItemOut:
    """Toggle KDS item status (PENDING -> PREPARING -> READY -> SERVED)."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    if payload.status == OrderItemStatus.VOIDED:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Use void endpoint to void an order item",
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
    item_station = station_map.get(item.menu_item_id, Station.KITCHEN)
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
            "station": item_station.value,
            "table_names": table_names,
            "status": item.status.value,
        },
    )

    return KdsOrderItemOut(
        id=item.id,
        order_id=item.order_id,
        menu_item_id=item.menu_item_id,
        item_name_snapshot=item.item_name_snapshot,
        quantity=item.quantity,
        notes=item.notes,
        status=item.status,
        station=item_station,
        void_reason=item.void_reason,
        voided_at=item.voided_at,
        modifiers=item.modifiers,
    )


@router.patch("/orders/{order_id}/bump", response_model=KdsTicketOut)
async def bump_kds_order(
    order_id: uuid.UUID,
    station: Station | None = Query(default=None),
    body: KdsStationBody | None = Body(default=None),
    ctx: TenantContext = Depends(require_roles(*KDS_ROLES)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> KdsTicketOut:
    """Mark active items in an order (optionally per station) as SERVED and notify waiters."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    target_station = station or (body.station if body else None)

    order = await db.scalar(
        select(Order)
        .where(
            Order.id == order_id,
            Order.tenant_id == ctx.tenant_id,
            Order.branch_id == branch_id,
        )
        .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
    )
    if order is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Order not found")

    station_map = await get_menu_item_stations(
        db, ctx.tenant_id, {i.menu_item_id for i in order.items}
    )
    bumped_items: list[OrderItem] = []
    for item in order.items:
        item_station = station_map.get(item.menu_item_id, Station.KITCHEN)
        if target_station is not None and item_station != target_station:
            continue
        if item.status in ACTIVE_KDS_STATUSES:
            item.status = OrderItemStatus.SERVED
            bumped_items.append(item)

    if not bumped_items:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="No active items to bump on this ticket",
        )

    await db.commit()
    table_names = await get_order_table_names(db, ctx.tenant_id, order.session_id)
    actor_name = (
        await db.scalar(select(User.full_name).where(User.id == ctx.user_id))
    ) or "Kitchen"

    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "kds.ticket_bumped",
        {
            "order_id": str(order.id),
            "order_number": order.order_number,
            "session_id": str(order.session_id),
            "table_names": table_names,
            "station": target_station.value if target_station else "ALL",
            "bumped_by_name": actor_name,
            "item_count": len(bumped_items),
        },
    )
    return await build_kds_ticket(db, order, station_filter=target_station)


@router.patch("/orders/{order_id}/recall", response_model=KdsTicketOut)
async def recall_kds_order(
    order_id: uuid.UUID,
    station: Station | None = Query(default=None),
    body: KdsStationBody | None = Body(default=None),
    ctx: TenantContext = Depends(require_roles(*KDS_ROLES)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> KdsTicketOut:
    """Restore bumped SERVED items back to PREPARING on the active KDS board."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    target_station = station or (body.station if body else None)

    order = await db.scalar(
        select(Order)
        .where(
            Order.id == order_id,
            Order.tenant_id == ctx.tenant_id,
            Order.branch_id == branch_id,
        )
        .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
    )
    if order is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Order not found")

    station_map = await get_menu_item_stations(
        db, ctx.tenant_id, {i.menu_item_id for i in order.items}
    )
    recalled_count = 0
    for item in order.items:
        item_station = station_map.get(item.menu_item_id, Station.KITCHEN)
        if target_station is not None and item_station != target_station:
            continue
        if item.status == OrderItemStatus.SERVED:
            item.status = OrderItemStatus.PREPARING
            recalled_count += 1

    if recalled_count == 0:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="No bumped items to recall on this ticket",
        )

    await db.commit()
    table_names = await get_order_table_names(db, ctx.tenant_id, order.session_id)
    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "kds.ticket_recalled",
        {
            "order_id": str(order.id),
            "order_number": order.order_number,
            "session_id": str(order.session_id),
            "table_names": table_names,
            "station": target_station.value if target_station else "ALL",
        },
    )
    return await build_kds_ticket(db, order, station_filter=target_station)
