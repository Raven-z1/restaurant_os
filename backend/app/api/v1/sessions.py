from datetime import UTC, datetime
import uuid

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.ws import ws_manager
from app.core.deps import TenantContext, require_tenant, resolve_branch_id
from app.db.session import get_db
from app.models import Bill, DiningTable, Order, TableSession
from app.models.enums import SessionStatus, TableStatus
from app.schemas.pos import (
    MergeSessionRequest,
    OpenSessionRequest,
    SessionDetailOut,
    TransferSessionRequest,
)
from app.services.pos_helpers import load_session_detail

router = APIRouter(prefix="/sessions", tags=["sessions"])


@router.post("/open", response_model=SessionDetailOut, status_code=status.HTTP_201_CREATED)
async def open_table_session(
    payload: OpenSessionRequest,
    response: Response,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> SessionDetailOut:
    """Open a new dining session on an AVAILABLE table."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    if payload.client_uuid is not None:
        existing = await db.scalar(
            select(TableSession).where(
                TableSession.tenant_id == ctx.tenant_id,
                TableSession.client_uuid == payload.client_uuid,
            )
        )
        if existing is not None:
            response.status_code = status.HTTP_200_OK
            return await load_session_detail(db, ctx.tenant_id, existing.branch_id, existing.id)

    table = await db.scalar(
        select(DiningTable)
        .where(
            DiningTable.id == payload.table_id,
            DiningTable.tenant_id == ctx.tenant_id,
            DiningTable.branch_id == branch_id,
        )
        .with_for_update()
    )
    if table is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Table not found")
    if table.active_session_id is not None or table.status != TableStatus.AVAILABLE:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Table already has an active session",
        )

    session_obj = TableSession(
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        client_uuid=payload.client_uuid,
        status=SessionStatus.OPEN,
        guest_count=payload.guest_count,
        opened_by=ctx.user_id,
    )
    db.add(session_obj)
    await db.flush()

    table.active_session_id = session_obj.id
    table.status = TableStatus.OCCUPIED
    table.updated_at = datetime.now(UTC)
    table.version += 1
    await db.commit()

    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "table.updated",
        {
            "table_id": str(table.id),
            "status": table.status.value,
            "active_session_id": str(session_obj.id),
        },
    )
    return await load_session_detail(db, ctx.tenant_id, branch_id, session_obj.id)


@router.get("/{session_id}", response_model=SessionDetailOut)
async def get_session_detail(
    session_id: uuid.UUID,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> SessionDetailOut:
    """Fetch complete session details scoped to tenant and branch."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    return await load_session_detail(db, ctx.tenant_id, branch_id, session_id)


@router.post("/transfer", response_model=SessionDetailOut)
async def transfer_table_session(
    payload: TransferSessionRequest,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> SessionDetailOut:
    """Move an active session from one table to an AVAILABLE destination table."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    if payload.from_table_id == payload.to_table_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Source and destination tables must be different",
        )

    tables = (
        await db.scalars(
            select(DiningTable)
            .where(
                DiningTable.tenant_id == ctx.tenant_id,
                DiningTable.branch_id == branch_id,
                DiningTable.id.in_([payload.from_table_id, payload.to_table_id]),
            )
            .with_for_update()
        )
    ).all()
    by_id = {t.id: t for t in tables}
    from_table = by_id.get(payload.from_table_id)
    to_table = by_id.get(payload.to_table_id)
    if from_table is None or to_table is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Table not found in branch"
        )
    if from_table.active_session_id is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Source table has no active session",
        )
    if to_table.active_session_id is not None or to_table.status != TableStatus.AVAILABLE:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Destination table is not available",
        )

    session_id = from_table.active_session_id
    to_table.active_session_id = session_id
    to_table.status = from_table.status
    from_table.active_session_id = None
    from_table.status = TableStatus.AVAILABLE
    await db.commit()

    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "table.updated",
        {
            "from_table_id": str(from_table.id),
            "to_table_id": str(to_table.id),
            "session_id": str(session_id),
        },
    )
    return await load_session_detail(db, ctx.tenant_id, branch_id, session_id)


@router.post("/merge", response_model=SessionDetailOut)
async def merge_table_sessions(
    payload: MergeSessionRequest,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> SessionDetailOut:
    """Merge source table (B) into target table (A), moving orders and marking B's session MERGED."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    if payload.target_table_id == payload.source_table_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Target and source tables must be different",
        )

    tables = (
        await db.scalars(
            select(DiningTable)
            .where(
                DiningTable.tenant_id == ctx.tenant_id,
                DiningTable.branch_id == branch_id,
                DiningTable.id.in_([payload.target_table_id, payload.source_table_id]),
            )
            .with_for_update()
        )
    ).all()
    by_id = {t.id: t for t in tables}
    target_table = by_id.get(payload.target_table_id)
    source_table = by_id.get(payload.source_table_id)
    if target_table is None or source_table is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Table not found in branch"
        )
    if target_table.active_session_id is None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Target table must have an active session",
        )
    if source_table.active_session_id == target_table.active_session_id:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Tables are already merged in the same session",
        )

    target_session = await db.scalar(
        select(TableSession)
        .where(
            TableSession.id == target_table.active_session_id,
            TableSession.tenant_id == ctx.tenant_id,
            TableSession.branch_id == branch_id,
        )
        .with_for_update()
    )
    if target_session is None or target_session.status != SessionStatus.OPEN:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Target session is not open",
        )

    source_session_id = source_table.active_session_id
    if source_session_id is not None:
        source_session = await db.scalar(
            select(TableSession)
            .where(
                TableSession.id == source_session_id,
                TableSession.tenant_id == ctx.tenant_id,
                TableSession.branch_id == branch_id,
            )
            .with_for_update()
        )
        if source_session is not None and source_session.status == SessionStatus.OPEN:
            await db.execute(
                update(Order)
                .where(
                    Order.tenant_id == ctx.tenant_id,
                    Order.branch_id == branch_id,
                    Order.session_id == source_session.id,
                )
                .values(session_id=target_session.id)
            )
            await db.execute(
                update(Bill)
                .where(
                    Bill.tenant_id == ctx.tenant_id,
                    Bill.branch_id == branch_id,
                    Bill.session_id == source_session.id,
                )
                .values(session_id=target_session.id)
            )
            # Reassign any additional tables that were linked to source_session
            await db.execute(
                update(DiningTable)
                .where(
                    DiningTable.tenant_id == ctx.tenant_id,
                    DiningTable.branch_id == branch_id,
                    DiningTable.active_session_id == source_session.id,
                )
                .values(
                    active_session_id=target_session.id,
                    status=target_table.status,
                    updated_at=datetime.now(UTC),
                    version=DiningTable.version + 1,
                )
            )
            target_session.guest_count += source_session.guest_count
            source_session.status = SessionStatus.MERGED
            source_session.closed_at = datetime.now(UTC)

    source_table.active_session_id = target_session.id
    source_table.status = target_table.status
    await db.commit()

    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "table.updated",
        {
            "target_table_id": str(target_table.id),
            "source_table_id": str(source_table.id),
            "session_id": str(target_session.id),
            "merged": True,
        },
    )
    return await load_session_detail(db, ctx.tenant_id, branch_id, target_session.id)


@router.post("/{session_id}/request-bill", response_model=SessionDetailOut)
async def request_bill_for_session(
    session_id: uuid.UUID,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> SessionDetailOut:
    """Mark all tables in an active session as BILL_REQUESTED."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    session_obj = await db.scalar(
        select(TableSession).where(
            TableSession.id == session_id,
            TableSession.tenant_id == ctx.tenant_id,
            TableSession.branch_id == branch_id,
            TableSession.status == SessionStatus.OPEN,
        )
    )
    if session_obj is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND, detail="Open table session not found"
        )

    await db.execute(
        update(DiningTable)
        .where(
            DiningTable.tenant_id == ctx.tenant_id,
            DiningTable.branch_id == branch_id,
            DiningTable.active_session_id == session_id,
        )
        .values(
            status=TableStatus.BILL_REQUESTED,
            updated_at=datetime.now(UTC),
            version=DiningTable.version + 1,
        )
    )
    await db.commit()

    await ws_manager.broadcast(
        ctx.tenant_id,
        branch_id,
        "table.updated",
        {"session_id": str(session_id), "status": TableStatus.BILL_REQUESTED.value},
    )
    return await load_session_detail(db, ctx.tenant_id, branch_id, session_id)
