import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, require_roles
from app.core.security import compute_offline_pin_verifier, hash_secret, verify_secret
from app.db.session import get_db
from app.models import Branch, User
from app.models.enums import UserRole
from app.schemas.auth import AuthUserOut, StaffCreate, StaffUpdate

router = APIRouter(prefix="/staff", tags=["staff"])


async def _ensure_branch_in_tenant(
    db: AsyncSession, tenant_id: uuid.UUID, branch_id: uuid.UUID | None
) -> None:
    if branch_id is None:
        return
    branch = await db.scalar(
        select(Branch).where(Branch.id == branch_id, Branch.tenant_id == tenant_id)
    )
    if branch is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Target branch not found in tenant",
        )


async def _ensure_unique_pin_in_branch(
    db: AsyncSession,
    tenant_id: uuid.UUID,
    branch_id: uuid.UUID | None,
    pin: str,
    exclude_user_id: uuid.UUID | None = None,
) -> None:
    if branch_id is None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="branch_id is required when setting a staff PIN",
        )
    stmt = select(User).where(
        User.tenant_id == tenant_id,
        User.branch_id == branch_id,
        User.pin_hash.is_not(None),
    )
    if exclude_user_id is not None:
        stmt = stmt.where(User.id != exclude_user_id)
    peers = (await db.scalars(stmt)).all()
    if any(verify_secret(pin, peer.pin_hash) for peer in peers):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="PIN already assigned to another staff member in this branch",
        )


@router.get("", response_model=list[AuthUserOut])
async def list_staff(
    branch_id: uuid.UUID | None = Query(default=None),
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> list[AuthUserOut]:
    """List staff within ctx.tenant_id."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    stmt = select(User).where(User.tenant_id == ctx.tenant_id)
    if ctx.branch_id is not None:
        stmt = stmt.where(User.branch_id == ctx.branch_id)
    elif branch_id is not None:
        stmt = stmt.where(User.branch_id == branch_id)
    users = (await db.scalars(stmt.order_by(User.created_at.asc()))).all()
    return [AuthUserOut.model_validate(u) for u in users]


@router.post("", response_model=AuthUserOut, status_code=status.HTTP_201_CREATED)
async def create_staff(
    payload: StaffCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> AuthUserOut:
    """Create a staff member strictly under ctx.tenant_id."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    if payload.role == UserRole.SUPER_ADMIN:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Cannot create SUPER_ADMIN from tenant endpoint",
        )
    if payload.role == UserRole.OWNER and ctx.role != UserRole.OWNER:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only OWNER can create another OWNER",
        )

    effective_branch_id = ctx.branch_id if ctx.branch_id is not None else payload.branch_id
    if ctx.branch_id is not None and payload.branch_id is not None and payload.branch_id != ctx.branch_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Branch manager cannot assign staff to another branch",
        )

    await _ensure_branch_in_tenant(db, ctx.tenant_id, effective_branch_id)

    if payload.email is not None:
        dup_email = await db.scalar(select(User).where(User.email == payload.email))
        if dup_email is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Email already registered",
            )

    if payload.pin is not None:
        await _ensure_unique_pin_in_branch(db, ctx.tenant_id, effective_branch_id, payload.pin)

    user = User(
        tenant_id=ctx.tenant_id,
        branch_id=effective_branch_id,
        full_name=payload.full_name,
        email=payload.email,
        password_hash=hash_secret(payload.password) if payload.password else None,
        pin_hash=hash_secret(payload.pin) if payload.pin else None,
        offline_pin_verifier=(
            compute_offline_pin_verifier(effective_branch_id, payload.pin)
            if payload.pin and effective_branch_id
            else None
        ),
        role=payload.role,
        is_active=payload.is_active,
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)
    return AuthUserOut.model_validate(user)


@router.get("/{user_id}", response_model=AuthUserOut)
async def get_staff_member(
    user_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> AuthUserOut:
    """Get a single staff member scoped strictly to ctx.tenant_id."""
    user = await db.scalar(
        select(User).where(User.id == user_id, User.tenant_id == ctx.tenant_id)
    )
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Staff not found")
    return AuthUserOut.model_validate(user)


@router.patch("/{user_id}", response_model=AuthUserOut)
async def update_staff_member(
    user_id: uuid.UUID,
    payload: StaffUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> AuthUserOut:
    """Update a staff member strictly within ctx.tenant_id."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    user = await db.scalar(
        select(User).where(User.id == user_id, User.tenant_id == ctx.tenant_id)
    )
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Staff not found")

    if payload.role is not None:
        if payload.role == UserRole.SUPER_ADMIN:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Invalid role")
        if payload.role == UserRole.OWNER and ctx.role != UserRole.OWNER:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only OWNER can assign OWNER role",
            )
        user.role = payload.role

    if "branch_id" in payload.model_fields_set:
        if ctx.branch_id is not None and payload.branch_id != ctx.branch_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Cannot reassign staff outside your branch",
            )
        await _ensure_branch_in_tenant(db, ctx.tenant_id, payload.branch_id)
        user.branch_id = payload.branch_id

    if payload.email is not None and payload.email != user.email:
        dup_email = await db.scalar(select(User).where(User.email == payload.email))
        if dup_email is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Email already registered",
            )
        user.email = payload.email

    if payload.full_name is not None:
        user.full_name = payload.full_name
    if payload.password is not None:
        user.password_hash = hash_secret(payload.password)
    if payload.pin is not None:
        await _ensure_unique_pin_in_branch(
            db, ctx.tenant_id, user.branch_id, payload.pin, exclude_user_id=user.id
        )
        user.pin_hash = hash_secret(payload.pin)
        if user.branch_id is not None:
            user.offline_pin_verifier = compute_offline_pin_verifier(
                user.branch_id, payload.pin
            )
    if payload.is_active is not None:
        user.is_active = payload.is_active

    await db.commit()
    await db.refresh(user)
    return AuthUserOut.model_validate(user)
