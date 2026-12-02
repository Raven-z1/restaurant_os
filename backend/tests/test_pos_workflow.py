from decimal import Decimal
import uuid

from fastapi.testclient import TestClient
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import create_access_token
from app.main import app
from app.models import (
    Category,
    DiningTable,
    FloorZone,
    MenuItem,
    MenuItemModifierGroup,
    ModifierGroup,
    ModifierOption,
    TableSession,
)
from app.models.enums import SessionStatus, Station, TableStatus, UserRole
from tests.conftest import create_user_with_token, seed_two_tenants


async def _setup_branch_pos_data(db: AsyncSession, tenant_id, branch_id):
    zone = FloorZone(
        tenant_id=tenant_id, branch_id=branch_id, name="Main Hall", sort_order=1
    )
    db.add(zone)
    await db.flush()

    t_a = DiningTable(
        tenant_id=tenant_id,
        branch_id=branch_id,
        floor_zone_id=zone.id,
        name="T-01",
        capacity=4,
        pos_x=0,
        pos_y=0,
        status=TableStatus.AVAILABLE,
    )
    t_b = DiningTable(
        tenant_id=tenant_id,
        branch_id=branch_id,
        floor_zone_id=zone.id,
        name="T-02",
        capacity=4,
        pos_x=1,
        pos_y=0,
        status=TableStatus.AVAILABLE,
    )
    t_c = DiningTable(
        tenant_id=tenant_id,
        branch_id=branch_id,
        floor_zone_id=zone.id,
        name="T-03",
        capacity=2,
        pos_x=2,
        pos_y=0,
        status=TableStatus.AVAILABLE,
    )
    db.add_all([t_a, t_b, t_c])

    cat = Category(
        tenant_id=tenant_id,
        name="Mains",
        sort_order=1,
        station=Station.KITCHEN,
        is_active=True,
    )
    db.add(cat)
    await db.flush()

    mod_grp = ModifierGroup(
        tenant_id=tenant_id, name="Add-ons", is_required=False, max_select=2
    )
    db.add(mod_grp)
    await db.flush()

    opt_egg = ModifierOption(
        tenant_id=tenant_id,
        modifier_group_id=mod_grp.id,
        name="Boiled Egg",
        price_delta=Decimal("1000.00"),
    )
    db.add(opt_egg)

    mohinga = MenuItem(
        tenant_id=tenant_id,
        category_id=cat.id,
        name="Mohinga",
        price=Decimal("4000.00"),
        is_available=True,
    )
    tea = MenuItem(
        tenant_id=tenant_id,
        category_id=cat.id,
        name="Myanmar Tea",
        price=Decimal("2000.00"),
        is_available=True,
    )
    db.add_all([mohinga, tea])
    await db.flush()

    db.add(
        MenuItemModifierGroup(
            tenant_id=tenant_id,
            menu_item_id=mohinga.id,
            modifier_group_id=mod_grp.id,
        )
    )
    await db.commit()
    return zone, t_a, t_b, t_c, mohinga, tea, opt_egg


