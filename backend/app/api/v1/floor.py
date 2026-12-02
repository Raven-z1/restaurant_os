from decimal import Decimal
import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import selectinload

from app.api.ws import ws_manager
from app.core.deps import TenantContext, require_roles, require_tenant, resolve_branch_id
from app.core.money import quantize_money
from app.db.session import get_db
from app.models import DiningTable, FloorZone, Order, OrderItem, TableSession
from app.models.enums import OrderItemStatus, TableStatus, UserRole
from app.schemas.pos import (
    ActiveSessionSummary,
    DiningTableCreate,
    DiningTableOut,
    DiningTableUpdate,
    FloorZoneCreate,
    FloorZoneOut,
    FloorZoneUpdate,
)
from app.services.pos_helpers import calculate_order_item_total

router = APIRouter(prefix="/floor", tags=["floor"])


async def _build_session_summaries(
    db: AsyncSession, tenant_id: uuid.UUID, session_ids: list[uuid.UUID]
) -> dict[uuid.UUID, ActiveSessionSummary]:
    if not session_ids:
        return {}
    sessions = (
        await db.scalars(
            select(TableSession).where(
                TableSession.tenant_id == tenant_id,
                TableSession.id.in_(session_ids),
            )
        )
    ).all()
    orders = (
        await db.scalars(
            select(Order)
            .where(Order.tenant_id == tenant_id, Order.session_id.in_(session_ids))
            .options(selectinload(Order.items).selectinload(OrderItem.modifiers))
        )
    ).all()
    totals_by_session: dict[uuid.UUID, Decimal] = {}
    for order in orders:
        total = totals_by_session.get(order.session_id, Decimal("0.00"))
        for item in order.items:
            if item.status != OrderItemStatus.VOIDED:
                total += calculate_order_item_total(item)
        totals_by_session[order.session_id] = quantize_money(total)

    return {
        s.id: ActiveSessionSummary(
            id=s.id,
            status=s.status,
            guest_count=s.guest_count,
            opened_at=s.opened_at,
            running_total=totals_by_session.get(s.id, Decimal("0.00")),
        )
        for s in sessions
    }


