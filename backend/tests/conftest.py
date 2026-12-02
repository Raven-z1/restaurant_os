from collections.abc import AsyncGenerator
import os

from httpx import ASGITransport, AsyncClient
import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.core.security import create_access_token, hash_secret
from app.db.base import Base
from app.db.session import get_db
from app.main import app
from app.models import Branch, Tenant, User
from app.models.enums import SubscriptionStatus, UserRole

TEST_DATABASE_URL = os.getenv(
    "TEST_DATABASE_URL",
    "postgresql+asyncpg://restaurantos:restaurantos_dev_pw@localhost:5432/restaurantos_test",
)


@pytest_asyncio.fixture(scope="session")
async def test_engine():
    engine = create_async_engine(TEST_DATABASE_URL, poolclass=NullPool, echo=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
        await conn.run_sync(Base.metadata.create_all)
    yield engine
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.drop_all)
    await engine.dispose()


@pytest_asyncio.fixture(autouse=True)
async def clean_db(test_engine):
    async with test_engine.begin() as conn:
        for table in reversed(Base.metadata.sorted_tables):
            await conn.execute(table.delete())
    yield


@pytest_asyncio.fixture
async def db_session(test_engine) -> AsyncGenerator[AsyncSession, None]:
    session_factory = async_sessionmaker(
        bind=test_engine, class_=AsyncSession, expire_on_commit=False, autoflush=False
    )
    async with session_factory() as session:
        yield session


@pytest_asyncio.fixture
async def client(test_engine) -> AsyncGenerator[AsyncClient, None]:
    session_factory = async_sessionmaker(
        bind=test_engine, class_=AsyncSession, expire_on_commit=False, autoflush=False
    )

    async def override_get_db() -> AsyncGenerator[AsyncSession, None]:
        async with session_factory() as session:
            yield session

    app.dependency_overrides[get_db] = override_get_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://testserver") as ac:
        yield ac
    app.dependency_overrides.clear()


async def create_user_with_token(
    db: AsyncSession,
    *,
    full_name: str,
    role: UserRole,
    tenant_id=None,
    branch_id=None,
    email: str | None = None,
    password: str = "Pass@1234",
    pin: str | None = None,
) -> tuple[User, dict[str, str]]:
    user = User(
        tenant_id=tenant_id,
        branch_id=branch_id,
        full_name=full_name,
        email=email,
        password_hash=hash_secret(password) if password else None,
        pin_hash=hash_secret(pin) if pin else None,
        role=role,
        is_active=True,
    )
    db.add(user)
    await db.commit()
    await db.refresh(user)
    token = create_access_token(
        user_id=user.id,
        tenant_id=user.tenant_id,
        branch_id=user.branch_id,
        role=user.role.value,
    )
    return user, {"Authorization": f"Bearer {token}"}


async def seed_two_tenants(db: AsyncSession):
    tenant_a = Tenant(
        name="Tenant A Bistro",
        slug="tenant-a",
        subscription_status=SubscriptionStatus.ACTIVE,
        max_branches=5,
    )
    tenant_b = Tenant(
        name="Tenant B Kitchen",
        slug="tenant-b",
        subscription_status=SubscriptionStatus.ACTIVE,
        max_branches=5,
    )
    db.add_all([tenant_a, tenant_b])
    await db.flush()

    branch_a1 = Branch(tenant_id=tenant_a.id, name="A Main", code="A-01", is_active=True)
    branch_a2 = Branch(tenant_id=tenant_a.id, name="A North", code="A-02", is_active=True)
    branch_b1 = Branch(tenant_id=tenant_b.id, name="B Main", code="B-01", is_active=True)
    db.add_all([branch_a1, branch_a2, branch_b1])
    await db.commit()
    return tenant_a, branch_a1, branch_a2, tenant_b, branch_b1
