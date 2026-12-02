import secrets
import uuid

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, require_roles, resolve_branch_id
from app.core.security import hash_hub_token
from app.db.session import get_db
from app.models import BranchHub
from app.models.enums import UserRole
from app.schemas.sync import (
    BranchHubOut,
    BranchHubRegisterRequest,
    BranchHubRegisterResponse,
)

router = APIRouter(prefix="/hubs", tags=["hubs"])


@router.get("", response_model=list[BranchHubOut])
async def list_branch_hubs(
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[BranchHubOut]:
    """List registered Local LAN Sync Hubs for the active branch."""
    rows = (
        await db.scalars(
            select(BranchHub)
            .where(
                BranchHub.tenant_id == ctx.tenant_id,
                BranchHub.branch_id == branch_id,
            )
            .order_by(BranchHub.created_at.desc())
        )
    ).all()
    return [BranchHubOut.model_validate(h) for h in rows]


@router.post(
    "/register",
    response_model=BranchHubRegisterResponse,
    status_code=status.HTTP_201_CREATED,
)
async def register_branch_hub(
    payload: BranchHubRegisterRequest,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> BranchHubRegisterResponse:
    """Register a Local LAN Sync Hub for the active branch and issue its secret token once."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    raw_token = f"glhub_{secrets.token_urlsafe(32)}"
    hub = BranchHub(
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        hub_name=payload.hub_name.strip(),
        hub_token_hash=hash_hub_token(raw_token),
        is_active=True,
    )
    db.add(hub)
    await db.commit()
    await db.refresh(hub)
    return BranchHubRegisterResponse(
        hub=BranchHubOut.model_validate(hub),
        hub_token=raw_token,
    )


@router.delete("/{hub_id}", status_code=status.HTTP_204_NO_CONTENT)
async def deactivate_branch_hub(
    hub_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Deactivate/revoke a Local LAN Sync Hub token within ctx.tenant_id."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    hub = await db.scalar(
        select(BranchHub).where(
            BranchHub.id == hub_id,
            BranchHub.tenant_id == ctx.tenant_id,
        )
    )
    if hub is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Hub not found")
    if ctx.branch_id is not None and hub.branch_id != ctx.branch_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Cannot revoke hub from another branch",
        )
    hub.is_active = False
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