async def test_full_pos_merge_split_mixed_payment_and_z_report(
    client: AsyncClient, db_session: AsyncSession
):
    tenant_a, branch_a1, _, tenant_b, branch_b1 = await seed_two_tenants(db_session)
    _, cashier_headers = await create_user_with_token(
        db_session,
        full_name="Cashier A",
        role=UserRole.CASHIER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        pin="1111",
    )
    _, owner_b_headers = await create_user_with_token(
        db_session,
        full_name="Owner B",
        role=UserRole.OWNER,
        tenant_id=tenant_b.id,
        email="ownerb@test.com",
    )

    _, t_a, t_b, _, mohinga, tea, opt_egg = await _setup_branch_pos_data(
        db_session, tenant_a.id, branch_a1.id
    )

    # 1. Open Cash Shift with 50,000 Ks
    open_shift_resp = await client.post(
        "/api/v1/shifts/open",
        headers=cashier_headers,
        json={"opening_cash": "50000.00"},
    )
    assert open_shift_resp.status_code == 201
    shift_id = open_shift_resp.json()["shift"]["id"]

    # 2. Open Table A and Table B
    sess_a_resp = await client.post(
        "/api/v1/sessions/open",
        headers=cashier_headers,
        json={"table_id": str(t_a.id), "guest_count": 2},
    )
    assert sess_a_resp.status_code == 201
    session_a_id = sess_a_resp.json()["id"]

    sess_b_resp = await client.post(
        "/api/v1/sessions/open",
        headers=cashier_headers,
        json={"table_id": str(t_b.id), "guest_count": 3},
    )
    assert sess_b_resp.status_code == 201
    session_b_id = sess_b_resp.json()["id"]

    # 3. Add order on Table A with client_uuid + verify idempotent replay returns 200
    order_client_uuid = str(uuid.uuid4())
    order_a_payload = {
        "session_id": session_a_id,
        "client_uuid": order_client_uuid,
        "items": [
            {
                "menu_item_id": str(mohinga.id),
                "quantity": 2,
                "notes": "No coriander",
                "modifier_option_ids": [str(opt_egg.id)],
            },
            {
                "menu_item_id": str(tea.id),
                "quantity": 1,
                "notes": "Wrong item to void",
            },
        ],
    }
    order_a_resp = await client.post(
        "/api/v1/orders", headers=cashier_headers, json=order_a_payload
    )
    assert order_a_resp.status_code == 201
    order_a_id = order_a_resp.json()["id"]

    replay_order_resp = await client.post(
        "/api/v1/orders", headers=cashier_headers, json=order_a_payload
    )
    assert replay_order_resp.status_code == 200
    assert replay_order_resp.json()["id"] == order_a_id

    # Void the mistaken tea item on Order A (immutable audit trail)
    tea_item_id = next(
        i["id"]
        for i in order_a_resp.json()["items"]
        if i["menu_item_id"] == str(tea.id)
    )
    void_resp = await client.post(
        f"/api/v1/orders/items/{tea_item_id}/void",
        headers=cashier_headers,
        json={"void_reason": "Guest changed mind"},
    )
    assert void_resp.status_code == 200
    assert void_resp.json()["status"] == "VOIDED"
    assert void_resp.json()["void_reason"] == "Guest changed mind"
    assert void_resp.json()["voided_at"] is not None

    # Add order on Table B (2x Myanmar Tea = 4,000.00)
    order_b_resp = await client.post(
        "/api/v1/orders",
        headers=cashier_headers,
        json={
            "session_id": session_b_id,
            "items": [{"menu_item_id": str(tea.id), "quantity": 2}],
        },
    )
    assert order_b_resp.status_code == 201

    # 4. Merge Table B into Table A
    merge_resp = await client.post(
        "/api/v1/sessions/merge",
        headers=cashier_headers,
        json={"target_table_id": str(t_a.id), "source_table_id": str(t_b.id)},
    )
    assert merge_resp.status_code == 200
    merged = merge_resp.json()
    assert merged["id"] == session_a_id
    assert merged["guest_count"] == 5
    assert len(merged["tables"]) == 2
    assert len(merged["orders"]) == 2
    # 2 * (4000 + 1000) + 2 * 2000 = 14000.00 (voided tea excluded)
    assert Decimal(merged["items_subtotal"]) == Decimal("14000.00")

    old_b_session = await db_session.scalar(
        select(TableSession).where(TableSession.id == uuid.UUID(session_b_id))
    )
    assert old_b_session is not None
    assert old_b_session.status == SessionStatus.MERGED

    # Cross-tenant isolation check on merged session
    cross_sess = await client.get(
        f"/api/v1/sessions/{session_a_id}",
        headers={**owner_b_headers, "X-Branch-Id": str(branch_b1.id)},
    )
    assert cross_sess.status_code == 404

    # 5. Split Bill BY_ITEM into Bill 1 (2x Mohinga+Egg = 10,000 subtotal + 10% SC + 5% Tax = 11,500)
    mohinga_item_id = next(
        i["id"]
        for o in merged["orders"]
        for i in o["items"]
        if i["menu_item_id"] == str(mohinga.id)
    )
    tea_b_item_id = next(
        i["id"]
        for o in merged["orders"]
        for i in o["items"]
        if i["menu_item_id"] == str(tea.id) and i["status"] != "VOIDED"
    )

    bill1_resp = await client.post(
        "/api/v1/bills/generate",
        headers=cashier_headers,
        json={
            "session_id": session_a_id,
            "split_type": "BY_ITEM",
            "selected_items": [{"order_item_id": mohinga_item_id}],
        },
    )
    assert bill1_resp.status_code == 201
    bill1 = bill1_resp.json()[0]
    assert Decimal(bill1["subtotal"]) == Decimal("10000.00")
    assert Decimal(bill1["service_charge"]) == Decimal("1000.00")
    assert Decimal(bill1["tax_amount"]) == Decimal("500.00")
    assert Decimal(bill1["grand_total"]) == Decimal("11500.00")

    # Bill 2 covers remaining 2x Tea (4,000 subtotal + 400 SC + 200 Tax = 4,600)
    bill2_resp = await client.post(
        "/api/v1/bills/generate",
        headers=cashier_headers,
        json={
            "session_id": session_a_id,
            "split_type": "BY_ITEM",
            "selected_items": [{"order_item_id": tea_b_item_id}],
        },
    )
    assert bill2_resp.status_code == 201
    bill2 = bill2_resp.json()[0]
    assert Decimal(bill2["grand_total"]) == Decimal("4600.00")

    # 6. Pay Bill 1 with Mixed Payments: 5,000 Cash + 6,500 KBZPay (with client_uuid idempotency)
    pay1_uuid = str(uuid.uuid4())
    cash_pay_payload = {
        "bill_id": bill1["id"],
        "method": "CASH",
        "amount": "5000.00",
        "client_uuid": pay1_uuid,
    }
    pay1_resp = await client.post(
        "/api/v1/payments", headers=cashier_headers, json=cash_pay_payload
    )
    assert pay1_resp.status_code == 201
    assert pay1_resp.json()["bill"]["status"] == "PARTIALLY_PAID"
    assert pay1_resp.json()["session_closed"] is False

    # Idempotent replay returns HTTP 200 and does NOT double-credit!
    pay1_replay = await client.post(
        "/api/v1/payments", headers=cashier_headers, json=cash_pay_payload
    )
    assert pay1_replay.status_code == 200
    assert pay1_replay.json()["payment"]["id"] == pay1_resp.json()["payment"]["id"]
    assert Decimal(pay1_replay.json()["bill"]["paid_total"]) == Decimal("5000.00")

    pay2_resp = await client.post(
        "/api/v1/payments",
        headers=cashier_headers,
        json={
            "bill_id": bill1["id"],
            "method": "KBZPAY",
            "amount": "6500.00",
            "reference_no": "KBZ-884210",
            "client_uuid": str(uuid.uuid4()),
        },
    )
    assert pay2_resp.status_code == 201
    assert pay2_resp.json()["bill"]["status"] == "PAID"
    # Session stays OPEN because Bill 2 is still UNPAID
    assert pay2_resp.json()["session_closed"] is False

    # 7. Pay Bill 2 with Cash (4,600.00) -> auto-closes session & releases BOTH tables!
    pay3_resp = await client.post(
        "/api/v1/payments",
        headers=cashier_headers,
        json={
            "bill_id": bill2["id"],
            "method": "CASH",
            "amount": "4600.00",
        },
    )
    assert pay3_resp.status_code == 201
    assert pay3_resp.json()["bill"]["status"] == "PAID"
    assert pay3_resp.json()["session_closed"] is True

    tables_after = (await client.get("/api/v1/floor/tables", headers=cashier_headers)).json()
    for tbl in tables_after:
        assert tbl["status"] == "AVAILABLE"
        assert tbl["active_session_id"] is None

    # 8. Close Shift and verify Z-Report math:
    # Opening cash = 50,000.00
    # Cash sales = 5,000.00 + 4,600.00 = 9,600.00 -> Expected cash = 59,600.00
    # Counted cash = 59,500.00 -> Variance = -100.00
    # KBZPay = 6,500.00, Voided items = 1
    close_resp = await client.post(
        f"/api/v1/shifts/{shift_id}/close",
        headers=cashier_headers,
        json={"counted_cash": "59500.00"},
    )
    assert close_resp.status_code == 200
    z_report = close_resp.json()
    assert Decimal(z_report["shift"]["expected_cash"]) == Decimal("59600.00")
    assert Decimal(z_report["shift"]["variance"]) == Decimal("-100.00")
    assert Decimal(z_report["cash_sales"]) == Decimal("9600.00")
    assert Decimal(z_report["kbzpay_sales"]) == Decimal("6500.00")
    assert Decimal(z_report["total_sales"]) == Decimal("16100.00")
    assert z_report["voided_item_count"] == 1


