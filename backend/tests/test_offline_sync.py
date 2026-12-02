from datetime import UTC, datetime, timedelta
from decimal import Decimal
import uuid

from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import compute_offline_pin_verifier
from app.models import (
    Bill,
    BranchStock,
    Category,
    DiningTable,
    FloorZone,
    Ingredient,
    MenuItem,
    Order,
    Payment,
    RecipeItem,
    StockMovement,
    SyncConflict,
    TableSession,
)
from app.models.enums import (
    BaseUnit,
    BillStatus,
    SessionStatus,
    Station,
    StockMovementType,
    TableStatus,
    UserRole,
)
from tests.conftest import create_user_with_token, seed_two_tenants


async def _seed_sync_branch_data(db: AsyncSession, tenant_id, branch_id):
    zone = FloorZone(tenant_id=tenant_id, branch_id=branch_id, name="Main", sort_order=1)
    db.add(zone)
    await db.flush()

    t1 = DiningTable(
        tenant_id=tenant_id,
        branch_id=branch_id,
        floor_zone_id=zone.id,
        name="T-01",
        capacity=4,
        pos_x=0,
        pos_y=0,
        status=TableStatus.AVAILABLE,
    )
    t2 = DiningTable(
        tenant_id=tenant_id,
        branch_id=branch_id,
        floor_zone_id=zone.id,
        name="T-02",
        capacity=4,
        pos_x=100,
        pos_y=0,
        status=TableStatus.AVAILABLE,
    )
    cat = Category(
        tenant_id=tenant_id,
        name="Mains",
        sort_order=1,
        station=Station.KITCHEN,
        is_active=True,
    )
    ing = Ingredient(
        tenant_id=tenant_id,
        name="Chicken",
        category="Meat",
        base_unit=BaseUnit.G,
        low_stock_threshold=Decimal("100.0000"),
    )
    db.add_all([t1, t2, cat, ing])
    await db.flush()

    dish = MenuItem(
        tenant_id=tenant_id,
        category_id=cat.id,
        name="Shan Noodles",
        price=Decimal("4000.00"),
        is_available=True,
    )
    db.add(dish)
    await db.flush()

    db.add(
        RecipeItem(
            tenant_id=tenant_id,
            menu_item_id=dish.id,
            ingredient_id=ing.id,
            qty_base=Decimal("100.0000"),
            yield_loss_pct=Decimal("0.00"),
        )
    )
    db.add(
        BranchStock(
            tenant_id=tenant_id,
            branch_id=branch_id,
            ingredient_id=ing.id,
            on_hand_qty=Decimal("1000.0000"),
            avg_unit_cost=Decimal("15.0000"),
        )
    )
    await db.commit()
    return t1, t2, dish, ing


