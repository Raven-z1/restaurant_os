from dataclasses import dataclass
from datetime import UTC, datetime
import uuid

from fastapi import Depends, Header, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
import jwt
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import decode_access_token, hash_hub_token
from app.db.session import get_db
from app.models import Branch, BranchHub, User
from app.models.enums import UserRole

bearer_scheme = HTTPBearer(auto_error=False)


@dataclass(frozen=True)
class TenantContext:
    """Verified multi-tenant request context extracted from JWT."""

    user_id: uuid.UUID
    tenant_id: uuid.UUID | None
    branch_id: uuid.UUID | None
    role: UserRole


async def get_tenant_ctx(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    db: AsyncSession = Depends(get_db),
) -> TenantContext:
    """Extract and validate tenant_id, branch_id, and role strictly from verified JWT."""
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or invalid authentication credentials",
        )
    try:
        payload = decode_access_token(credentials.credentials)
        user_id = uuid.UUID(payload["sub"])
        raw_tenant = payload.get("tenant_id")
        raw_branch = payload.get("branch_id")
        tenant_id = uuid.UUID(raw_tenant) if raw_tenant else None
        branch_id = uuid.UUID(raw_branch) if raw_branch else None
        role = UserRole(payload["role"])
    except (jwt.PyJWTError, KeyError, ValueError) as exc:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token",
        ) from exc

    user = await db.scalar(select(User).where(User.id == user_id))
    if user is None or not user.is_active:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User account is inactive or missing",
        )

    if user.tenant_id != tenant_id or user.role != role:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Token claims no longer match user permissions",
        )

    return TenantContext(
        user_id=user.id,
        tenant_id=tenant_id,
        branch_id=branch_id,
        role=role,
    )


def require_tenant(ctx: TenantContext = Depends(get_tenant_ctx)) -> TenantContext:
    """Ensure the authenticated context is scoped to a tenant."""
    if ctx.tenant_id is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tenant context required for this endpoint",
        )
    return ctx


def require_roles(*allowed_roles: UserRole):
    """Build a FastAPI dependency enforcing allowed UserRole membership."""

    async def _role_guard(ctx: TenantContext = Depends(get_tenant_ctx)) -> TenantContext:
        if ctx.role not in allowed_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Insufficient role permissions",
            )
        return ctx

    return _role_guard


async def resolve_branch_id(
    ctx: TenantContext = Depends(require_tenant),
    db: AsyncSession = Depends(get_db),
    x_branch_id: uuid.UUID | None = Header(default=None, alias="X-Branch-Id"),
) -> uuid.UUID:
    """Resolve and strictly isolate operational branch_id within ctx.tenant_id."""
    if ctx.branch_id is not None:
        if x_branch_id is not None and x_branch_id != ctx.branch_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Branch-scoped user cannot access another branch",
            )
        target_branch_id = ctx.branch_id
    else:
        if x_branch_id is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="X-Branch-Id header is required for multi-branch user",
            )
        target_branch_id = x_branch_id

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
    return branch.id


@dataclass(frozen=True)
class SyncContext:
    """Verified sync context authenticated via JWT or Local LAN Hub X-Hub-Token."""

    tenant_id: uuid.UUID
    branch_id: uuid.UUID
    actor_user_id: uuid.UUID
    role: UserRole
    hub_id: uuid.UUID | None = None


async def get_sync_ctx(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer_scheme),
    x_hub_token: str | None = Header(default=None, alias="X-Hub-Token"),
    x_branch_id: uuid.UUID | None = Header(default=None, alias="X-Branch-Id"),
    db: AsyncSession = Depends(get_db),
) -> SyncContext:
    """Authenticate sync requests via Bearer JWT or branch-scoped X-Hub-Token."""
    if x_hub_token:
        token_hash = hash_hub_token(x_hub_token.strip())
        hub = await db.scalar(
            select(BranchHub).where(
                BranchHub.hub_token_hash == token_hash,
                BranchHub.is_active.is_(True),
            )
        )
        if hub is None:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Invalid or inactive X-Hub-Token",
            )
        if x_branch_id is not None and x_branch_id != hub.branch_id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Hub token cannot access another branch",
            )
        branch = await db.scalar(
            select(Branch).where(
                Branch.id == hub.branch_id,
                Branch.tenant_id == hub.tenant_id,
                Branch.is_active.is_(True),
            )
        )
        if branch is None:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Hub branch is inactive or missing",
            )
        # Resolve fallback service actor within same tenant
        fallback_user = await db.scalar(
            select(User)
            .where(User.tenant_id == hub.tenant_id, User.is_active.is_(True))
            .order_by(User.created_at.asc())
        )
        if fallback_user is None:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="No active tenant user available for hub sync attribution",
            )
        hub.last_seen_at = datetime.now(UTC)
        await db.flush()
        return SyncContext(
            tenant_id=hub.tenant_id,
            branch_id=hub.branch_id,
            actor_user_id=fallback_user.id,
            role=UserRole.MANAGER,
            hub_id=hub.id,
        )

    ctx = await get_tenant_ctx(credentials=credentials, db=db)
    tenant_ctx = require_tenant(ctx)
    assert tenant_ctx.tenant_id is not None
    branch_id = await resolve_branch_id(
        ctx=tenant_ctx, db=db, x_branch_id=x_branch_id
    )
    return SyncContext(
        tenant_id=tenant_ctx.tenant_id,
        branch_id=branch_id,
        actor_user_id=tenant_ctx.user_id,
        role=tenant_ctx.role,
        hub_id=None,
    )