async def test_transfer_even_split_and_websocket(
    client: AsyncClient, db_session: AsyncSession
):
    tenant_a, branch_a1, _, tenant_b, _ = await seed_two_tenants(db_session)
    cashier_a, cashier_headers = await create_user_with_token(
        db_session,
        full_name="Cashier A",
        role=UserRole.CASHIER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        pin="1111",
    )
    owner_b, _ = await create_user_with_token(
        db_session,
        full_name="Owner B",
        role=UserRole.OWNER,
        tenant_id=tenant_b.id,
        email="ownerb2@test.com",
    )

    _, t_a, t_b, _, mohinga, _, _ = await _setup_branch_pos_data(
        db_session, tenant_a.id, branch_a1.id
    )

    # Open Table A and transfer to Table B
    sess = (
        await client.post(
            "/api/v1/sessions/open",
            headers=cashier_headers,
            json={"table_id": str(t_a.id), "guest_count": 3},
        )
    ).json()
    transfer = await client.post(
        "/api/v1/sessions/transfer",
        headers=cashier_headers,
        json={"from_table_id": str(t_a.id), "to_table_id": str(t_b.id)},
    )
    assert transfer.status_code == 200
    assert [t["id"] for t in transfer.json()["tables"]] == [str(t_b.id)]

    # Order 1x Mohinga (4,000.00) and split EVENLY by 3 guests (with 0% SC and 0% tax -> 1333.33, 1333.33, 1333.34)
    await client.post(
        "/api/v1/orders",
        headers=cashier_headers,
        json={
            "session_id": sess["id"],
            "items": [{"menu_item_id": str(mohinga.id), "quantity": 1}],
        },
    )
    even_bills = (
        await client.post(
            "/api/v1/bills/generate",
            headers=cashier_headers,
            json={
                "session_id": sess["id"],
                "split_type": "EVENLY",
                "split_count": 3,
                "service_charge_rate": "0.00",
                "tax_rate": "0.00",
            },
        )
    ).json()
    assert len(even_bills) == 3
    totals = [Decimal(b["grand_total"]) for b in even_bills]
    assert sum(totals) == Decimal("4000.00")
    assert totals == [Decimal("1333.33"), Decimal("1333.33"), Decimal("1333.34")]

    # WebSocket branch isolation & real-time broadcast check
    cashier_token = create_access_token(
        user_id=cashier_a.id,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        role=UserRole.CASHIER.value,
    )
    other_token = create_access_token(
        user_id=owner_b.id,
        tenant_id=tenant_b.id,
        branch_id=None,
        role=UserRole.OWNER.value,
    )

    from app.db.session import get_db
    from sqlalchemy.ext.asyncio import async_sessionmaker
    from tests.conftest import TEST_DATABASE_URL
    from sqlalchemy.ext.asyncio import create_async_engine
    from sqlalchemy.pool import NullPool

    sync_engine = create_async_engine(TEST_DATABASE_URL, poolclass=NullPool)
    sync_factory = async_sessionmaker(bind=sync_engine, class_=AsyncSession, expire_on_commit=False)

    async def override_db():
        async with sync_factory() as s:
            yield s

    app.dependency_overrides[get_db] = override_db
    try:
        with TestClient(app) as sync_client:
            with sync_client.websocket_connect(
                f"/api/v1/ws/branches/{branch_a1.id}?token={cashier_token}"
            ) as ws:
                hello = ws.receive_json()
                assert hello["event"] == "ws.connected"
                ws.send_text("ping")
                assert ws.receive_text() == "pong"

                # Trigger request-bill event and assert broadcast reaches subscribed WS
                req_bill = sync_client.post(
                    f"/api/v1/sessions/{sess['id']}/request-bill",
                    headers=cashier_headers,
                )
                assert req_bill.status_code == 200
                ws_msg = ws.receive_json()
                assert ws_msg["event"] == "table.updated"
                assert ws_msg["data"]["status"] == "BILL_REQUESTED"

            # Cross-tenant WS rejected
            try:
                with sync_client.websocket_connect(
                    f"/api/v1/ws/branches/{branch_a1.id}?token={other_token}"
                ) as _:
                    assert False, "Cross-tenant WS should not succeed"
            except Exception:
                pass
    finally:
        app.dependency_overrides.clear()
        await sync_engine.dispose()
