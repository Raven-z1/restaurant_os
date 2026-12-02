from decimal import Decimal
import uuid

from fastapi.testclient import TestClient
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from app.core.security import create_access_token
from app.db.session import get_db
from app.main import app
from app.models import Category, DiningTable, FloorZone, MenuItem, TableSession
from app.models.enums import Station, TableStatus, UserRole
from tests.conftest import TEST_DATABASE_URL, create_user_with_token, seed_two_tenants


async def _seed_kds_menu_and_table(db: AsyncSession, tenant_id, branch_id):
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

    cat_kitchen = Category(
        tenant_id=tenant_id, name="Burmese Kitchen", sort_order=1, station=Station.KITCHEN
    )
    cat_bar = Category(
        tenant_id=tenant_id, name="Beverage Bar", sort_order=2, station=Station.BAR
    )
    db.add_all([cat_kitchen, cat_bar])
    await db.flush()

    mohinga = MenuItem(
        tenant_id=tenant_id,
        category_id=cat_kitchen.id,
        name="Mohinga (မုန့်ဟင်းခါး)",
        price=Decimal("4500.00"),
        is_available=True,
    )
    latte = MenuItem(
        tenant_id=tenant_id,
        category_id=cat_bar.id,
        name="Yangon Iced Latte",
        price=Decimal("4200.00"),
        is_available=True,
    )
    db.add_all([mohinga, latte])
    await db.commit()
    return table, mohinga, latte


async def test_printers_print_jobs_and_tenant_isolation(
    client: AsyncClient, db_session: AsyncSession
):
    tenant_a, branch_a1, _, tenant_b, branch_b1 = await seed_two_tenants(db_session)
    _, owner_a_headers = await create_user_with_token(
        db_session,
        full_name="Owner A",
        role=UserRole.OWNER,
        tenant_id=tenant_a.id,
        email="owner_p_a@test.com",
    )
    _, owner_b_headers = await create_user_with_token(
        db_session,
        full_name="Owner B",
        role=UserRole.OWNER,
        tenant_id=tenant_b.id,
        email="owner_p_b@test.com",
    )
    _, waiter_a_headers = await create_user_with_token(
        db_session,
        full_name="Waiter A",
        role=UserRole.WAITER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        pin="2222",
    )

    headers_a = {**owner_a_headers, "X-Branch-Id": str(branch_a1.id)}
    headers_b = {**owner_b_headers, "X-Branch-Id": str(branch_b1.id)}

    # Missing ip_address for LAN_TCP rejected
    bad_lan = await client.post(
        "/api/v1/printers",
        headers=headers_a,
        json={
            "name": "Bad LAN",
            "connection_type": "LAN_TCP",
            "paper_width_mm": 80,
            "role": "KITCHEN",
        },
    )
    assert bad_lan.status_code == 422

    # Waiter cannot create printer
    waiter_create = await client.post(
        "/api/v1/printers",
        headers=waiter_a_headers,
        json={
            "name": "Waiter Printer",
            "connection_type": "LAN_TCP",
            "ip_address": "192.168.1.50",
            "paper_width_mm": 80,
            "role": "KITCHEN",
        },
    )
    assert waiter_create.status_code == 403

    # Create LAN and BT printers for Tenant A
    lan_resp = await client.post(
        "/api/v1/printers",
        headers=headers_a,
        json={
            "name": "Kitchen LAN 80mm",
            "connection_type": "LAN_TCP",
            "ip_address": "192.168.1.201",
            "tcp_port": 9100,
            "paper_width_mm": 80,
            "role": "KITCHEN",
            "auto_cut": True,
        },
    )
    assert lan_resp.status_code == 201
    printer_a_id = lan_resp.json()["id"]

    bt_resp = await client.post(
        "/api/v1/printers",
        headers=headers_a,
        json={
            "name": "Cashier BT 58mm",
            "connection_type": "BLUETOOTH_SPP",
            "bt_mac_address": "00:11:22:33:44:55",
            "bt_device_name": "XP-58IIH",
            "paper_width_mm": 58,
            "role": "RECEIPT",
            "open_cash_drawer": True,
        },
    )
    assert bt_resp.status_code == 201

    # Tenant B cannot see, update, delete, or log print jobs against Tenant A printer
    assert (await client.get("/api/v1/printers", headers=headers_b)).json() == []
    assert (
        await client.patch(
            f"/api/v1/printers/{printer_a_id}",
            headers=headers_b,
            json={"name": "Hijacked"},
        )
    ).status_code == 404
    assert (
        await client.delete(f"/api/v1/printers/{printer_a_id}", headers=headers_b)
    ).status_code == 404
    assert (
        await client.post(
            "/api/v1/print-jobs",
            headers=headers_b,
            json={
                "printer_id": printer_a_id,
                "job_type": "KOT",
                "reference_id": str(uuid.uuid4()),
                "status": "FAILED",
            },
        )
    ).status_code == 404

    # Tenant A logs FAILED print job and retries -> SENT
    job_resp = await client.post(
        "/api/v1/print-jobs",
        headers=waiter_a_headers,
        json={
            "printer_id": printer_a_id,
            "job_type": "KOT",
            "reference_id": str(uuid.uuid4()),
            "status": "FAILED",
            "error_message": "TCP timeout",
        },
    )
    assert job_resp.status_code == 201
    job_id = job_resp.json()["id"]

    retry_resp = await client.patch(
        f"/api/v1/print-jobs/{job_id}",
        headers=waiter_a_headers,
        json={"status": "SENT", "error_message": None},
    )
    assert retry_resp.status_code == 200
    assert retry_resp.json()["status"] == "SENT"
    assert retry_resp.json()["attempts"] == 2


