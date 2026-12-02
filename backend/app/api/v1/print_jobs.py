import uuid

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, require_tenant, resolve_branch_id
from app.db.session import get_db
from app.models import PrintJob, Printer
from app.models.enums import PrintJobStatus, PrintJobType
from app.schemas.printing_kds import PrintJobCreate, PrintJobOut, PrintJobUpdate

router = APIRouter(prefix="/print-jobs", tags=["print-jobs"])


@router.get("", response_model=list[PrintJobOut])
async def list_print_jobs(
    job_status: PrintJobStatus | None = Query(default=None, alias="status"),
    job_type: PrintJobType | None = Query(default=None),
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> list[PrintJobOut]:
    """List recent print jobs for the branch."""
    stmt = select(PrintJob).where(
        PrintJob.tenant_id == ctx.tenant_id,
        PrintJob.branch_id == branch_id,
    )
    if job_status is not None:
        stmt = stmt.where(PrintJob.status == job_status)
    if job_type is not None:
        stmt = stmt.where(PrintJob.job_type == job_type)
    rows = (await db.scalars(stmt.order_by(PrintJob.created_at.desc()).limit(100))).all()
    return [PrintJobOut.model_validate(j) for j in rows]


@router.post("", response_model=PrintJobOut, status_code=status.HTTP_201_CREATED)
async def create_print_job(
    payload: PrintJobCreate,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> PrintJobOut:
    """Log a KOT, Void KOT, Receipt, or Z-Report print job attempt."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    if payload.printer_id is not None:
        printer = await db.scalar(
            select(Printer).where(
                Printer.id == payload.printer_id,
                Printer.tenant_id == ctx.tenant_id,
                Printer.branch_id == branch_id,
            )
        )
        if printer is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND, detail="Printer not found in branch"
            )

    job = PrintJob(
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        printer_id=payload.printer_id,
        job_type=payload.job_type,
        reference_id=payload.reference_id,
        status=payload.status,
        error_message=payload.error_message,
        attempts=payload.attempts,
        created_by=ctx.user_id,
    )
    db.add(job)
    await db.commit()
    await db.refresh(job)
    return PrintJobOut.model_validate(job)


@router.patch("/{job_id}", response_model=PrintJobOut)
async def update_print_job(
    job_id: uuid.UUID,
    payload: PrintJobUpdate,
    ctx: TenantContext = Depends(require_tenant),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> PrintJobOut:
    """Update status/retry metadata for an existing print job."""
    job = await db.scalar(
        select(PrintJob).where(
            PrintJob.id == job_id,
            PrintJob.tenant_id == ctx.tenant_id,
            PrintJob.branch_id == branch_id,
        )
    )
    if job is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Print job not found")

    job.status = payload.status
    job.error_message = payload.error_message
    job.attempts = payload.attempts if payload.attempts is not None else job.attempts + 1
    await db.commit()
    await db.refresh(job)
    return PrintJobOut.model_validate(job)
