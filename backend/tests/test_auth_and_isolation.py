from decimal import Decimal

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.enums import UserRole
from tests.conftest import create_user_with_token, seed_two_tenants


async def test_email_and_pin_auth_flow(client: AsyncClient, db_session: AsyncSession):
    tenant_a, branch_a1, _, _, _ = await seed_two_tenants(db_session)
    owner_a, _ = await create_user_with_token(
        db_session,
        full_name="Owner A",
        role=UserRole.OWNER,
        tenant_id=tenant_a.id,
        email="ownera@example.com",
        password="OwnerPassword123",
    )
    cashier_a, _ = await create_user_with_token(
        db_session,
        full_name="Cashier A",
        role=UserRole.CASHIER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        email="cashiera@example.com",
        pin="1111",
    )

    login_resp = await client.post(
        "/api/v1/auth/login",
        json={"email": "ownera@example.com", "password": "OwnerPassword123"},
    )
    assert login_resp.status_code == 200
    owner_token = login_resp.json()["access_token"]
    assert login_resp.json()["user"]["id"] == str(owner_a.id)

    me_resp = await client.get(
        "/api/v1/auth/me", headers={"Authorization": f"Bearer {owner_token}"}
    )
    assert me_resp.status_code == 200
    assert me_resp.json()["role"] == "OWNER"

    branches_resp = await client.get(
        "/api/v1/auth/branches", params={"tenant_slug": "tenant-a"}
    )
    assert branches_resp.status_code == 200
    assert len(branches_resp.json()) == 2

    pin_resp = await client.post(
        "/api/v1/auth/pin-login",
        json={"tenant_slug": "tenant-a", "branch_code": "A-01", "pin": "1111"},
    )
    assert pin_resp.status_code == 200
    assert pin_resp.json()["user"]["id"] == str(cashier_a.id)
    assert pin_resp.json()["user"]["branch_id"] == str(branch_a1.id)

    bad_pin = await client.post(
        "/api/v1/auth/pin-login",
        json={"branch_id": str(branch_a1.id), "pin": "9999"},
    )
    assert bad_pin.status_code == 401


