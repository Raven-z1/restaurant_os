import asyncio
from decimal import Decimal
import json
import os
from pathlib import Path
import subprocess
import tempfile
import time
import uuid

import httpx
import websockets


CLOUD_PORT = 8009
HUB_PORT = 8089
CLOUD_BASE = f"http://127.0.0.1:{CLOUD_PORT}"
HUB_BASE = f"http://127.0.0.1:{HUB_PORT}"

REPO_ROOT = Path("/home/phyo_thiha1001/restaurantos")
BACKEND_DIR = REPO_ROOT / "backend"
HUB_DIR = REPO_ROOT / "local-hub"
PYTHON_BIN = str(BACKEND_DIR / ".venv/bin/python")
TEST_DB_URL = (
    "postgresql+asyncpg://restaurantos:restaurantos_dev_pw@localhost:5432/restaurantos_test"
)


def _start_cloud(env: dict[str, str]) -> subprocess.Popen:
    proc = subprocess.Popen(
        [
            PYTHON_BIN,
            "-m",
            "uvicorn",
            "app.main:app",
            "--host",
            "127.0.0.1",
            "--port",
            str(CLOUD_PORT),
        ],
        cwd=str(BACKEND_DIR),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
    )
    _wait_health(CLOUD_BASE)
    return proc


def _wait_health(base_url: str, timeout: float = 15.0) -> dict:
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            r = httpx.get(f"{base_url}/health", timeout=1.5)
            if r.status_code == 200:
                return r.json()
        except Exception:
            pass
        time.sleep(0.25)
    raise RuntimeError(f"Server at {base_url} did not become healthy in time")