async def test_kds_station_filtering_bump_recall_and_ws_events(
    client: AsyncClient, db_session: AsyncSession
):
    tenant_a, branch_a1, _, tenant_b, branch_b1 = await seed_two_tenants(db_session)
    _, waiter_headers = await create_user_with_token(
        db_session,
        full_name="Ko Min Khant",
        role=UserRole.WAITER,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        pin="2222",
    )
    kitchen_user, kitchen_headers = await create_user_with_token(
        db_session,
        full_name="Ko Sai Kitchen",
        role=UserRole.KITCHEN,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        pin="3333",
    )
    _, owner_b_headers = await create_user_with_token(
        db_session,
        full_name="Owner B",
        role=UserRole.OWNER,
        tenant_id=tenant_b.id,
        email="owner_kds_b@test.com",
    )

    table, mohinga, latte = await _seed_kds_menu_and_table(
        db_session, tenant_a.id, branch_a1.id
    )

    # Open session and place order with 1 KITCHEN + 1 BAR item
    sess = (
        await client.post(
            "/api/v1/sessions/open",
            headers=waiter_headers,
            json={"table_id": str(table.id), "guest_count": 2},
        )
    ).json()

    order = (
        await client.post(
            "/api/v1/orders",
            headers=waiter_headers,
            json={
                "session_id": sess["id"],
                "client_uuid": str(uuid.uuid4()),
                "items": [
                    {"menu_item_id": str(mohinga.id), "quantity": 2, "notes": "အစပ်လျော့"},
                    {"menu_item_id": str(latte.id), "quantity": 1, "notes": "Less ice"},
                ],
            },
        )
    ).json()
    order_id = order["id"]
    kitchen_item_id = next(
        i["id"] for i in order["items"] if i["menu_item_id"] == str(mohinga.id)
    )
    bar_item_id = next(
        i["id"] for i in order["items"] if i["menu_item_id"] == str(latte.id)
    )

    # Waiter cannot access KDS board
    assert (await client.get("/api/v1/kds/orders", headers=waiter_headers)).status_code == 403

    # Station filter KITCHEN returns only Mohinga; BAR returns only Latte
    k_tickets = (
        await client.get(
            "/api/v1/kds/orders", params={"station": "KITCHEN"}, headers=kitchen_headers
        )
    ).json()
    assert len(k_tickets) == 1
    assert len(k_tickets[0]["items"]) == 1
    assert k_tickets[0]["items"][0]["id"] == kitchen_item_id
    assert k_tickets[0]["table_names"] == ["T-01"]

    b_tickets = (
        await client.get(
            "/api/v1/kds/orders", params={"station": "BAR"}, headers=kitchen_headers
        )
    ).json()
    assert len(b_tickets) == 1
    assert len(b_tickets[0]["items"]) == 1
    assert b_tickets[0]["items"][0]["id"] == bar_item_id

    # Toggle Kitchen item status PENDING -> PREPARING -> READY
    prep = await client.patch(
        f"/api/v1/kds/items/{kitchen_item_id}/status",
        headers=kitchen_headers,
        json={"status": "PREPARING"},
    )
    assert prep.status_code == 200
    assert prep.json()["status"] == "PREPARING"

    ready = await client.patch(
        f"/api/v1/kds/items/{kitchen_item_id}/status",
        headers=kitchen_headers,
        json={"status": "READY"},
    )
    assert ready.status_code == 200
    assert ready.json()["status"] == "READY"

    # Bump only KITCHEN station -> BAR ticket remains active while KITCHEN moves to history
    bump = await client.patch(
        f"/api/v1/kds/orders/{order_id}/bump",
        params={"station": "KITCHEN"},
        headers=kitchen_headers,
    )
    assert bump.status_code == 200
    assert bump.json()["items"][0]["status"] == "SERVED"

    k_active_after_bump = (
        await client.get(
            "/api/v1/kds/orders", params={"station": "KITCHEN"}, headers=kitchen_headers
        )
    ).json()
    assert k_active_after_bump == []

    b_still_active = (
        await client.get(
            "/api/v1/kds/orders", params={"station": "BAR"}, headers=kitchen_headers
        )
    ).json()
    assert len(b_still_active) == 1

    k_history = (
        await client.get(
            "/api/v1/kds/orders",
            params={"station": "KITCHEN", "include_bumped": "true"},
            headers=kitchen_headers,
        )
    ).json()
    assert len(k_history) == 1
    assert k_history[0]["order_id"] == order_id

    # Recall restores ticket to active KITCHEN board
    recall = await client.patch(
        f"/api/v1/kds/orders/{order_id}/recall",
        params={"station": "KITCHEN"},
        headers=kitchen_headers,
    )
    assert recall.status_code == 200
    assert recall.json()["items"][0]["status"] == "PREPARING"

    k_recalled = (
        await client.get(
            "/api/v1/kds/orders", params={"station": "KITCHEN"}, headers=kitchen_headers
        )
    ).json()
    assert len(k_recalled) == 1

    # Tenant B cannot bump or see Tenant A KDS orders
    assert (
        await client.patch(
            f"/api/v1/kds/orders/{order_id}/bump",
            headers={**owner_b_headers, "X-Branch-Id": str(branch_b1.id)},
        )
    ).status_code == 404

    # WebSocket broadcasts kds.ticket_created, kds.item_voided (via PATCH /order-items/{id}/void), and kds.ticket_bumped
    k_token = create_access_token(
        user_id=kitchen_user.id,
        tenant_id=tenant_a.id,
        branch_id=branch_a1.id,
        role=UserRole.KITCHEN.value,
    )
    sync_engine = create_async_engine(TEST_DATABASE_URL, poolclass=NullPool)
    sync_factory = async_sessionmaker(
        bind=sync_engine, class_=AsyncSession, expire_on_commit=False
    )

    async def override_db():
        async with sync_factory() as s:
            yield s

    app.dependency_overrides[get_db] = override_db
    try:
        with TestClient(app) as sync_client:
            with sync_client.websocket_connect(
                f"/api/v1/ws/branches/{branch_a1.id}?token={k_token}"
            ) as ws:
                assert ws.receive_json()["event"] == "ws.connected"

                order2 = sync_client.post(
                    "/api/v1/orders",
                    headers=waiter_headers,
                    json={
                        "session_id": sess["id"],
                        "client_uuid": str(uuid.uuid4()),
                        "items": [{"menu_item_id": str(mohinga.id), "quantity": 1}],
                    },
                )
                assert order2.status_code == 201
                e1 = ws.receive_json()
                e2 = ws.receive_json()
                assert {e1["event"], e2["event"]} == {"order.created", "kds.ticket_created"}
                kds_evt = e1 if e1["event"] == "kds.ticket_created" else e2
                assert "KITCHEN" in kds_evt["data"]["items_by_station"]

                item2_id = order2.json()["items"][0]["id"]
                void_res = sync_client.patch(
                    f"/api/v1/order-items/{item2_id}/void",
                    headers=waiter_headers,
                    json={"void_reason": "Guest cancelled"},
                )
                assert void_res.status_code == 200
                v1 = ws.receive_json()
                v2 = ws.receive_json()
                assert {v1["event"], v2["event"]} == {
                    "order_item.status_changed",
                    "kds.item_voided",
                }
                void_evt = v1 if v1["event"] == "kds.item_voided" else v2
                assert void_evt["data"]["void_reason"] == "Guest cancelled"

                bump_ws = sync_client.patch(
                    f"/api/v1/kds/orders/{order_id}/bump",
                    headers=kitchen_headers,
                )
                assert bump_ws.status_code == 200
                b_evt = ws.receive_json()
                assert b_evt["event"] == "kds.ticket_bumped"
    finally:
        app.dependency_overrides.clear()
        await sync_engine.dispose()
