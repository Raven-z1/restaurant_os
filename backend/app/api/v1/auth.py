from decimal import Decimal
import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, get_tenant_ctx, require_tenant
from app.core.security import (
    compute_offline_pin_verifier,
    create_access_token,
    verify_secret,
)
from app.db.session import get_db
from app.models import Branch, Tenant, User
from app.models.enums import SubscriptionStatus
from app.schemas.auth import (
    AuthUserOut,
    EmailLoginRequest,
    PinLoginRequest,
    PublicBranchOut,
    SwitchBranchRequest,
    TokenResponse,
)

router = APIRouter(prefix="/auth", tags=["auth"])


async def _build_token_response(
    db: AsyncSession,
    user: User,
    branch_override: uuid.UUID | None = None,
) -> TokenResponse:
    tenant: Tenant | None = None
    if user.tenant_id is not None:
        tenant = await db.scalar(select(Tenant).where(Tenant.id == user.tenant_id))
        if tenant is None or tenant.subscription_status == SubscriptionStatus.SUSPENDED:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Tenant account is suspended or missing",
            )

    effective_branch_id = branch_override if branch_override is not None else user.branch_id
    token = create_access_token(
        user_id=user.id,
        tenant_id=user.tenant_id,
        branch_id=effective_branch_id,
        role=user.role.value,
    )
    user_out = AuthUserOut.model_validate(user)
    if branch_override is not None:
        user_out.branch_id = effective_branch_id

    return TokenResponse(
        access_token=token,
        user=user_out,
        tenant_name=tenant.name if tenant else None,
        tenant_slug=tenant.slug if tenant else None,
        currency=tenant.currency if tenant else "MMK",
        tax_rate_default=tenant.tax_rate_default if tenant else Decimal("5.00"),
        service_charge_default=(
            tenant.service_charge_default if tenant else Decimal("10.00")
        ),
    )


@router.get("/branches", response_model=list[PublicBranchOut])
async def list_branches_for_pin_login(
    tenant_slug: str = Query(min_length=2, max_length=120),
    db: AsyncSession = Depends(get_db),
) -> list[PublicBranchOut]:
    """Return active branches strictly scoped to the requested tenant slug for PIN login."""
    tenant = await db.scalar(select(Tenant).where(Tenant.slug == tenant_slug))
    if tenant is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Workspace not found",
        )
    branches = (
        await db.scalars(
            select(Branch)
            .where(Branch.tenant_id == tenant.id, Branch.is_active.is_(True))
            .order_by(Branch.name.asc())
        )
    ).all()
    return [PublicBranchOut.model_validate(b) for b in branches]


@router.post("/login", response_model=TokenResponse)
async def login_with_email(
    payload: EmailLoginRequest,
    db: AsyncSession = Depends(get_db),
) -> TokenResponse:
    """Authenticate an owner, manager, or admin via email and password."""
    user = await db.scalar(select(User).where(User.email == payload.email))
    if user is None or not user.is_active or not verify_secret(payload.password, user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid email or password",
        )
    return await _build_token_response(db, user)


@router.post("/pin-login", response_model=TokenResponse)
async def login_with_pin(
    payload: PinLoginRequest,
    db: AsyncSession = Depends(get_db),
) -> TokenResponse:
    """Authenticate branch staff via 4-digit PIN scoped to a specific branch."""
    branch: Branch | None = None
    if payload.branch_id is not None:
        branch = await db.scalar(
            select(Branch).where(Branch.id == payload.branch_id, Branch.is_active.is_(True))
        )
    elif payload.tenant_slug and payload.branch_code:
        tenant = await db.scalar(select(Tenant).where(Tenant.slug == payload.tenant_slug))
        if tenant is not None:
            branch = await db.scalar(
                select(Branch).where(
                    Branch.tenant_id == tenant.id,
                    Branch.code == payload.branch_code,
                    Branch.is_active.is_(True),
                )
            )
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Provide branch_id or tenant_slug with branch_code",
        )

    if branch is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Active branch not found",
        )

    candidates = (
        await db.scalars(
            select(User).where(
                User.tenant_id == branch.tenant_id,
                User.branch_id == branch.id,
                User.is_active.is_(True),
                User.pin_hash.is_not(None),
            )
        )
    ).all()

    matched_user = next(
        (u for u in candidates if verify_secret(payload.pin, u.pin_hash)),
        None,
    )
    if matched_user is None:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid branch PIN",
        )

    if matched_user.offline_pin_verifier is None:
        matched_user.offline_pin_verifier = compute_offline_pin_verifier(
            branch.id, payload.pin
        )
        await db.commit()

    return await _build_token_response(db, matched_user)


@router.post("/switch-branch", response_model=TokenResponse)
async def switch_active_branch(
    payload: SwitchBranchRequest,
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> TokenResponse:
    """Allow tenant-wide owner/manager to mint a branch-scoped JWT within own tenant."""
    if ctx.branch_id is not None and ctx.branch_id != payload.branch_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Branch-bound staff cannot switch branches",
        )
    branch = await db.scalar(
        select(Branch).where(
            Branch.id == payload.branch_id,
            Branch.tenant_id == ctx.tenant_id,
            Branch.is_active.is_(True),
        )
    )
    if branch is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Branch not found in tenant",
        )
    user = await db.scalar(select(User).where(User.id == ctx.user_id))
    if user is None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="User not found")
    return await _build_token_response(db, user, branch_override=branch.id)


@router.get("/me", response_model=AuthUserOut)
async def get_me(
    ctx: TenantContext = Depends(get_tenant_ctx),
    db: AsyncSession = Depends(get_db),
) -> AuthUserOut:
    """Return the authenticated user's profile."""
    user = await db.scalar(select(User).where(User.id == ctx.user_id))
    if user is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found")
    user_out = AuthUserOut.model_validate(user)
    user_out.branch_id = ctx.branch_id
    return user_out
