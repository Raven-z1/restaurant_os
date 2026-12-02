from datetime import datetime
from decimal import Decimal
import uuid
from zoneinfo import ZoneInfo

from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Category, DiningTable, ExpenseCategory, FloorZone, MenuItem
from app.models.enums import Station, TableStatus, UserRole
from tests.conftest import create_user_with_token, seed_two_tenants

YANGON_TZ = ZoneInfo("Asia/Yangon")


async def _seed_branch_floor_and_menu(
    db: AsyncSession, tenant_id: uuid.UUID, branch_id: uuid.UUID, prefix: str
):
    zone = FloorZone(
        tenant_id=tenant_id,
        branch_id=branch_id,
        name=f"{prefix} Hall",
        sort_order=1,
    )
    db.add(zone)
    await db.flush()

    t1 = DiningTable(
        tenant_id=tenant_id,
        branch_id=branch_id,
        floor_zone_id=zone.id,
        name=f"{prefix}-01",
        capacity=4,
        pos_x=0,
        pos_y=0,
        status=TableStatus.AVAILABLE,
    )
    t2 = DiningTable(
        tenant_id=tenant_id,
        branch_id=branch_id,
        floor_zone_id=zone.id,
        name=f"{prefix}-02",
        capacity=4,
        pos_x=100,
        pos_y=0,
        status=TableStatus.AVAILABLE,
    )
    cat = Category(
        tenant_id=tenant_id,
        name=f"{prefix} Kitchen",
        sort_order=1,
        station=Station.KITCHEN,
    )
    db.add_all([t1, t2, cat])
    await db.flush()

    dish = MenuItem(
        tenant_id=tenant_id,
        category_id=cat.id,
        name=f"{prefix} Signature Dish",
        price=Decimal("10000.00"),
        is_available=True,
    )
    drink = MenuItem(
        tenant_id=tenant_id,
        category_id=cat.id,
        name=f"{prefix} Cold Brew",
        price=Decimal("4000.00"),
        is_available=True,
    )
    db.add_all([dish, drink])
    await db.commit()
    return t1, t2, dish, drink


