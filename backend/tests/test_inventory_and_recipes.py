from decimal import Decimal
import uuid

from fastapi.testclient import TestClient
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.core.security import create_access_token
from app.db.session import get_db
from app.main import app
from app.models import (
    Category,
    DiningTable,
    FloorZone,
    MenuItem,
    MenuItemModifierGroup,
    ModifierGroup,
    ModifierOption,
    StockMovement,
)
from app.models.enums import Station, StockMovementType, TableStatus, UserRole
from tests.conftest import TEST_DATABASE_URL, create_user_with_token, seed_two_tenants


async def _seed_menu_with_modifier(db: AsyncSession, tenant_id, branch_id):
    zone = FloorZone(
        tenant_id=tenant_id, branch_id=branch_id, name="Main Hall", sort_order=1
    )
    db.add(zone)
    await db.flush()
    table = DiningTable(
        tenant_id=tenant_id,
        branch_id=branch_id,
        floor_zone_id=zone.id,
        name="T-01",
        capacity=4,
        pos_x=0,
        pos_y=0,
        status=TableStatus.AVAILABLE,
    )
    db.add(table)
    cat = Category(
        tenant_id=tenant_id, name="Mains", sort_order=1, station=Station.KITCHEN
    )
    db.add(cat)
    await db.flush()

    mod_group = ModifierGroup(
        tenant_id=tenant_id, name="Add-ons", is_required=False, max_select=2
    )
    db.add(mod_group)
    await db.flush()
    extra_egg = ModifierOption(
        tenant_id=tenant_id,
        modifier_group_id=mod_group.id,
        name="Extra Egg",
        price_delta=Decimal("800.00"),
    )
    db.add(extra_egg)

    shan = MenuItem(
        tenant_id=tenant_id,
        category_id=cat.id,
        name="Shan Noodles",
        price=Decimal("4000.00"),
        is_available=True,
    )
    db.add(shan)
    await db.flush()
    db.add(
        MenuItemModifierGroup(
            tenant_id=tenant_id,
            menu_item_id=shan.id,
            modifier_group_id=mod_group.id,
        )
    )
    await db.commit()
    return table, shan, extra_egg