async def test_offline_sync_chain_idempotency_merge_conflict_and_hub_isolation(
    client: AsyncClient, db_session: AsyncSession
):
    tenant_a, branch_a1, branch_a2, tenant_b, branch_b1 = await seed_two_tenants(db_session)

    _, owner_a_headers = await create_user_with_token(
        db_session,
        full_name="Owner A",
        role=UserRole.OWNER,
        tenant_id=tenant_a.id,
        email="sync_owner_a@test.com",
    )
    waiter_a1, waiter_a1_headers = await create_user_with_token(
        db_session,
        full_name="Waiter A1",
        role=UserRole.WAITER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        pin="2222",
    )
    waiter_a1.offline_pin_verifier = compute_offline_pin_verifier(branch_a1.id, "2222")
    await db_session.commit()

    _, owner_b_headers = await create_user_with_token(
        db_session,
        full_name="Owner B",
        role=UserRole.OWNER,
        tenant_id=tenant_b.id,
        email="sync_owner_b@test.com",
    )

    t1, t2, dish, ing = await _seed_sync_branch_data(db_session, tenant_a.id, branch_a1.id)
    h_a1 = {**owner_a_headers, "X-Branch-Id": str(branch_a1.id)}

    # Open shift so synced payments attach cleanly
    await client.post("/api/v1/shifts/open", headers=h_a1, json={"opening_cash": "0"})

    # 5a. Register Hub token for Branch A1 and verify X-Hub-Token pull + strict isolation
    hub_reg = await client.post(
        "/api/v1/hubs/register",
        headers=h_a1,
        json={"hub_name": "Yangon Main Hub"},
    )
    assert hub_reg.status_code == 201
    hub_token = hub_reg.json()["hub_token"]
    hub_headers = {"X-Hub-Token": hub_token}

    # Cross-branch override with hub token must be rejected 403
    bad_hub = await client.get(
        "/api/v1/sync/pull",
        headers={**hub_headers, "X-Branch-Id": str(branch_a2.id)},
    )
    assert bad_hub.status_code == 403

    bad_cross_tenant = await client.get(
        "/api/v1/sync/pull",
        headers={**hub_headers, "X-Branch-Id": str(branch_b1.id)},
    )
    assert bad_cross_tenant.status_code == 403

    # Full Snapshot pull via X-Hub-Token
    pull1 = await client.get("/api/v1/sync/pull", headers=hub_headers)
    assert pull1.status_code == 200
    p1 = pull1.json()
    assert p1["full_snapshot"] is True
    assert len(p1["delta"]["menu_items"]) == 1
    assert len(p1["delta"]["dining_tables"]) == 2
    assert len(p1["delta"]["active_staff_pins"]) == 1
    pin_entry = p1["delta"]["active_staff_pins"][0]
    assert pin_entry["user_id"] == str(waiter_a1.id)
    assert pin_entry["offline_pin_verifier"] == compute_offline_pin_verifier(branch_a1.id, "2222")
    assert "2222" not in str(pin_entry)

    # Incremental delta pull returns empty catalog when nothing changed
    pull_delta = await client.get(
        f"/api/v1/sync/pull?since={p1['server_time']}",
        headers=hub_headers,
    )
    assert pull_delta.status_code == 200
    assert pull_delta.json()["full_snapshot"] is False
    assert pull_delta.json()["delta"]["menu_items"] == []

    # 1. Offline Chain in ONE batch: OPEN_SESSION -> CREATE_ORDER -> CREATE_BILL -> RECORD_PAYMENT
    sess_cu = str(uuid.uuid4())
    ord_cu = str(uuid.uuid4())
    bill_cu = str(uuid.uuid4())
    pay_cu = str(uuid.uuid4())
    t0 = datetime.now(UTC)

    m1, m2, m3, m4 = (str(uuid.uuid4()) for _ in range(4))
    batch_payload = {
        "device_id": "waiter-tab-01",
        "mutations": [
            # Deliberately send out of order; server must sort by device_created_at ascending
            {
                "mutation_id": m4,
                "entity_type": "PAYMENT",
                "action": "RECORD_PAYMENT",
                "client_uuid": pay_cu,
                "device_created_at": (t0 + timedelta(seconds=30)).isoformat(),
                "actor_user_id": str(waiter_a1.id),
                "payload": {
                    "bill_client_uuid": bill_cu,
                    "method": "CASH",
                    "amount": "9200.00",  # 2 * 4000 = 8000 + 10% SC (800) + 5% Tax (400)
                },
            },
            {
                "mutation_id": m2,
                "entity_type": "ORDER",
                "action": "CREATE_ORDER",
                "client_uuid": ord_cu,
                "device_created_at": (t0 + timedelta(seconds=10)).isoformat(),
                "actor_user_id": str(waiter_a1.id),
                "payload": {
                    "session_client_uuid": sess_cu,
                    "items": [
                        {
                            "menu_item_id": str(dish.id),
                            "quantity": 2,
                            "unit_price_snapshot": "4000.00",
                        }
                    ],
                },
            },
            {
                "mutation_id": m1,
                "entity_type": "SESSION",
                "action": "OPEN_SESSION",
                "client_uuid": sess_cu,
                "device_created_at": t0.isoformat(),
                "actor_user_id": str(waiter_a1.id),
                "payload": {"table_id": str(t1.id), "guest_count": 2},
            },
            {
                "mutation_id": m3,
                "entity_type": "BILL",
                "action": "CREATE_BILL",
                "client_uuid": bill_cu,
                "device_created_at": (t0 + timedelta(seconds=20)).isoformat(),
                "payload": {
                    "session_client_uuid": sess_cu,
                    "split_type": "FULL",
                    "discount_amount": "0.00",
                },
            },
        ],
    }

    push1 = await client.post("/api/v1/sync/push", headers=hub_headers, json=batch_payload)
    assert push1.status_code == 200
    r1 = push1.json()
    assert [x["status"] for x in r1["results"]] == ["APPLIED", "APPLIED", "APPLIED", "APPLIED"]
    assert [x["mutation_id"] for x in r1["results"]] == [m1, m2, m3, m4]

    # Verify inventory deducted: 1000g -> 800g Chicken (2x 100g)
    stock_row = await db_session.scalar(
        select(BranchStock).where(
            BranchStock.branch_id == branch_a1.id, BranchStock.ingredient_id == ing.id
        )
    )
    assert stock_row is not None and stock_row.on_hand_qty == Decimal("800.0000")

    # Verify session closed & table freed
    await db_session.refresh(t1)
    assert t1.status == TableStatus.AVAILABLE
    assert t1.active_session_id is None

    # 2. Replay EXACT same batch -> ALL DUPLICATE, zero extra orders/payments/stock deductions
    push_replay = await client.post("/api/v1/sync/push", headers=hub_headers, json=batch_payload)
    assert push_replay.status_code == 200
    assert [x["status"] for x in push_replay.json()["results"]] == [
        "DUPLICATE",
        "DUPLICATE",
        "DUPLICATE",
        "DUPLICATE",
    ]

    stock_after_replay = await db_session.scalar(
        select(BranchStock).where(
            BranchStock.branch_id == branch_a1.id, BranchStock.ingredient_id == ing.id
        )
    )
    assert stock_after_replay.on_hand_qty == Decimal("800.0000")
    order_count = await db_session.scalar(
        select(func.count(Order.id)).where(Order.tenant_id == tenant_a.id)
    )
    payment_count = await db_session.scalar(
        select(func.count(Payment.id)).where(Payment.tenant_id == tenant_a.id)
    )
    assert order_count == 1
    assert payment_count == 1

    # 3. Dual offline table open merges orders cleanly into existing OPEN session (MERGED)
    online_sess = (
        await client.post(
            "/api/v1/sessions/open",
            headers=h_a1,
            json={"table_id": str(t2.id), "guest_count": 2},
        )
    ).json()

    offline_sess_cu = str(uuid.uuid4())
    offline_ord_cu = str(uuid.uuid4())
    dish.is_available = False  # Also verify APPLIED_WITH_NOTICE when offline ordered unavailable dish!
    await db_session.commit()

    merge_batch = await client.post(
        "/api/v1/sync/push",
        headers=waiter_a1_headers,
        json={
            "device_id": "waiter-tab-02",
            "mutations": [
                {
                    "mutation_id": str(uuid.uuid4()),
                    "entity_type": "SESSION",
                    "action": "OPEN_SESSION",
                    "client_uuid": offline_sess_cu,
                    "device_created_at": datetime.now(UTC).isoformat(),
                    "payload": {"table_id": str(t2.id), "guest_count": 3},
                },
                {
                    "mutation_id": str(uuid.uuid4()),
                    "entity_type": "ORDER",
                    "action": "CREATE_ORDER",
                    "client_uuid": offline_ord_cu,
                    "device_created_at": (datetime.now(UTC) + timedelta(seconds=5)).isoformat(),
                    "payload": {
                        "session_client_uuid": offline_sess_cu,
                        "items": [
                            {
                                "menu_item_id": str(dish.id),
                                "quantity": 1,
                                "unit_price_snapshot": "3500.00",  # Old offline price honored!
                            }
                        ],
                    },
                },
            ],
        },
    )
    assert merge_batch.status_code == 200
    m_res = merge_batch.json()["results"]
    assert m_res[0]["status"] == "MERGED"
    assert m_res[0]["server_entity_id"] == online_sess["id"]
    assert m_res[1]["status"] == "APPLIED_WITH_NOTICE"

    # Confirm the merged order is inside online_sess and used 3500.00 snapshot
    sess_detail = (
        await client.get(f"/api/v1/sessions/{online_sess['id']}", headers=h_a1)
    ).json()
    assert len(sess_detail["orders"]) == 1
    assert Decimal(sess_detail["orders"][0]["items"][0]["unit_price_snapshot"]) == Decimal("3500.00")

    # 4. Offline payment on ALREADY PAID bill -> creates OPEN SyncConflict without failing healthy prior mutation
    paid_bill = await db_session.scalar(
        select(Bill).where(Bill.tenant_id == tenant_a.id, Bill.status == BillStatus.PAID)
    )
    assert paid_bill is not None

    healthy_sess_cu = str(uuid.uuid4())
    conflict_pay_cu = str(uuid.uuid4())
    mixed_batch = await client.post(
        "/api/v1/sync/push",
        headers=h_a1,
        json={
            "device_id": "cashier-tab-01",
            "mutations": [
                {
                    "mutation_id": str(uuid.uuid4()),
                    "entity_type": "SESSION",
                    "action": "OPEN_SESSION",
                    "client_uuid": healthy_sess_cu,
                    "device_created_at": datetime.now(UTC).isoformat(),
                    "payload": {"table_id": str(t1.id), "guest_count": 2},
                },
                {
                    "mutation_id": str(uuid.uuid4()),
                    "entity_type": "PAYMENT",
                    "action": "RECORD_PAYMENT",
                    "client_uuid": conflict_pay_cu,
                    "device_created_at": (datetime.now(UTC) + timedelta(seconds=2)).isoformat(),
                    "payload": {
                        "bill_id": str(paid_bill.id),
                        "method": "KBZPAY",
                        "amount": str(paid_bill.grand_total),
                        "reference_no": "KBZ-DUP-1",
                    },
                },
            ],
        },
    )
    assert mixed_batch.status_code == 200
    mx = mixed_batch.json()["results"]
    assert mx[0]["status"] == "APPLIED"
    assert mx[1]["status"] == "CONFLICT"
    conflict_id = mx[1]["conflict_id"]
    assert conflict_id is not None

    # Verify Tenant B cannot see or resolve Tenant A's conflict
    assert (
        await client.get(
            "/api/v1/sync/conflicts",
            headers={**owner_b_headers, "X-Branch-Id": str(branch_b1.id)},
        )
    ).json() == []
    assert (
        await client.post(
            f"/api/v1/sync/conflicts/{conflict_id}/resolve",
            headers=owner_b_headers,
            json={"resolution": "KEEP_SERVER"},
        )
    ).status_code == 404

    # Manager/Owner lists & resolves conflict cleanly
    conflicts_a1 = (
        await client.get("/api/v1/sync/conflicts?status=OPEN", headers=h_a1)
    ).json()
    assert len(conflicts_a1) == 1
    assert conflicts_a1[0]["conflict_code"] == "BILL_ALREADY_PAID"

    resolved = await client.post(
        f"/api/v1/sync/conflicts/{conflict_id}/resolve",
        headers=h_a1,
        json={"resolution": "KEEP_SERVER", "notes": "Verified duplicate customer receipt; refunded"},
    )
    assert resolved.status_code == 200
    assert resolved.json()["status"] == "RESOLVED_KEEP_SERVER"
    assert (await client.get("/api/v1/sync/conflicts?status=OPEN", headers=h_a1)).json() == []
