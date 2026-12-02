import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.models import (
    Category,
    DiningTable,
    MenuItem,
    Order,
    OrderItem,
    User,
)
from app.models.enums import Station
from app.schemas.pos import OrderItemModifierOut
from app.schemas.printing_kds import KdsOrderItemOut, KdsTicketOut


async def get_order_table_names(
    db: AsyncSession, tenant_id: uuid.UUID, session_id: uuid.UUID
) -> list[str]:
    """Return sorted table names attached to a session."""
    tables = (
        await db.scalars(
            select(DiningTable.name)
            .where(
                DiningTable.tenant_id == tenant_id,
                DiningTable.active_session_id == session_id,
            )
            .order_by(DiningTable.name.asc())
        )
    ).all()
    if tables:
        return list(tables)
    return ["Walk-In / Closed"]


async def get_menu_item_stations(
    db: AsyncSession, tenant_id: uuid.UUID, menu_item_ids: set[uuid.UUID]
) -> dict[uuid.UUID, Station]:
    """Map menu_item_id -> Category.station for a tenant."""
    if not menu_item_ids:
        return {}
    rows = (
        await db.execute(
            select(MenuItem.id, Category.station)
            .join(Category, Category.id == MenuItem.category_id)
            .where(MenuItem.tenant_id == tenant_id, MenuItem.id.in_(menu_item_ids))
        )
    ).all()
    return {row[0]: row[1] for row in rows}


async def build_kds_ticket(
    db: AsyncSession,
    order: Order,
    station_filter: Station | None = None,
) -> KdsTicketOut:
    """Build a station-enriched KDS ticket from an Order ORM object."""
    if not order.items:
        loaded = await db.scalar(
            select(Order)
            .where(Order.id == order.id)
            .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
        )
        if loaded is not None:
            order = loaded

    menu_ids = {item.menu_item_id for item in order.items}
    station_map = await get_menu_item_stations(db, order.tenant_id, menu_ids)
    table_names = await get_order_table_names(db, order.tenant_id, order.session_id)
    waiter_name = (
        await db.scalar(select(User.full_name).where(User.id == order.created_by))
    ) or "Staff"

    kds_items: list[KdsOrderItemOut] = []
    for item in order.items:
        item_station = station_map.get(item.menu_item_id, Station.KITCHEN)
        if station_filter is not None and item_station != station_filter:
            continue
        kds_items.append(
            KdsOrderItemOut(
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
                modifiers=[
                    OrderItemModifierOut.model_validate(m) for m in item.modifiers
                ],
            )
        )

    return KdsTicketOut(
        order_id=order.id,
        order_number=order.order_number,
        session_id=order.session_id,
        table_names=table_names,
        waiter_name=waiter_name,
        created_at=order.created_at,
        items=kds_items,
    )