async def test_wac_negative_recovery_and_inter_branch_transfer(
    client: AsyncClient, db_session: AsyncSession
):
    tenant_a, branch_a1, branch_a2, tenant_b, branch_b1 = await seed_two_tenants(db_session)
    _, owner_a_headers = await create_user_with_token(
        db_session,
        full_name="Owner A",
        role=UserRole.OWNER,
        tenant_id=tenant_a.id,
        email="inv_oa@test.com",
    )
    _, owner_b_headers = await create_user_with_token(
        db_session,
        full_name="Owner B",
        role=UserRole.OWNER,
        tenant_id=tenant_b.id,
        email="inv_ob@test.com",
    )
    h_a1 = {**owner_a_headers, "X-Branch-Id": str(branch_a1.id)}
    h_a2 = {**owner_a_headers, "X-Branch-Id": str(branch_a2.id)}
    h_b1 = {**owner_b_headers, "X-Branch-Id": str(branch_b1.id)}

    # Create ingredient (Chicken, base_unit=g, Viss factor = 1632.93)
    ing_resp = await client.post(
        "/api/v1/ingredients",
        headers=h_a1,
        json={
            "name": "Chicken Breast",
            "sku": "CHK-01",
            "category": "Meat",
            "base_unit": "g",
            "low_stock_threshold": "500.0000",
            "uoms": [{"unit_name": "kg", "to_base_factor": "1000.0000"}],
        },
    )
    assert ing_resp.status_code == 201
    ing_id = ing_resp.json()["id"]

    sup_resp = await client.post(
        "/api/v1/suppliers",
        headers=h_a1,
        json={"name": "Yangon Meat Supply", "phone": "09123456"},
    )
    assert sup_resp.status_code == 201
    sup_id = sup_resp.json()["id"]

    # Force negative stock via wastage first (-500g) to verify negative recovery rule
    neg_waste = await client.post(
        "/api/v1/inventory/wastage",
        headers=h_a1,
        json={"ingredient_id": ing_id, "qty_base": "500.0000", "reason": "Pre-count prep"},
    )
    assert neg_waste.status_code == 201

    # Purchase 1: 1 kg (1000g) at 10,000 Ks (10.00 Ks/g) recovering from -500g -> net +500g, WAC MUST be 10.0000 (not 20!)
    po1 = await client.post(
        "/api/v1/purchases",
        headers=h_a1,
        json={
            "supplier_id": sup_id,
            "invoice_no": "PO-001",
            "receive_immediately": True,
            "items": [
                {
                    "ingredient_id": ing_id,
                    "input_qty": "1.0000",
                    "input_unit_name": "kg",
                    "to_base_factor": "1000.0000",
                    "line_total_cost": "10000.00",
                }
            ],
        },
    )
    assert po1.status_code == 201

    stock_after_po1 = (await client.get("/api/v1/inventory/stock", headers=h_a1)).json()[0]
    assert Decimal(stock_after_po1["on_hand_qty"]) == Decimal("500.0000")
    assert Decimal(stock_after_po1["avg_unit_cost"]) == Decimal("10.0000")

    # Purchase 2: 1.5 kg (1500g) at 30,000 Ks (20.00 Ks/g) -> WAC = ((500*10) + (1500*20)) / 2000 = 35000 / 2000 = 17.5000
    po2 = await client.post(
        "/api/v1/purchases",
        headers=h_a1,
        json={
            "supplier_id": sup_id,
            "invoice_no": "PO-002",
            "receive_immediately": True,
            "items": [
                {
                    "ingredient_id": ing_id,
                    "input_qty": "1.5000",
                    "input_unit_name": "kg",
                    "to_base_factor": "1000.0000",
                    "line_total_cost": "30000.00",
                }
            ],
        },
    )
    assert po2.status_code == 201
    stock_after_po2 = (await client.get("/api/v1/inventory/stock", headers=h_a1)).json()[0]
    assert Decimal(stock_after_po2["on_hand_qty"]) == Decimal("2000.0000")
    assert Decimal(stock_after_po2["avg_unit_cost"]) == Decimal("17.5000")

    # Inter-branch transfer: 400g from A1 -> A2
    xfer = await client.post(
        "/api/v1/inventory/transfers",
        headers=h_a1,
        json={
            "from_branch_id": str(branch_a1.id),
            "to_branch_id": str(branch_a2.id),
            "ingredient_id": ing_id,
            "qty_base": "400.0000",
            "notes": "Weekend prep",
        },
    )
    assert xfer.status_code == 201
    s_a1 = (await client.get("/api/v1/inventory/stock", headers=h_a1)).json()[0]
    s_a2 = (await client.get("/api/v1/inventory/stock", headers=h_a2)).json()[0]
    assert Decimal(s_a1["on_hand_qty"]) == Decimal("1600.0000")
    assert Decimal(s_a2["on_hand_qty"]) == Decimal("400.0000")
    assert Decimal(s_a2["avg_unit_cost"]) == Decimal("17.5000")

    # Tenant B isolation checks
    assert (await client.get("/api/v1/ingredients", headers=h_b1)).json() == []
    assert (await client.get("/api/v1/suppliers", headers=h_b1)).json() == []
    assert (
        await client.patch(
            f"/api/v1/ingredients/{ing_id}",
            headers=h_b1,
            json={"name": "Hijacked"},
        )
    ).status_code == 404
    assert (
        await client.post(
            "/api/v1/purchases",
            headers=h_b1,
            json={
                "items": [
                    {
                        "ingredient_id": ing_id,
                        "input_qty": "1",
                        "input_unit_name": "kg",
                        "to_base_factor": "1000",
                        "line_total_cost": "1000",
                    }
                ]
            },
        )
    ).status_code == 404


