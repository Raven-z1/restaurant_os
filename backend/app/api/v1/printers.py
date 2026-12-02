import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, require_roles, require_tenant, resolve_branch_id
from app.db.session import get_db
from app.models import Printer
from app.models.enums import PrinterConnectionType, PrinterRole, UserRole
from app.schemas.printing_kds import PrinterCreate, PrinterOut, PrinterUpdate

router = APIRouter(prefix="/printers", tags=["printers"])


@router.get("", response_model=list[PrinterOut])
async def list_printers(
    role: PrinterRole | None = Query(default=None),
    active_only: bool = Query(default=False),
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[PrinterOut]:
    """List thermal printers configured for the branch."""
    stmt = select(Printer).where(
        Printer.tenant_id == ctx.tenant_id,
        Printer.branch_id == branch_id,
    )
    if role is not None:
        stmt = stmt.where(Printer.role == role)
    if active_only:
        stmt = stmt.where(Printer.is_active.is_(True))
    rows = (await db.scalars(stmt.order_by(Printer.created_at.asc()))).all()
    return [PrinterOut.model_validate(p) for p in rows]


@router.post("", response_model=PrinterOut, status_code=status.HTTP_201_CREATED)
async def create_printer(
    payload: PrinterCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> PrinterOut:
    """Register a LAN TCP or Bluetooth SPP printer for the branch."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")
    printer = Printer(
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        name=payload.name.strip(),
        connection_type=payload.connection_type,
        ip_address=payload.ip_address.strip() if payload.ip_address else None,
        tcp_port=payload.tcp_port,
        bt_mac_address=payload.bt_mac_address.strip() if payload.bt_mac_address else None,
        bt_device_name=payload.bt_device_name.strip() if payload.bt_device_name else None,
        paper_width_mm=payload.paper_width_mm,
        role=payload.role,
        auto_cut=payload.auto_cut,
        open_cash_drawer=payload.open_cash_drawer,
        is_active=payload.is_active,
    )
    db.add(printer)
    await db.commit()
    await db.refresh(printer)
    return PrinterOut.model_validate(printer)


@router.patch("/{printer_id}", response_model=PrinterOut)
async def update_printer(
    printer_id: uuid.UUID,
    payload: PrinterUpdate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> PrinterOut:
    """Update a branch printer configuration."""
    printer = await db.scalar(
        select(Printer).where(
            Printer.id == printer_id,
            Printer.tenant_id == ctx.tenant_id,
            Printer.branch_id == branch_id,
        )
    )
    if printer is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Printer not found")

    for field in (
        "name",
        "connection_type",
        "ip_address",
        "tcp_port",
        "bt_mac_address",
        "bt_device_name",
        "paper_width_mm",
        "role",
        "auto_cut",
        "open_cash_drawer",
        "is_active",
    ):
        val = getattr(payload, field)
        if val is not None:
            setattr(printer, field, val.strip() if isinstance(val, str) else val)

    if (
        printer.connection_type == PrinterConnectionType.LAN_TCP
        and not printer.ip_address
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="ip_address is required for LAN_TCP printers",
        )
    if (
        printer.connection_type == PrinterConnectionType.BLUETOOTH_SPP
        and not printer.bt_mac_address
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="bt_mac_address is required for BLUETOOTH_SPP printers",
        )

    await db.commit()
    await db.refresh(printer)
    return PrinterOut.model_validate(printer)


@router.delete("/{printer_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_printer(
    printer_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Delete a branch printer configuration."""
    printer = await db.scalar(
        select(Printer).where(
            Printer.id == printer_id,
            Printer.tenant_id == ctx.tenant_id,
            Printer.branch_id == branch_id,
        )
    )
    if printer is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Printer not found")
    await db.delete(printer)
    await db.commit()