@router.get("/zones", response_model=list[FloorZoneOut])
async def list_floor_zones(
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[FloorZoneOut]:
    """List floor zones with tables and active session totals for the branch."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    zones = (
        await db.scalars(
            select(FloorZone)
            .where(FloorZone.tenant_id == ctx.tenant_id, FloorZone.branch_id == branch_id)
            .options(selectinload(FloorZone.tables))
            .order_by(FloorZone.sort_order.asc(), FloorZone.name.asc())
        )
    ).all()

    session_ids = [
        t.active_session_id
        for z in zones
        for t in z.tables
        if t.active_session_id is not None
    ]
    summaries = await _build_session_summaries(db, ctx.tenant_id, session_ids)

    result: list[FloorZoneOut] = []
    for z in zones:
        tables_sorted = sorted(z.tables, key=lambda t: (t.pos_y, t.pos_x, t.name))
        table_outs: list[DiningTableOut] = []
        for t in tables_sorted:
            t_out = DiningTableOut.model_validate(t)
            if t.active_session_id is not None:
                t_out.session_summary = summaries.get(t.active_session_id)
            table_outs.append(t_out)
        z_out = FloorZoneOut(
            id=z.id,
            tenant_id=z.tenant_id,
            branch_id=z.branch_id,
            name=z.name,
            sort_order=z.sort_order,
            tables=table_outs,
        )
        result.append(z_out)
    return result


@router.post("/zones", response_model=FloorZoneOut, status_code=status.HTTP_201_CREATED)
async def create_floor_zone(
    payload: FloorZoneCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> FloorZoneOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    zone = FloorZone(
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        name=payload.name,
        sort_order=payload.sort_order,
    )
    db.add(zone)
    await db.commit()
    await db.refresh(zone)
    await ws_manager.broadcast(
        ctx.tenant_id, branch_id, "table.updated", {"zone_id": str(zone.id)}
    )
    return FloorZoneOut(
        id=zone.id,
        tenant_id=zone.tenant_id,
        branch_id=zone.branch_id,
        name=zone.name,
        sort_order=zone.sort_order,
        tables=[],
    )


@router.patch("/zones/{zone_id}", response_model=FloorZoneOut)
async def update_floor_zone(
    zone_id: uuid.UUID,
    payload: FloorZoneUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> FloorZoneOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    zone = await db.scalar(
        select(FloorZone)
        .where(
            FloorZone.id == zone_id,
            FloorZone.tenant_id == ctx.tenant_id,
            FloorZone.branch_id == branch_id,
        )
        .options(selectinload(FloorZone.tables))
    )
    if zone is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Floor zone not found")
    if payload.name is not None:
        zone.name = payload.name
    if payload.sort_order is not None:
        zone.sort_order = payload.sort_order
    await db.commit()
    await db.refresh(zone)
    return FloorZoneOut(
        id=zone.id,
        tenant_id=zone.tenant_id,
        branch_id=zone.branch_id,
        name=zone.name,
        sort_order=zone.sort_order,
        tables=[DiningTableOut.model_validate(t) for t in zone.tables],
    )


@router.delete("/zones/{zone_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_floor_zone(
    zone_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> None:
    zone = await db.scalar(
        select(FloorZone)
        .where(
            FloorZone.id == zone_id,
            FloorZone.tenant_id == ctx.tenant_id,
            FloorZone.branch_id == branch_id,
        )
        .options(selectinload(FloorZone.tables))
    )
    if zone is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Floor zone not found")
    if any(t.status != TableStatus.AVAILABLE for t in zone.tables):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot delete floor zone with active tables",
        )
    await db.delete(zone)
    await db.commit()


@router.get("/tables", response_model=list[DiningTableOut])
async def list_tables(
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[DiningTableOut]:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    tables = (
        await db.scalars(
            select(DiningTable)
            .where(DiningTable.tenant_id == ctx.tenant_id, DiningTable.branch_id == branch_id)
            .order_by(DiningTable.pos_y.asc(), DiningTable.pos_x.asc(), DiningTable.name.asc())
        )
    ).all()
    session_ids = [t.active_session_id for t in tables if t.active_session_id is not None]
    summaries = await _build_session_summaries(db, ctx.tenant_id, session_ids)
    out: list[DiningTableOut] = []
    for t in tables:
        t_out = DiningTableOut.model_validate(t)
        if t.active_session_id is not None:
            t_out.session_summary = summaries.get(t.active_session_id)
        out.append(t_out)
    return out


@router.post("/tables", response_model=DiningTableOut, status_code=status.HTTP_201_CREATED)
async def create_table(
    payload: DiningTableCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> DiningTableOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    zone = await db.scalar(
        select(FloorZone).where(
            FloorZone.id == payload.floor_zone_id,
            FloorZone.tenant_id == ctx.tenant_id,
            FloorZone.branch_id == branch_id,
        )
    )
    if zone is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Floor zone not found in branch"
        )
    table = DiningTable(
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        floor_zone_id=payload.floor_zone_id,
        name=payload.name,
        capacity=payload.capacity,
        pos_x=payload.pos_x,
        pos_y=payload.pos_y,
        status=TableStatus.AVAILABLE,
    )
    db.add(table)
    await db.commit()
    await db.refresh(table)
    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "table.updated",
        {"table_id": str(table.id), "status": table.status.value},
    )
    return DiningTableOut.model_validate(table)


@router.patch("/tables/{table_id}", response_model=DiningTableOut)
async def update_table(
    table_id: uuid.UUID,
    payload: DiningTableUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> DiningTableOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    table = await db.scalar(
        select(DiningTable).where(
            DiningTable.id == table_id,
            DiningTable.tenant_id == ctx.tenant_id,
            DiningTable.branch_id == branch_id,
        )
    )
    if table is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Table not found")
    if payload.floor_zone_id is not None:
        zone = await db.scalar(
            select(FloorZone).where(
                FloorZone.id == payload.floor_zone_id,
                FloorZone.tenant_id == ctx.tenant_id,
                FloorZone.branch_id == branch_id,
            )
        )
        if zone is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Floor zone not found in branch",
            )
        table.floor_zone_id = payload.floor_zone_id
    for field in ("name", "capacity", "pos_x", "pos_y"):
        val = getattr(payload, field)
        if val is not None:
            setattr(table, field, val)
    await db.commit()
    await db.refresh(table)
    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "table.updated",
        {"table_id": str(table.id), "status": table.status.value},
    )
    return DiningTableOut.model_validate(table)


@router.delete("/tables/{table_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_table(
    table_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> None:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    table = await db.scalar(
        select(DiningTable).where(
            DiningTable.id == table_id,
            DiningTable.tenant_id == ctx.tenant_id,
            DiningTable.branch_id == branch_id,
        )
    )
    if table is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Table not found")
    if table.status != TableStatus.AVAILABLE or table.active_session_id is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot delete table with active session",
        )
    await db.delete(table)
    await db.commit()
    await ws_manager.broadcast(
        ctx.tenant_id, branch_id, "table.updated", {"table_id": str(table_id), "deleted": True}
    )
