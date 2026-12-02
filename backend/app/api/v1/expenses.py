from datetime import date
import uuid

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Response, status
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.deps import TenantContext, require_roles, require_tenant, resolve_branch_id
from app.core.money import quantize_money
from app.db.session import get_db
from app.models import Branch, ExpenseCategory, OperatingExpense
from app.models.enums import UserRole
from app.schemas.inventory_finance import (
    ExpenseCategoryCreate,
    ExpenseCategoryOut,
    OperatingExpenseCreate,
    OperatingExpenseOut,
)

router = APIRouter(tags=["expenses"])


def _to_expense_out(expense: OperatingExpense, category_name: str) -> OperatingExpenseOut:
    return OperatingExpenseOut(
        id=expense.id,
        tenant_id=expense.tenant_id,
        branch_id=expense.branch_id,
        category_id=expense.category_id,
        category_name=category_name,
        amount=expense.amount,
        expense_date=expense.expense_date,
        payment_method=expense.payment_method,
        description=expense.description,
        reference_no=expense.reference_no,
        created_by=expense.created_by,
        created_at=expense.created_at,
    )


@router.get("/expense-categories", response_model=list[ExpenseCategoryOut])
async def list_expense_categories(
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> list[ExpenseCategoryOut]:
    """List operating expense categories scoped to the authenticated tenant."""
    rows = (
        await db.scalars(
            select(ExpenseCategory)
            .where(ExpenseCategory.tenant_id == ctx.tenant_id)
            .order_by(ExpenseCategory.name.asc())
        )
    ).all()
    return [ExpenseCategoryOut.model_validate(r) for r in rows]


@router.post(
    "/expense-categories",
    response_model=ExpenseCategoryOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_expense_category(
    payload: ExpenseCategoryCreate,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> ExpenseCategoryOut:
    """Create a custom operating expense category for the authenticated tenant."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    name = payload.name.strip()
    if not name:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Category name cannot be blank",
        )

    existing = await db.scalar(
        select(ExpenseCategory).where(
            ExpenseCategory.tenant_id == ctx.tenant_id,
            func.lower(ExpenseCategory.name) == name.lower(),
        )
    )
    if existing is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Expense category already exists",
        )

    category = ExpenseCategory(tenant_id=ctx.tenant_id, name=name)
    db.add(category)
    await db.commit()
    await db.refresh(category)
    return ExpenseCategoryOut.model_validate(category)


@router.get("/expenses", response_model=list[OperatingExpenseOut])
async def list_operating_expenses(
    branch_id: uuid.UUID | None = Query(default=None),
    start_date: date | None = Query(default=None),
    end_date: date | None = Query(default=None),
    x_branch_id: uuid.UUID | None = Header(default=None, alias="X-Branch-Id"),
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
) -> list[OperatingExpenseOut]:
    """List operating expenses for one branch or all tenant branches."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    if ctx.branch_id is not None:
        if (branch_id is not None and branch_id != ctx.branch_id) or (
            x_branch_id is not None and x_branch_id != ctx.branch_id
        ):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Branch-scoped user cannot access another branch",
            )
        target_branch_id: uuid.UUID | None = ctx.branch_id
    else:
        target_branch_id = branch_id if branch_id is not None else x_branch_id
        if target_branch_id is not None:
            branch = await db.scalar(
                select(Branch).where(
                    Branch.id == target_branch_id,
                    Branch.tenant_id == ctx.tenant_id,
                    Branch.is_active.is_(True),
                )
            )
            if branch is None:
                raise HTTPException(
                    status_code=status.HTTP_404_NOT_FOUND,
                    detail="Branch not found in tenant",
                )

    stmt = (
        select(OperatingExpense, ExpenseCategory.name)
        .join(
            ExpenseCategory,
            (OperatingExpense.category_id == ExpenseCategory.id)
            & (ExpenseCategory.tenant_id == ctx.tenant_id),
        )
        .where(OperatingExpense.tenant_id == ctx.tenant_id)
    )
    if target_branch_id is not None:
        stmt = stmt.where(OperatingExpense.branch_id == target_branch_id)
    if start_date is not None:
        stmt = stmt.where(OperatingExpense.expense_date >= start_date)
    if end_date is not None:
        stmt = stmt.where(OperatingExpense.expense_date <= end_date)

    rows = (
        await db.execute(
            stmt.order_by(
                OperatingExpense.expense_date.desc(),
                OperatingExpense.created_at.desc(),
            )
        )
    ).all()
    return [_to_expense_out(expense, cat_name) for expense, cat_name in rows]


@router.post(
    "/expenses",
    response_model=OperatingExpenseOut,
    status_code=status.HTTP_201_CREATED,
)
async def create_operating_expense(
    payload: OperatingExpenseCreate,
    ctx: TenantContext = Depends(
        require_roles(UserRole.OWNER, UserRole.MANAGER, UserRole.CASHIER)
    ),
    branch_id: uuid.UUID = Depends(resolve_branch_id),
    db: AsyncSession = Depends(get_db),
) -> OperatingExpenseOut:
    """Record a branch-scoped operating expense entry."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    category = await db.scalar(
        select(ExpenseCategory).where(
            ExpenseCategory.id == payload.category_id,
            ExpenseCategory.tenant_id == ctx.tenant_id,
        )
    )
    if category is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Expense category not found",
        )

    description = payload.description.strip()
    if not description:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Expense description cannot be blank",
        )

    expense = OperatingExpense(
        tenant_id=ctx.tenant_id,
        branch_id=branch_id,
        category_id=category.id,
        amount=quantize_money(payload.amount),
        expense_date=payload.expense_date,
        payment_method=payload.payment_method,
        description=description,
        reference_no=payload.reference_no.strip() if payload.reference_no else None,
        created_by=ctx.user_id,
    )
    db.add(expense)
    await db.commit()
    await db.refresh(expense)
    return _to_expense_out(expense, category.name)


@router.delete("/expenses/{expense_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_operating_expense(
    expense_id: uuid.UUID,
    ctx: TenantContext = Depends(require_roles(UserRole.OWNER, UserRole.MANAGER)),
    db: AsyncSession = Depends(get_db),
) -> Response:
    """Delete an operating expense owned by the authenticated tenant."""
    if ctx.tenant_id is None:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tenant required")

    expense = await db.scalar(
        select(OperatingExpense).where(
            OperatingExpense.id == expense_id,
            OperatingExpense.tenant_id == ctx.tenant_id,
        )
    )
    if expense is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Operating expense not found",
        )
    if ctx.branch_id is not None and expense.branch_id != ctx.branch_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Branch-scoped user cannot delete another branch's expense",
        )

    await db.delete(expense)
    await db.commit()
    return Response(status_code=status.HTTP_204_NO_CONTENT)
