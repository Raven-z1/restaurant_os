from datetime import datetime
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.ws import ws_manager
from app.core.deps import (
    SyncContext,
    TenantContext,
    get_sync_ctx,
    require_roles,
    resolve_branch_id,
)
from app.db.session import get_db
from app.models import SyncConflict, SyncMutationsLog
from app.models.enums import SyncConflictStatus, UserRole
from app.schemas.sync import (
    SyncConflictOut,
    SyncConflictResolveRequest,
    SyncMutationLogOut,
    SyncPullResponse,
    SyncPushRequest,
    SyncPushResponse,
)
from app.services.sync_service import SyncService

router = APIRouter(prefix="/sync", tags=["sync"])


@router.get("/pull", response_model=SyncPullResponse)
async def pull_sync_delta(
    since: datetime | None = Query(default=None),
    sync_ctx: SyncContext = Depends(get_sync_ctx),
    db: AsyncSession = Depends(get_db),
) -> SyncPullResponse:
    """Pull full snapshot or delta updates since timestamp via JWT or X-Hub-Token."""
    return await SyncService.pull_delta(
        db,
        tenant_id=sync_ctx.tenant_id,
        branch_id=sync_ctx.branch_id,
        since=since,
        hub_id=sync_ctx.hub_id,
    )


@router.post("/push", response_model=SyncPushResponse)
async def push_sync_batch(
    payload: SyncPushRequest,
    sync_ctx: SyncContext = Depends(get_sync_ctx),
    db: AsyncSession = Depends(get_db),
) -> SyncPushResponse:
    """Apply an ordered batch of offline mutations with per-mutation SAVEPOINT isolation."""
    response_out, ws_events = await SyncService.push_batch(
        db,
        tenant_id=sync_ctx.tenant_id,
        branch_id=sync_ctx.branch_id,
        fallback_actor_id=sync_ctx.actor_user_id,
        device_id=payload.device_id.strip(),
        mutations=payload.mutations,
    )
    for event_name, event_data in ws_events:
        await ws_manager.broadcast(
            sync_ctx.tenant_id,
            sync_ctx.branch_id,
            event_name,
            event_data,
        )
    return response_out


@router.get("/conflicts", response_model=list[SyncConflictOut])
async def list_sync_conflicts(
    status_filter: SyncConflictStatus | None = Query(default=None, alias="status"),
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[SyncConflictOut]:
    """List sync conflicts scoped to tenant and active branch."""
    stmt = select(SyncConflict).where(
        SyncConflict.tenant_id == ctx.tenant_id,
        SyncConflict.branch_id == branch_id,
    )
    if status_filter is not None:
        stmt = stmt.where(SyncConflict.status == status_filter)
    rows = (
        await db.scalars(stmt.order_by(SyncConflict.created_at.desc()).limit(200))
    ).all()
    return [SyncConflictOut.model_validate(r) for r in rows]


@router.post("/conflicts/{conflict_id}/resolve", response_model=SyncConflictOut)
async def resolve_sync_conflict(
    conflict_id: uuid.UUID,
    payload: SyncConflictResolveRequest,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> SyncConflictOut:
    """Resolve or dismiss an open sync conflict."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    conflict = await SyncService.resolve_conflict(
        db,
        tenant_id=ctx.tenant_id,
        conflict_id=conflict_id,
        resolver_id=ctx.user_id,
        resolution=payload.resolution,
        notes=payload.notes,
    )
    if ctx.branch_id is not None and conflict.branch_id != ctx.branch_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Cannot resolve conflict from another branch",
        )
    return SyncConflictOut.model_validate(conflict)


@router.get("/mutations", response_model=list[SyncMutationLogOut])
async def list_sync_mutations(
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[SyncMutationLogOut]:
    """List recent processed sync mutation log entries for diagnostics."""
    rows = (
        await db.scalars(
            select(SyncMutationsLog)
            .where(
                SyncMutationsLog.tenant_id == ctx.tenant_id,
                SyncMutationsLog.branch_id == branch_id,
            )
            .order_by(SyncMutationsLog.processed_at.desc())
            .limit(100)
        )
    ).all()
    return [SyncMutationLogOut.model_validate(r) for r in rows]