async def test_expenses_pnl_accuracy_multi_branch_and_isolation(
    client: AsyncClient, db_session: AsyncSession
):
    tenant_a, branch_a1, branch_a2, tenant_b, branch_b1 = await seed_two_tenants(db_session)

    _, owner_a_headers = await create_user_with_token(
        db_session,
        full_name="Owner A",
        role=UserRole.OWNER,
        tenant_id=tenant_a.id,
        email="pnl_owner_a@test.com",
    )
    _, manager_a1_headers = await create_user_with_token(
        db_session,
        full_name="Manager A1",
        role=UserRole.MANAGER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        email="pnl_mgr_a1@test.com",
    )
    _, cashier_a1_headers = await create_user_with_token(
        db_session,
        full_name="Cashier A1",
        role=UserRole.CASHIER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        pin="1111",
    )
    _, waiter_a1_headers = await create_user_with_token(
        db_session,
        full_name="Waiter A1",
        role=UserRole.WAITER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        pin="2222",
    )
    _, owner_b_headers = await create_user_with_token(
        db_session,
        full_name="Owner B",
        role=UserRole.OWNER,
        tenant_id=tenant_b.id,
        email="pnl_owner_b@test.com",
    )

    h_a1 = {**owner_a_headers, "X-Branch-Id": str(branch_a1.id)}
    h_a2 = {**owner_a_headers, "X-Branch-Id": str(branch_a2.id)}

    t_a1_1, t_a1_2, dish_a, _ = await _seed_branch_floor_and_menu(
        db_session, tenant_a.id, branch_a1.id, "A1"
    )
    t_a2_1, _, _, drink_a2 = await _seed_branch_floor_and_menu(
        db_session, tenant_a.id, branch_a2.id, "A2"
    )

    # Seed Rent category directly + create custom category via API (check 409 duplicate)
    rent_cat = ExpenseCategory(tenant_id=tenant_a.id, name="Rent")
    db_session.add(rent_cat)
    await db_session.commit()

    promo_resp = await client.post(
        "/api/v1/expense-categories",
        headers=owner_a_headers,
        json={"name": "Marketing Promo"},
    )
    assert promo_resp.status_code == 201
    promo_cat = promo_resp.json()

    dup_cat = await client.post(
        "/api/v1/expense-categories",
        headers=owner_a_headers,
        json={"name": "marketing promo"},
    )
    assert dup_cat.status_code == 409

    # Ingredients & Purchases
    chicken = (
        await client.post(
            "/api/v1/ingredients",
            headers=owner_a_headers,
            json={"name": "Chicken", "category": "Meat", "base_unit": "g"},
        )
    ).json()
    rice = (
        await client.post(
            "/api/v1/ingredients",
            headers=owner_a_headers,
            json={"name": "Rice", "category": "Dry Goods", "base_unit": "g"},
        )
    ).json()
    coffee = (
        await client.post(
            "/api/v1/ingredients",
            headers=owner_a_headers,
            json={"name": "Coffee Beans", "category": "Beverage", "base_unit": "g"},
        )
    ).json()

    # Branch A1: 1000g Chicken @ 10/g, 2000g Rice @ 5/g
    po1 = await client.post(
        "/api/v1/purchases",
        headers=h_a1,
        json={
            "receive_immediately": True,
            "items": [
                {
                    "ingredient_id": chicken["id"],
                    "input_qty": "1000",
                    "input_unit_name": "g",
                    "to_base_factor": "1",
                    "line_total_cost": "10000.00",
                },
                {
                    "ingredient_id": rice["id"],
                    "input_qty": "2000",
                    "input_unit_name": "g",
                    "to_base_factor": "1",
                    "line_total_cost": "10000.00",
                },
            ],
        },
    )
    assert po1.status_code == 201

    # Branch A2: 1000g Coffee @ 50/g
    po2 = await client.post(
        "/api/v1/purchases",
        headers=h_a2,
        json={
            "receive_immediately": True,
            "items": [
                {
                    "ingredient_id": coffee["id"],
                    "input_qty": "1000",
                    "input_unit_name": "g",
                    "to_base_factor": "1",
                    "line_total_cost": "50000.00",
                }
            ],
        },
    )
    assert po2.status_code == 201

    # Recipes: Dish = 100g Chicken (1,000) + 200g Rice (1,000) => 2,000 COGS
    await client.put(
        f"/api/v1/recipes/menu-items/{dish_a.id}",
        headers=h_a1,
        json={
            "items": [
                {"ingredient_id": chicken["id"], "qty_base": "100", "yield_loss_pct": "0"},
                {"ingredient_id": rice["id"], "qty_base": "200", "yield_loss_pct": "0"},
            ]
        },
    )
    # Drink = 20g Coffee (1,000 COGS at A2)
    await client.put(
        f"/api/v1/recipes/menu-items/{drink_a2.id}",
        headers=h_a2,
        json={
            "items": [
                {"ingredient_id": coffee["id"], "qty_base": "20", "yield_loss_pct": "0"}
            ]
        },
    )

    # Open shifts on A1 and A2
    await client.post(
        "/api/v1/shifts/open", headers=cashier_a1_headers, json={"opening_cash": "0"}
    )
    await client.post(
        "/api/v1/shifts/open", headers=h_a2, json={"opening_cash": "0"}
    )

    # Session 1 on A1: 2x Dish + 1x Dish (post-prep void => wastage 2,000) + 1x Dish (pre-prep void => restock 0 wastage)
    s1 = (
        await client.post(
            "/api/v1/sessions/open",
            headers=cashier_a1_headers,
            json={"table_id": str(t_a1_1.id), "guest_count": 4},
        )
    ).json()
    ord1 = (
        await client.post(
            "/api/v1/orders",
            headers=cashier_a1_headers,
            json={
                "session_id": s1["id"],
                "client_uuid": str(uuid.uuid4()),
                "items": [
                    {"menu_item_id": str(dish_a.id), "quantity": 2},
                    {"menu_item_id": str(dish_a.id), "quantity": 1, "notes": "Burned"},
                    {"menu_item_id": str(dish_a.id), "quantity": 1, "notes": "Cancel"},
                ],
            },
        )
    ).json()

    burnt_id = ord1["items"][1]["id"]
    cancel_id = ord1["items"][2]["id"]

    # Bump burnt item to PREPARING, then void => post-prep wastage = 2,000 Ks
    st_patch = await client.patch(
        f"/api/v1/orders/items/{burnt_id}/status",
        headers=cashier_a1_headers,
        json={"status": "PREPARING"},
    )
    assert st_patch.status_code == 200
    v1 = await client.post(
        f"/api/v1/orders/items/{burnt_id}/void",
        headers=cashier_a1_headers,
        json={"void_reason": "Burnt in wok"},
    )
    assert v1.status_code == 200
    # Void PENDING item => pre-prep restock = 0 wastage
    v2 = await client.post(
        f"/api/v1/orders/items/{cancel_id}/void",
        headers=cashier_a1_headers,
        json={"void_reason": "Guest changed mind"},
    )
    assert v2.status_code == 200

    # Bill 1 with 2,000 discount: gross = 20,000, disc = 2,000, net = 18,000, tax+sc excluded from net_sales
    b1 = (
        await client.post(
            "/api/v1/bills/generate",
            headers=cashier_a1_headers,
            json={
                "session_id": s1["id"],
                "split_type": "FULL",
                "discount_amount": "2000.00",
            },
        )
    ).json()[0]
    pay1 = await client.post(
        "/api/v1/payments",
        headers=cashier_a1_headers,
        json={
            "bill_id": b1["id"],
            "method": "CASH",
            "amount": b1["grand_total"],
            "client_uuid": str(uuid.uuid4()),
        },
    )
    assert pay1.status_code == 201
    assert pay1.json()["session_closed"] is True

    # Session 2 on A1: 2x Dish (20,000 total, 4,000 COGS), split EVENLY into 2 bills, pay ONLY bill #1 (10,000 gross, 2,000 COGS)
    s2 = (
        await client.post(
            "/api/v1/sessions/open",
            headers=cashier_a1_headers,
            json={"table_id": str(t_a1_2.id), "guest_count": 2},
        )
    ).json()
    await client.post(
        "/api/v1/orders",
        headers=cashier_a1_headers,
        json={
            "session_id": s2["id"],
            "client_uuid": str(uuid.uuid4()),
            "items": [{"menu_item_id": str(dish_a.id), "quantity": 2}],
        },
    )
    even_bills = (
        await client.post(
            "/api/v1/bills/generate",
            headers=cashier_a1_headers,
            json={"session_id": s2["id"], "split_type": "EVENLY", "split_count": 2},
        )
    ).json()
    pay2 = await client.post(
        "/api/v1/payments",
        headers=cashier_a1_headers,
        json={
            "bill_id": even_bills[0]["id"],
            "method": "KBZPAY",
            "amount": even_bills[0]["grand_total"],
            "reference_no": "KBZ-EVEN-1",
            "client_uuid": str(uuid.uuid4()),
        },
    )
    assert pay2.status_code == 201

    # Manual Wastage on A1: 50g Chicken @ 10/g = 500.00
    w_resp = await client.post(
        "/api/v1/inventory/wastage",
        headers=h_a1,
        json={
            "ingredient_id": chicken["id"],
            "qty_base": "50.0000",
            "reason": "Dropped tray",
        },
    )
    assert w_resp.status_code == 201

    # Stocktake on A1: find Rice on_hand and count 100g short => 100 * 5 = 500.00 shrinkage
    stock_a1 = (await client.get("/api/v1/inventory/stock", headers=h_a1)).json()
    rice_stock = next(s for s in stock_a1 if s["ingredient_id"] == rice["id"])
    rice_counted = Decimal(rice_stock["on_hand_qty"]) - Decimal("100.0000")
    st_resp = await client.post(
        "/api/v1/inventory/stocktakes",
        headers=h_a1,
        json={
            "notes": "Night count",
            "items": [
                {"ingredient_id": rice["id"], "counted_qty": str(rice_counted)}
            ],
        },
    )
    assert st_resp.status_code == 201

    # Session on Branch A2: 2x Cold Brew (8,000 gross, 2,000 COGS)
    s_a2 = (
        await client.post(
            "/api/v1/sessions/open",
            headers=h_a2,
            json={"table_id": str(t_a2_1.id), "guest_count": 2},
        )
    ).json()
    await client.post(
        "/api/v1/orders",
        headers=h_a2,
        json={
            "session_id": s_a2["id"],
            "client_uuid": str(uuid.uuid4()),
            "items": [{"menu_item_id": str(drink_a2.id), "quantity": 2}],
        },
    )
    b_a2 = (
        await client.post(
            "/api/v1/bills/generate",
            headers=h_a2,
            json={"session_id": s_a2["id"], "split_type": "FULL"},
        )
    ).json()[0]
    await client.post(
        "/api/v1/payments",
        headers=h_a2,
        json={
            "bill_id": b_a2["id"],
            "method": "CASH",
            "amount": b_a2["grand_total"],
            "client_uuid": str(uuid.uuid4()),
        },
    )

    # Record Operating Expenses (today Yangon calendar date)
    today_ygn = datetime.now(YANGON_TZ).date().isoformat()
    exp1 = await client.post(
        "/api/v1/expenses",
        headers=h_a1,
        json={
            "category_id": str(rent_cat.id),
            "amount": "4000.00",
            "expense_date": today_ygn,
            "payment_method": "BANK",
            "description": "A1 monthly rent share",
            "reference_no": "TRX-001",
        },
    )
    assert exp1.status_code == 201

    # Cashier CAN log petty expense
    exp2 = await client.post(
        "/api/v1/expenses",
        headers=cashier_a1_headers,
        json={
            "category_id": promo_cat["id"],
            "amount": "1000.00",
            "expense_date": today_ygn,
            "payment_method": "CASH",
            "description": "Flyer printing",
        },
    )
    assert exp2.status_code == 201

    # Create and delete a temporary expense to verify DELETE excludes it
    exp_del = (
        await client.post(
            "/api/v1/expenses",
            headers=h_a1,
            json={
                "category_id": promo_cat["id"],
                "amount": "999.00",
                "expense_date": today_ygn,
                "payment_method": "KBZPAY",
                "description": "Wrong entry",
            },
        )
    ).json()
    del_resp = await client.delete(
        f"/api/v1/expenses/{exp_del['id']}", headers=owner_a_headers
    )
    assert del_resp.status_code == 204

    # Branch A2 expense: 3,000 Rent
    exp_a2 = await client.post(
        "/api/v1/expenses",
        headers=h_a2,
        json={
            "category_id": str(rent_cat.id),
            "amount": "3000.00",
            "expense_date": today_ygn,
            "payment_method": "BANK",
            "description": "A2 rent share",
        },
    )
    assert exp_a2.status_code == 201

    # Verify Consolidated P&L
    pnl_resp = await client.get(
        f"/api/v1/analytics/pnl?start_date={today_ygn}&end_date={today_ygn}",
        headers=owner_a_headers,
    )
    assert pnl_resp.status_code == 200
    pnl = pnl_resp.json()

    cons = pnl["consolidated"]
    assert Decimal(cons["gross_sales"]) == Decimal("38000.00")
    assert Decimal(cons["total_discounts"]) == Decimal("2000.00")
    assert Decimal(cons["net_sales"]) == Decimal("36000.00")
    assert Decimal(cons["tax_collected"]) > Decimal("0.00")
    assert Decimal(cons["service_charge_collected"]) > Decimal("0.00")
    assert Decimal(cons["cogs"]) == Decimal("8000.00")
    assert Decimal(cons["wastage_and_shrinkage"]) == Decimal("3000.00")
    assert Decimal(cons["total_food_cost"]) == Decimal("11000.00")
    assert Decimal(cons["gross_profit"]) == Decimal("25000.00")
    assert Decimal(cons["total_operating_expenses"]) == Decimal("8000.00")
    assert Decimal(cons["net_profit"]) == Decimal("17000.00")
    assert cons["paid_bill_count"] == 3

    cat_totals = {
        c["category_name"]: Decimal(c["total_amount"])
        for c in cons["operating_expenses_by_category"]
    }
    assert cat_totals == {
        "Rent": Decimal("7000.00"),
        "Marketing Promo": Decimal("1000.00"),
    }

    # Verify per-branch breakdown in P&L
    by_branch = {b["branch_id"]: b for b in pnl["branches"]}
    a1_m = by_branch[str(branch_a1.id)]
    assert Decimal(a1_m["gross_sales"]) == Decimal("30000.00")
    assert Decimal(a1_m["net_sales"]) == Decimal("28000.00")
    assert Decimal(a1_m["cogs"]) == Decimal("6000.00")
    assert Decimal(a1_m["wastage_and_shrinkage"]) == Decimal("3000.00")
    assert Decimal(a1_m["total_food_cost"]) == Decimal("9000.00")
    assert Decimal(a1_m["food_cost_pct"]) == Decimal("32.14")
    assert Decimal(a1_m["gross_profit"]) == Decimal("19000.00")
    assert Decimal(a1_m["total_operating_expenses"]) == Decimal("5000.00")
    assert Decimal(a1_m["net_profit"]) == Decimal("14000.00")
    assert Decimal(a1_m["net_margin_pct"]) == Decimal("50.00")

    a2_m = by_branch[str(branch_a2.id)]
    assert Decimal(a2_m["net_sales"]) == Decimal("8000.00")
    assert Decimal(a2_m["cogs"]) == Decimal("2000.00")
    assert Decimal(a2_m["total_operating_expenses"]) == Decimal("3000.00")
    assert Decimal(a2_m["net_profit"]) == Decimal("3000.00")

    # Branch-scoped manager only sees Branch A1 even if requesting consolidated
    mgr_pnl = await client.get(
        f"/api/v1/analytics/pnl?start_date={today_ygn}&end_date={today_ygn}",
        headers=manager_a1_headers,
    )
    assert mgr_pnl.status_code == 200
    assert len(mgr_pnl.json()["branches"]) == 1
    assert mgr_pnl.json()["branches"][0]["branch_id"] == str(branch_a1.id)
    assert Decimal(mgr_pnl.json()["consolidated"]["net_profit"]) == Decimal("14000.00")

    # Menu Profitability Check (includes discount allocation & EVENLY split attribution)
    mp_resp = await client.get(
        f"/api/v1/analytics/menu-profitability?start_date={today_ygn}&end_date={today_ygn}",
        headers=owner_a_headers,
    )
    assert mp_resp.status_code == 200
    mp_items = {r["menu_item_id"]: r for r in mp_resp.json()["items"]}
    assert mp_items[str(dish_a.id)]["qty_sold"] == 3
    assert Decimal(mp_items[str(dish_a.id)]["revenue"]) == Decimal("28000.00")
    assert Decimal(mp_items[str(dish_a.id)]["total_cogs"]) == Decimal("6000.00")
    assert Decimal(mp_items[str(dish_a.id)]["gross_profit"]) == Decimal("22000.00")
    assert mp_items[str(dish_a.id)]["classification"] in {
        "STAR",
        "HIGH_MARGIN",
        "HIGH_VOLUME",
        "LOW_MARGIN",
    }
    assert mp_items[str(drink_a2.id)]["qty_sold"] == 2
    assert Decimal(mp_items[str(drink_a2.id)]["revenue"]) == Decimal("8000.00")
    assert Decimal(mp_items[str(drink_a2.id)]["total_cogs"]) == Decimal("2000.00")

    # Historical window with zero activity
    empty_pnl = (
        await client.get(
            "/api/v1/analytics/pnl?start_date=2020-01-01&end_date=2020-01-02",
            headers=owner_a_headers,
        )
    ).json()
    assert Decimal(empty_pnl["consolidated"]["net_sales"]) == Decimal("0.00")
    assert empty_pnl["consolidated"]["paid_bill_count"] == 0

    # RBAC Enforcement
    assert (
        await client.get("/api/v1/analytics/pnl", headers=cashier_a1_headers)
    ).status_code == 403
    assert (
        await client.get("/api/v1/analytics/menu-profitability", headers=waiter_a1_headers)
    ).status_code == 403
    assert (
        await client.post(
            "/api/v1/expense-categories",
            headers=cashier_a1_headers,
            json={"name": "Cashier Cat"},
        )
    ).status_code == 403
    assert (
        await client.delete(
            f"/api/v1/expenses/{exp1.json()['id']}", headers=cashier_a1_headers
        )
    ).status_code == 403

    # Tenant B Cross-Tenant Isolation
    b_pnl = (await client.get("/api/v1/analytics/pnl", headers=owner_b_headers)).json()
    assert Decimal(b_pnl["consolidated"]["net_sales"]) == Decimal("0.00")
    assert Decimal(b_pnl["consolidated"]["total_operating_expenses"]) == Decimal("0.00")
    assert (
        await client.get("/api/v1/expenses", headers=owner_b_headers)
    ).json() == []
    assert (
        await client.delete(
            f"/api/v1/expenses/{exp1.json()['id']}", headers=owner_b_headers
        )
    ).status_code == 404
    assert (
        await client.get(
            f"/api/v1/analytics/pnl?branch_id={branch_a1.id}", headers=owner_b_headers
        )
    ).status_code == 404