async def run_integration_test() -> None:
    cloud_env = os.environ.copy()
    cloud_env["DATABASE_URL"] = TEST_DB_URL

    # Reset & migrate restaurantos_test DB + seed Golden Lotus demo tenant
    subprocess.run(
        [
            PYTHON_BIN,
            "-c",
            (
                "import asyncio, sqlalchemy as sa\n"
                "from sqlalchemy.ext.asyncio import create_async_engine\n"
                "async def reset():\n"
                "    eng = create_async_engine('" + TEST_DB_URL + "')\n"
                "    async with eng.begin() as conn:\n"
                "        await conn.execute(sa.text('DROP SCHEMA public CASCADE'))\n"
                "        await conn.execute(sa.text('CREATE SCHEMA public'))\n"
                "    await eng.dispose()\n"
                "asyncio.run(reset())\n"
            ),
        ],
        cwd=str(BACKEND_DIR),
        env=cloud_env,
        check=True,
    )
    subprocess.run(
        [str(BACKEND_DIR / ".venv/bin/alembic"), "upgrade", "head"],
        cwd=str(BACKEND_DIR),
        env=cloud_env,
        check=True,
    )
    subprocess.run(
        [PYTHON_BIN, "-m", "app.scripts.seed"],
        cwd=str(BACKEND_DIR),
        env=cloud_env,
        check=True,
    )

    tmp_dir = tempfile.TemporaryDirectory()
    hub_db_path = os.path.join(tmp_dir.name, "hub_test.db")

    cloud_proc: subprocess.Popen | None = None
    hub_proc: subprocess.Popen | None = None

    try:
        # 1. Start Cloud Backend & register Hub Token
        cloud_proc = _start_cloud(cloud_env)

        async with httpx.AsyncClient(timeout=10.0) as client:
            login_resp = await client.post(
                f"{CLOUD_BASE}/api/v1/auth/login",
                json={"email": "owner@goldenlotus.mm", "password": "Owner@1234"},
            )
            assert login_resp.status_code == 200
            owner_tok = login_resp.json()["access_token"]
            owner_hdrs = {"Authorization": f"Bearer {owner_tok}"}

            branches = (
                await client.get(f"{CLOUD_BASE}/api/v1/branches", headers=owner_hdrs)
            ).json()
            ygn_branch = next(b for b in branches if b["code"] == "YGN-01")
            h_ygn = {**owner_hdrs, "X-Branch-Id": ygn_branch["id"]}

            # Record baseline Cloud order count & chicken stock before Hub outage test
            baseline_orders = (
                await client.get(f"{CLOUD_BASE}/api/v1/orders", headers=h_ygn)
            ).json()
            baseline_stock = (
                await client.get(f"{CLOUD_BASE}/api/v1/inventory/stock", headers=h_ygn)
            ).json()
            chk_before = next(
                Decimal(s["on_hand_qty"])
                for s in baseline_stock
                if s["ingredient_name"] == "Chicken Breast"
            )

            hub_reg = await client.post(
                f"{CLOUD_BASE}/api/v1/hubs/register",
                headers=h_ygn,
                json={"hub_name": "E2E Branch Hub"},
            )
            assert hub_reg.status_code == 201
            hub_token = hub_reg.json()["hub_token"]

        # 2. Boot Local LAN Sync Hub
        hub_env = os.environ.copy()
        hub_env["CLOUD_BASE_URL"] = CLOUD_BASE
        hub_env["HUB_TOKEN"] = hub_token
        hub_env["DB_PATH"] = hub_db_path
        hub_env["SYNC_INTERVAL_SECONDS"] = "60"

        hub_proc = subprocess.Popen(
            [
                PYTHON_BIN,
                "-m",
                "uvicorn",
                "app.main:app",
                "--host",
                "127.0.0.1",
                "--port",
                str(HUB_PORT),
            ],
            cwd=str(HUB_DIR),
            env=hub_env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        _wait_health(HUB_BASE)

        # 3. Initial Hub Pull from Cloud
        async with httpx.AsyncClient(timeout=10.0) as client:
            sync_init = await client.post(f"{HUB_BASE}/api/v1/sync/trigger")
            assert sync_init.status_code == 200
            assert sync_init.json()["cloud_connected"] is True

            h_health = (await client.get(f"{HUB_BASE}/health")).json()
            assert h_health["cloud_connected"] is True
            assert h_health["pending_upstream_count"] == 0

            # Verify Waiter PIN login works directly against Local Hub SQLite
            pin_login = await client.post(
                f"{HUB_BASE}/api/v1/auth/pin-login",
                json={"branch_id": ygn_branch["id"], "pin": "2222"},
            )
            assert pin_login.status_code == 200
            waiter_tok = pin_login.json()["access_token"]
            waiter_hdrs = {
                "Authorization": f"Bearer {waiter_tok}",
                "X-Branch-Id": ygn_branch["id"],
            }

            zones = (await client.get(f"{HUB_BASE}/api/v1/floor/zones")).json()
            avail_table = next(
                t for z in zones for t in z["tables"] if t["status"] == "AVAILABLE"
            )
            items = (await client.get(f"{HUB_BASE}/api/v1/menu/items")).json()
            shan = next(m for m in items if "Shan Noodles" in m["name"])

        # 4. Disconnect Cloud Backend (Full ISP outage simulation!)
        cloud_proc.terminate()
        cloud_proc.wait(timeout=5)
        cloud_proc = None

        async with httpx.AsyncClient(timeout=10.0) as client:
            probe_offline = await client.post(f"{HUB_BASE}/api/v1/sync/trigger")
            assert probe_offline.status_code == 200
            assert probe_offline.json()["cloud_connected"] is False

        # 5. Connect 2 LAN clients (Waiter & KDS WebSockets) to Local Hub while Cloud is DOWN!
        ws_url = f"ws://127.0.0.1:{HUB_PORT}/api/v1/ws/branches/{ygn_branch['id']}?token={waiter_tok}"
        async with websockets.connect(ws_url) as ws_waiter, websockets.connect(
            ws_url
        ) as ws_kds:
            conn1 = json.loads(await asyncio.wait_for(ws_waiter.recv(), timeout=3.0))
            conn2 = json.loads(await asyncio.wait_for(ws_kds.recv(), timeout=3.0))
            assert conn1["event"] == "ws.connected"
            assert conn2["event"] == "ws.connected"

            async with httpx.AsyncClient(timeout=10.0) as client:
                # Open Table on Local Hub
                sess = (
                    await client.post(
                        f"{HUB_BASE}/api/v1/sessions/open",
                        headers=waiter_hdrs,
                        json={
                            "table_id": avail_table["id"],
                            "guest_count": 3,
                            "client_uuid": str(uuid.uuid4()),
                        },
                    )
                ).json()
                ev_kds_tbl = json.loads(await asyncio.wait_for(ws_kds.recv(), timeout=3.0))
                assert ev_kds_tbl["event"] == "table.updated"
                await ws_waiter.recv()

                # Place Order (1x Shan Noodles => consumes 133.3333g Chicken Breast on Cloud later)
                order_cu = str(uuid.uuid4())
                order_resp = (
                    await client.post(
                        f"{HUB_BASE}/api/v1/orders",
                        headers=waiter_hdrs,
                        json={
                            "session_id": sess["id"],
                            "client_uuid": order_cu,
                            "items": [{"menu_item_id": shan["id"], "quantity": 1}],
                        },
                    )
                ).json()

                # Both WS clients see order.created & kds.ticket_created
                kds_evs = [
                    json.loads(await asyncio.wait_for(ws_kds.recv(), timeout=3.0))["event"],
                    json.loads(await asyncio.wait_for(ws_kds.recv(), timeout=3.0))["event"],
                ]
                assert "order.created" in kds_evs
                assert "kds.ticket_created" in kds_evs
                await ws_waiter.recv()
                await ws_waiter.recv()

                # KDS Client fetches active tickets and Bumps ticket locally!
                kds_tickets = (await client.get(f"{HUB_BASE}/api/v1/kds/orders")).json()
                assert any(t["order_id"] == order_resp["id"] for t in kds_tickets)

                bump_resp = await client.patch(
                    f"{HUB_BASE}/api/v1/kds/orders/{order_resp['id']}/bump"
                )
                assert bump_resp.status_code == 200
                ev_waiter_bump = json.loads(
                    await asyncio.wait_for(ws_waiter.recv(), timeout=3.0)
                )
                assert ev_waiter_bump["event"] == "kds.ticket_bumped"
                await ws_kds.recv()

                # Generate Bill & Pay Cash on Local Hub while still offline from Cloud!
                bill = (
                    await client.post(
                        f"{HUB_BASE}/api/v1/bills/generate",
                        headers=waiter_hdrs,
                        json={"session_id": sess["id"], "split_type": "FULL"},
                    )
                ).json()[0]
                pay = (
                    await client.post(
                        f"{HUB_BASE}/api/v1/payments",
                        headers=waiter_hdrs,
                        json={
                            "bill_id": bill["id"],
                            "method": "CASH",
                            "amount": bill["grand_total"],
                            "client_uuid": str(uuid.uuid4()),
                        },
                    )
                ).json()
                assert pay["session_closed"] is True

                # Confirm 4 mutations queued in hub_outbox while Cloud is down
                h_mid = (await client.get(f"{HUB_BASE}/health")).json()
                assert h_mid["cloud_connected"] is False
                assert h_mid["pending_upstream_count"] == 4

        # 6. Restart Cloud Backend and verify upstream_worker drains hub_outbox cleanly!
        cloud_proc = _start_cloud(cloud_env)

        async with httpx.AsyncClient(timeout=10.0) as client:
            sync_recover = await client.post(f"{HUB_BASE}/api/v1/sync/trigger")
            assert sync_recover.status_code == 200
            rec_data = sync_recover.json()
            assert rec_data["cloud_connected"] is True
            assert rec_data["pushed_count"] == 4
            assert rec_data["pending_upstream_count"] == 0

            # Verify Cloud PostgreSQL received order + payment + Phase 3 BOM stock deduction!
            cloud_orders = (
                await client.get(f"{CLOUD_BASE}/api/v1/orders", headers=h_ygn)
            ).json()
            assert len(cloud_orders) == len(baseline_orders) + 1
            assert any(o["client_uuid"] == order_cu for o in cloud_orders)

            stock_after = (
                await client.get(f"{CLOUD_BASE}/api/v1/inventory/stock", headers=h_ygn)
            ).json()
            chk_after = next(
                Decimal(s["on_hand_qty"])
                for s in stock_after
                if s["ingredient_name"] == "Chicken Breast"
            )
            assert chk_after < chk_before

            print(
                json.dumps(
                    {
                        "local_hub_integration": "PASSED",
                        "hub_pushed_count": rec_data["pushed_count"],
                        "cloud_orders_after": len(cloud_orders),
                        "chicken_before": str(chk_before),
                        "chicken_after": str(chk_after),
                    },
                    indent=2,
                )
            )
    finally:
        if hub_proc is not None:
            hub_proc.terminate()
            hub_proc.wait(timeout=5)
        if cloud_proc is not None:
            cloud_proc.terminate()
            cloud_proc.wait(timeout=5)
        tmp_dir.cleanup()


if __name__ == "__main__":
    asyncio.run(run_integration_test())