async def test_multi_tenant_isolation_and_rbac(
    client: AsyncClient, db_session: AsyncSession
):
    tenant_a, branch_a1, branch_a2, tenant_b, branch_b1 = await seed_two_tenants(db_session)
    _, super_headers = await create_user_with_token(
        db_session,
        full_name="Platform Super Admin",
        role=UserRole.SUPER_ADMIN,
        email="super@platform.local",
    )
    _, owner_a_headers = await create_user_with_token(
        db_session,
        full_name="Owner A",
        role=UserRole.OWNER,
        tenant_id=tenant_a.id,
        email="oa@example.com",
    )
    _, owner_b_headers = await create_user_with_token(
        db_session,
        full_name="Owner B",
        role=UserRole.OWNER,
        tenant_id=tenant_b.id,
        email="ob@example.com",
    )
    _, waiter_a_headers = await create_user_with_token(
        db_session,
        full_name="Waiter A",
        role=UserRole.WAITER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        pin="2222",
    )

    # Non-super-admin cannot list or create tenants
    assert (await client.get("/api/v1/tenants", headers=owner_a_headers)).status_code == 403
    assert (
        await client.post(
            "/api/v1/tenants",
            headers=owner_a_headers,
            json={"name": "Rogue", "slug": "rogue-tenant"},
        )
    ).status_code == 403
    assert (await client.get("/api/v1/tenants", headers=super_headers)).status_code == 200

    # Tenant B creates staff, category, modifier group, and menu item
    staff_b = await client.post(
        "/api/v1/staff",
        headers=owner_b_headers,
        json={
            "full_name": "Waiter B",
            "role": "WAITER",
            "branch_id": str(branch_b1.id),
            "pin": "3333",
        },
    )
    assert staff_b.status_code == 201
    staff_b_id = staff_b.json()["id"]

    cat_b = await client.post(
        "/api/v1/menu/categories",
        headers=owner_b_headers,
        json={"name": "B Secret Category", "sort_order": 1, "station": "KITCHEN"},
    )
    assert cat_b.status_code == 201
    cat_b_id = cat_b.json()["id"]

    mod_b = await client.post(
        "/api/v1/menu/modifier-groups",
        headers=owner_b_headers,
        json={
            "name": "B Spice",
            "is_required": False,
            "max_select": 1,
            "options": [{"name": "Hot", "price_delta": "300.00"}],
        },
    )
    assert mod_b.status_code == 201
    mod_b_id = mod_b.json()["id"]

    item_b = await client.post(
        "/api/v1/menu/items",
        headers=owner_b_headers,
        json={
            "category_id": cat_b_id,
            "name": "B Special Dish",
            "price": "6500.00",
            "modifier_group_ids": [mod_b_id],
        },
    )
    assert item_b.status_code == 201
    assert Decimal(item_b.json()["price"]) == Decimal("6500.00")
    item_b_id = item_b.json()["id"]

    # Tenant A cannot see or mutate any Tenant B resource
    assert (
        await client.get(f"/api/v1/branches/{branch_b1.id}", headers=owner_a_headers)
    ).status_code == 404
    assert (
        await client.patch(
            f"/api/v1/branches/{branch_b1.id}",
            headers=owner_a_headers,
            json={"name": "Hijacked"},
        )
    ).status_code == 404
    assert (
        await client.get(f"/api/v1/staff/{staff_b_id}", headers=owner_a_headers)
    ).status_code == 404
    assert (
        await client.patch(
            f"/api/v1/staff/{staff_b_id}",
            headers=owner_a_headers,
            json={"full_name": "Hijacked"},
        )
    ).status_code == 404
    assert (
        await client.post(
            "/api/v1/staff",
            headers=owner_a_headers,
            json={
                "full_name": "Cross Branch Staff",
                "role": "WAITER",
                "branch_id": str(branch_b1.id),
                "pin": "4444",
            },
        )
    ).status_code == 404

    assert (
        await client.patch(
            f"/api/v1/menu/categories/{cat_b_id}",
            headers=owner_a_headers,
            json={"name": "Hijacked"},
        )
    ).status_code == 404
    assert (
        await client.get(f"/api/v1/menu/items/{item_b_id}", headers=owner_a_headers)
    ).status_code == 404
    assert (
        await client.delete(f"/api/v1/menu/items/{item_b_id}", headers=owner_a_headers)
    ).status_code == 404

    # Tenant A cannot link Tenant B category or modifier group
    cat_a = await client.post(
        "/api/v1/menu/categories",
        headers=owner_a_headers,
        json={"name": "A Category", "sort_order": 1, "station": "BAR"},
    )
    assert cat_a.status_code == 201
    cat_a_id = cat_a.json()["id"]

    cross_item = await client.post(
        "/api/v1/menu/items",
        headers=owner_a_headers,
        json={"category_id": cat_b_id, "name": "Bad", "price": "1000.00"},
    )
    assert cross_item.status_code == 404

    cross_mod_item = await client.post(
        "/api/v1/menu/items",
        headers=owner_a_headers,
        json={
            "category_id": cat_a_id,
            "name": "Bad Mod",
            "price": "1000.00",
            "modifier_group_ids": [mod_b_id],
        },
    )
    assert cross_mod_item.status_code == 404

    # Tenant A listing excludes Tenant B items
    items_a = await client.get("/api/v1/menu/items", headers=owner_a_headers)
    assert items_a.status_code == 200
    assert items_a.json() == []

    # Waiter cannot mutate menu or staff
    assert (
        await client.post(
            "/api/v1/menu/categories",
            headers=waiter_a_headers,
            json={"name": "Waiter Cat"},
        )
    ).status_code == 403

    # Owner A switch-branch rejects Tenant B branch and accepts Tenant A branch 2
    assert (
        await client.post(
            "/api/v1/auth/switch-branch",
            headers=owner_a_headers,
            json={"branch_id": str(branch_b1.id)},
        )
    ).status_code == 404
    switch_ok = await client.post(
        "/api/v1/auth/switch-branch",
        headers=owner_a_headers,
        json={"branch_id": str(branch_a2.id)},
    )
    assert switch_ok.status_code == 200
    assert switch_ok.json()["user"]["branch_id"] == str(branch_a2.id)
