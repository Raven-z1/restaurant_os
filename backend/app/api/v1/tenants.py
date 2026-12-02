from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, require_roles, require_tenant
from app.core.money import quantize_money
from app.db.session import get_db
from app.models import Tenant
from app.models.enums import UserRole
from app.schemas.auth import TenantCreate, TenantOut, TenantUpdate

router = APIRouter(prefix="/tenants", tags=["tenants"])


@router.get("", response_model=list[TenantOut])
async def list_tenants(
    _ctx: TenantContext = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> list[TenantOut]:
    """List all tenants (SUPER_ADMIN only)."""
    tenants = (await db.scalars(select(Tenant).order_by(Tenant.created_at.desc()))).all()
    return [TenantOut.model_validate(t) for t in tenants]


@router.post("", response_model=TenantOut, status_code=status.HTTP_201_CREATED)
async def create_tenant(
    payload: TenantCreate,
    _ctx: TenantContext = Depends(require_roles(UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> TenantOut:
    """Provision a new restaurant tenant (SUPER_ADMIN only)."""
    existing = await db.scalar(select(Tenant).where(Tenant.slug == payload.slug))
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Tenant slug already exists",
        )
    tenant = Tenant(
        name=payload.name,
        slug=payload.slug,
        subscription_status=payload.subscription_status,
        max_branches=payload.max_branches,
        tax_rate_default=quantize_money(payload.tax_rate_default),
        service_charge_default=quantize_money(payload.service_charge_default),
        currency=payload.currency.upper(),
    )
    db.add(tenant)
    await db.commit()
    await db.refresh(tenant)
    return TenantOut.model_validate(tenant)


@router.get("/current", response_model=TenantOut)
async def get_current_tenant(
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> TenantOut:
    """Return current authenticated user's tenant details."""
    tenant = await db.scalar(select(Tenant).where(Tenant.id == ctx.tenant_id))
    if tenant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tenant not found")
    return TenantOut.model_validate(tenant)


@router.patch("/current", response_model=TenantOut)
async def update_current_tenant(
    payload: TenantUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.SUPER_ADMIN)),
    db: AsyncSession = Depends(get_db),
) -> TenantOut:
    """Update tax, service charge, or display name for current tenant."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    tenant = await db.scalar(select(Tenant).where(Tenant.id == ctx.tenant_id))
    if tenant is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Tenant not found")

    if payload.name is not None:
        tenant.name = payload.name
    if payload.tax_rate_default is not None:
        tenant.tax_rate_default = quantize_money(payload.tax_rate_default)
    if payload.service_charge_default is not None:
        tenant.service_charge_default = quantize_money(payload.service_charge_default)
    if payload.currency is not None:
        tenant.currency = payload.currency.upper()

    await db.commit()
    await db.refresh(tenant)
    return TenantOut.model_validate(tenant)