async def test_bom_auto_deduction_smart_void_and_low_stock_ws(
    client: AsyncClient, db_session: AsyncSession
):
    tenant_a, branch_a1, _, _, _ = await seed_two_tenants(db_session)
    owner_a, owner_headers = await create_user_with_token(
        db_session,
        full_name="Owner A",
        role=UserRole.OWNER,
        tenant_id=tenant_a.id,
        email="bom_oa@test.com",
    )
    _, waiter_headers = await create_user_with_token(
        db_session,
        full_name="Waiter A",
        role=UserRole.WAITER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        pin="2222",
    )
    h_o = {**owner_headers, "X-Branch-Id": str(branch_a1.id)}
    table, shan, extra_egg = await _seed_menu_with_modifier(
        db_session, tenant_a.id, branch_a1.id
    )

    # Create Chicken (base g, threshold 850g) & Egg (base pcs, threshold 5)
    chk = (
        await client.post(
            "/api/v1/ingredients",
            headers=h_o,
            json={
                "name": "Chicken",
                "category": "Meat",
                "base_unit": "g",
                "low_stock_threshold": "850.0000",
            },
        )
    ).json()
    egg = (
        await client.post(
            "/api/v1/ingredients",
            headers=h_o,
            json={
                "name": "Egg",
                "category": "Meat",
                "base_unit": "pcs",
                "low_stock_threshold": "5.0000",
            },
        )
    ).json()

    # Purchase 1000g Chicken @ 15 Ks/g (15,000) & 20 pcs Eggs @ 400 Ks/pcs (8,000)
    await client.post(
        "/api/v1/purchases",
        headers=h_o,
        json={
            "receive_immediately": True,
            "items": [
                {
                    "ingredient_id": chk["id"],
                    "input_qty": "1000",
                    "input_unit_name": "g",
                    "to_base_factor": "1",
                    "line_total_cost": "15000.00",
                },
                {
                    "ingredient_id": egg["id"],
                    "input_qty": "20",
                    "input_unit_name": "pcs",
                    "to_base_factor": "1",
                    "line_total_cost": "8000.00",
                },
            ],
        },
    )

    # Set Recipe on Shan Noodles: 90g net Chicken with 10% yield loss => 90 / 0.9 = 100.0000 g @ 15 = 1,500 Ks
    rec_menu = await client.put(
        f"/api/v1/recipes/menu-items/{shan.id}",
        headers=h_o,
        json={
            "items": [
                {
                    "ingredient_id": chk["id"],
                    "qty_base": "90.0000",
                    "yield_loss_pct": "10.00",
                }
            ]
        },
    )
    assert rec_menu.status_code == 200
    assert Decimal(rec_menu.json()["total_cost"]) == Decimal("1500.00")

    # Set Recipe on Extra Egg modifier: 1 pcs Egg @ 400 = 400 Ks
    rec_mod = await client.put(
        f"/api/v1/recipes/modifier-options/{extra_egg.id}",
        headers=h_o,
        json={"items": [{"ingredient_id": egg["id"], "qty_base": "1.0000", "yield_loss_pct": "0"}]},
    )
    assert rec_mod.status_code == 200
    assert Decimal(rec_mod.json()["total_cost"]) == Decimal("400.00")

    sess = (
        await client.post(
            "/api/v1/sessions/open",
            headers=waiter_headers,
            json={"table_id": str(table.id), "guest_count": 2},
        )
    ).json()

    # Place Order via WS to also verify inventory.low_stock alert when Chicken drops from 1000g -> 800g (<= 850 threshold)
    ws_token = create_access_token(
        user_id=owner_a.id,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        role=UserRole.OWNER.value,
    )
    sync_engine = create_async_engine(TEST_DATABASE_URL, poolclass=NullPool)
    sync_factory = async_sessionmaker(
        bind=sync_engine, class_=AsyncSession, expire_on_commit=False
    )

    async def override_db():
        async with sync_factory() as s:
            yield s

    prev_override = app.dependency_overrides.get(get_db)
    app.dependency_overrides[get_db] = override_db
    try:
        with TestClient(app) as sync_client:
            with sync_client.websocket_connect(
                f"/api/v1/ws/branches/{branch_a1.id}?token={ws_token}"
            ) as ws:
                assert ws.receive_json()["event"] == "ws.connected"

                # Order 2 items: line 1 (qty 1, PENDING), line 2 (qty 1, will move to PREPARING then void)
                order_res = sync_client.post(
                    "/api/v1/orders",
                    headers=waiter_headers,
                    json={
                        "session_id": sess["id"],
                        "client_uuid": str(uuid.uuid4()),
                        "items": [
                            {
                                "menu_item_id": str(shan.id),
                                "quantity": 1,
                                "modifier_option_ids": [str(extra_egg.id)],
                            },
                            {
                                "menu_item_id": str(shan.id),
                                "quantity": 1,
                                "modifier_option_ids": [str(extra_egg.id)],
                            },
                        ],
                    },
                )
                assert order_res.status_code == 201
                order_data = order_res.json()
                for item in order_data["items"]:
                    assert item["inventory_deducted"] is True
                    assert Decimal(item["cogs_unit_snapshot"]) == Decimal("1900.00")
                    assert Decimal(item["cogs_total_snapshot"]) == Decimal("1900.00")

                events = [
                    ws.receive_json(),
                    ws.receive_json(),
                    ws.receive_json(),
                ]
                low_evt = next(
                    (e for e in events if e["event"] == "inventory.low_stock"), None
                )
                assert low_evt is not None
                assert low_evt["data"]["ingredient_name"] == "Chicken"
                assert Decimal(low_evt["data"]["on_hand_qty"]) == Decimal("800.0000")
    finally:
        if prev_override is not None:
            app.dependency_overrides[get_db] = prev_override
        else:
            app.dependency_overrides.pop(get_db, None)
        await sync_engine.dispose()

    # Verify stock after 2 dishes: Chicken 800g, Egg 18 pcs
    stocks = {
        s["ingredient_name"]: Decimal(s["on_hand_qty"])
        for s in (await client.get("/api/v1/inventory/stock", headers=h_o)).json()
    }
    assert stocks["Chicken"] == Decimal("800.0000")
    assert stocks["Egg"] == Decimal("18.0000")

    item1_id = order_data["items"][0]["id"]
    item2_id = order_data["items"][1]["id"]

    # Void item 1 while PENDING -> default restock=True -> Chicken +100g (900g), Egg +1 (19 pcs), COGS = 0
    void1 = await client.patch(
        f"/api/v1/order-items/{item1_id}/void",
        headers=waiter_headers,
        json={"void_reason": "Wrong click"},
    )
    assert void1.status_code == 200
    assert Decimal(void1.json()["cogs_total_snapshot"]) == Decimal("0.00")

    stocks = {
        s["ingredient_name"]: Decimal(s["on_hand_qty"])
        for s in (await client.get("/api/v1/inventory/stock", headers=h_o)).json()
    }
    assert stocks["Chicken"] == Decimal("900.0000")
    assert stocks["Egg"] == Decimal("19.0000")

    # Move item 2 to PREPARING, then void -> default restock=False -> stock stays 900g / 19 pcs, COGS=0, WASTAGE = 1900.00
    await client.patch(
        f"/api/v1/orders/items/{item2_id}/status",
        headers=waiter_headers,
        json={"status": "PREPARING"},
    )
    void2 = await client.patch(
        f"/api/v1/order-items/{item2_id}/void",
        headers=waiter_headers,
        json={"void_reason": "Dropped plate"},
    )
    assert void2.status_code == 200
    assert Decimal(void2.json()["cogs_total_snapshot"]) == Decimal("0.00")

    stocks = {
        s["ingredient_name"]: Decimal(s["on_hand_qty"])
        for s in (await client.get("/api/v1/inventory/stock", headers=h_o)).json()
    }
    assert stocks["Chicken"] == Decimal("900.0000")
    assert stocks["Egg"] == Decimal("19.0000")

    wastage_movs = (
        await db_session.scalars(
            select(StockMovement).where(
                StockMovement.tenant_id == tenant_a.id,
                StockMovement.reference_id == uuid.UUID(item2_id),
                StockMovement.movement_type == StockMovementType.WASTAGE,
            )
        )
    ).all()
    assert len(wastage_movs) == 2
    assert sum(m.total_cost for m in wastage_movs) == Decimal("1900.00")
    assert all(m.qty_delta == Decimal("0.0000") for m in wastage_movs)

    # Physical stocktake: count Chicken 880g (-20g variance => -300.00 variance_cost)
    st_res = await client.post(
        "/api/v1/inventory/stocktakes",
        headers=h_o,
        json={
            "notes": "Nightly count",
            "items": [{"ingredient_id": chk["id"], "counted_qty": "880.0000"}],
        },
    )
    assert st_res.status_code == 201
    st_item = st_res.json()["items"][0]
    assert Decimal(st_item["variance_qty"]) == Decimal("-20.0000")
    assert Decimal(st_item["variance_cost"]) == Decimal("-300.00")
