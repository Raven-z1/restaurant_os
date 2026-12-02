import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, require_roles, require_tenant
from app.db.session import get_db
from app.models import Branch, Tenant
from app.models.enums import UserRole
from app.schemas.auth import BranchCreate, BranchOut, BranchUpdate

router = APIRouter(prefix="/branches", tags=["branches"])


@router.get("", response_model=list[BranchOut])
async def list_branches(
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> list[BranchOut]:
    """List branches belonging strictly to ctx.tenant_id."""
    stmt = select(Branch).where(Branch.tenant_id == ctx.tenant_id)
    if ctx.branch_id is not None:
        stmt = stmt.where(Branch.id == ctx.branch_id)
    branches = (await db.scalars(stmt.order_by(Branch.created_at.asc()))).all()
    return [BranchOut.model_validate(b) for b in branches]


@router.post("", response_model=BranchOut, status_code=status.HTTP_201_CREATED)
async def create_branch(
    payload: BranchCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> BranchOut:
    """Create a branch under ctx.tenant_id within max_branches quota."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    tenant = await db.scalar(select(Tenant).where(Tenant.id == ctx.tenant_id))
    if tenant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tenant not found")

    branch_count = await db.scalar(
        select(func.count(Branch.id)).where(Branch.tenant_id == ctx.tenant_id)
    )
    if (branch_count or 0) >= tenant.max_branches:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tenant branch limit reached",
        )

    dup = await db.scalar(
        select(Branch).where(
            Branch.tenant_id == ctx.tenant_id, Branch.code == payload.code
        )
    )
    if dup is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Branch code already exists in tenant",
        )

    branch = Branch(
        tenant_id=ctx.tenant_id,
        name=payload.name,
        code=payload.code,
        address=payload.address,
        phone=payload.phone,
        is_active=payload.is_active,
    )
    db.add(branch)
    await db.commit()
    await db.refresh(branch)
    return BranchOut.model_validate(branch)


@router.get("/{branch_id}", response_model=BranchOut)
async def get_branch(
    branch_id: uuid.UUID,
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> BranchOut:
    """Fetch a single branch scoped to ctx.tenant_id."""
    branch = await db.scalar(
        select(Branch).where(Branch.id == branch_id, Branch.tenant_id == ctx.tenant_id)
    )
    if branch is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Branch not found")
    return BranchOut.model_validate(branch)


@router.patch("/{branch_id}", response_model=BranchOut)
async def update_branch(
    branch_id: uuid.UUID,
    payload: BranchUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> BranchOut:
    """Update a branch scoped strictly to ctx.tenant_id."""
    branch = await db.scalar(
        select(Branch).where(Branch.id == branch_id, Branch.tenant_id == ctx.tenant_id)
    )
    if branch is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Branch not found")

    if payload.code is not None and payload.code != branch.code:
        dup = await db.scalar(
            select(Branch).where(
                Branch.tenant_id == ctx.tenant_id, Branch.code == payload.code
            )
        )
        if dup is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Branch code already exists in tenant",
            )
        branch.code = payload.code
    if payload.name is not None:
        branch.name = payload.name
    if payload.address is not None:
        branch.address = payload.address
    if payload.phone is not None:
        branch.phone = payload.phone
    if payload.is_active is not None:
        branch.is_active = payload.is_active

    await db.commit()
    await db.refresh(branch)
    return BranchOut.model_validate(branch)
