import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, require_roles, require_tenant
from app.db.session import get_db
from app.models import Supplier
from app.models.enums import UserRole
from app.schemas.inventory_finance import SupplierCreate, SupplierOut, SupplierUpdate

router = APIRouter(prefix="/suppliers", tags=["suppliers"])


@router.get("", response_model=list[SupplierOut])
async def list_suppliers(
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> list[SupplierOut]:
    rows = (
        await db.scalars(
            select(Supplier)
            .where(Supplier.tenant_id == ctx.tenant_id)
            .order_by(Supplier.name.asc())
        )
    ).all()
    return [SupplierOut.model_validate(s) for s in rows]


@router.post("", response_model=SupplierOut, status_code=status.HTTP_201_CREATED)
async def create_supplier(
    payload: SupplierCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> SupplierOut:
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    supplier = Supplier(
        tenant_id=ctx.tenant_id,
        name=payload.name.strip(),
        phone=payload.phone.strip() if payload.phone else None,
        address=payload.address,
        notes=payload.notes,
        is_active=payload.is_active,
    )
    db.add(supplier)
    await db.commit()
    await db.refresh(supplier)
    return SupplierOut.model_validate(supplier)


@router.patch("/{supplier_id}", response_model=SupplierOut)
async def update_supplier(
    supplier_id: uuid.UUID,
    payload: SupplierUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> SupplierOut:
    supplier = await db.scalar(
        select(Supplier).where(
            Supplier.id == supplier_id, Supplier.tenant_id == ctx.tenant_id
        )
    )
    if supplier is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Supplier not found")
    for field in ("name", "phone", "address", "notes", "is_active"):
        val = getattr(payload, field)
        if val is not None:
            setattr(supplier, field, val.strip() if isinstance(val, str) else val)
    await db.commit()
    await db.refresh(supplier)
    return SupplierOut.model_validate(supplier)
