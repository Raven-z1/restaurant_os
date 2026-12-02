import asyncio
from datetime import UTC, datetime
import json
from typing import Any

import httpx

from app.config import HubSettings
from app.db import HubDatabase


def _rewrite_payload_ids(
    payload: dict[str, Any], id_map: dict[str, str]
) -> dict[str, Any]:
    if not id_map:
        return payload
    nxt = dict(payload)
    for key in (
        "session_id",
        "session_client_uuid",
        "bill_id",
        "bill_client_uuid",
        "order_item_id",
        "client_item_uuid",
    ):
        val = nxt.get(key)
        if isinstance(val, str) and val in id_map:
            if key == "session_client_uuid":
                nxt["session_id"] = id_map[val]
            elif key == "bill_client_uuid":
                nxt["bill_id"] = id_map[val]
            elif key == "client_item_uuid":
                nxt["order_item_id"] = id_map[val]
            else:
                nxt[key] = id_map[val]
    if isinstance(nxt.get("selected_items"), list):
        updated_sel = []
        for entry in nxt["selected_items"]:
            if isinstance(entry, dict) and entry.get("order_item_id") in id_map:
                copy_entry = dict(entry)
                copy_entry["order_item_id"] = id_map[copy_entry["order_item_id"]]
                updated_sel.append(copy_entry)
            else:
                updated_sel.append(entry)
        nxt["selected_items"] = updated_sel
    return nxt


class UpstreamSyncWorker:
    """Periodically pushes hub_outbox mutations to Cloud SaaS and pulls delta snapshots."""

    def __init__(self, db: HubDatabase, settings: HubSettings) -> None:
        self.db = db
        self.settings = settings
        self._lock: asyncio.Lock | None = None
        self._lock_loop: asyncio.AbstractEventLoop | None = None
        self._stop_event: asyncio.Event | None = None
        self._task: asyncio.Task[None] | None = None

    def _get_lock(self) -> asyncio.Lock:
        loop = asyncio.get_running_loop()
        if self._lock is None or self._lock_loop is not loop:
            self._lock = asyncio.Lock()
            self._lock_loop = loop
        return self._lock

    def start(self) -> None:
        if self._task is None:
            self._stop_event = asyncio.Event()
            self._task = asyncio.create_task(self._run_loop())

    async def stop(self) -> None:
        if self._stop_event is not None:
            self._stop_event.set()
        if self._task is not None:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None

    async def _run_loop(self) -> None:
        stop_event = self._stop_event or asyncio.Event()
        while not stop_event.is_set():
            if self.settings.HUB_TOKEN:
                await self.sync_once()
            try:
                await asyncio.wait_for(
                    stop_event.wait(), timeout=self.settings.SYNC_INTERVAL_SECONDS
                )
            except TimeoutError:
                continue

    async def sync_once(self) -> dict[str, Any]:
        """Execute one push + pull sync cycle against Cloud SaaS."""
        if not self.settings.HUB_TOKEN:
            return {"cloud_connected": False, "reason": "HUB_TOKEN not configured"}

        async with self._get_lock():
            base_url = self.settings.CLOUD_BASE_URL.rstrip("/")
            headers = {"X-Hub-Token": self.settings.HUB_TOKEN}
            accumulated_id_map: dict[str, str] = {}
            pushed_count = 0

            try:
                async with httpx.AsyncClient(timeout=10.0) as client:
                    # 1. Push pending hub_outbox FIFO in batches of 25
                    while True:
                        batch = self.db.list_outbox(limit=25)
                        if not batch:
                            break
                        rewritten = [
                            {
                                "mutation_id": m["mutation_id"],
                                "entity_type": m["entity_type"],
                                "action": m["action"],
                                "client_uuid": m["client_uuid"],
                                "payload": _rewrite_payload_ids(
                                    m["payload"], accumulated_id_map
                                ),
                                "device_created_at": m["device_created_at"],
                                "actor_user_id": m["actor_user_id"],
                            }
                            for m in batch
                        ]
                        resp = await client.post(
                            f"{base_url}/api/v1/sync/push",
                            headers=headers,
                            json={
                                "device_id": self.settings.DEVICE_ID,
                                "mutations": rewritten,
                            },
                        )
                        if resp.status_code >= 500:
                            raise httpx.HTTPStatusError(
                                f"Cloud HTTP {resp.status_code}",
                                request=resp.request,
                                response=resp,
                            )
                        resp.raise_for_status()
                        push_data = resp.json()
                        batch_id_map: dict[str, str] = push_data.get("id_map") or {}
                        accumulated_id_map.update(batch_id_map)

                        with self.db.tx() as conn:
                            for res in push_data.get("results", []):
                                status = res.get("status")
                                mut_id = res["mutation_id"]
                                if status in (
                                    "APPLIED",
                                    "DUPLICATE",
                                    "MERGED",
                                    "APPLIED_WITH_NOTICE",
                                    "CONFLICT",
                                ):
                                    conn.execute(
                                        "DELETE FROM hub_outbox WHERE mutation_id = ?",
                                        (mut_id,),
                                    )
                                    pushed_count += 1
                                else:
                                    conn.execute(
                                        "UPDATE hub_outbox SET status = 'FAILED', attempts = attempts + 1, last_error = ? WHERE mutation_id = ?",
                                        (res.get("resolution_note") or "Push failed", mut_id),
                                    )

                            if batch_id_map:
                                self._apply_id_map_locally(conn, batch_id_map)

                    # 2. Pull delta once outbox drains cleanly
                    since = self.db.get_state("last_pull_cursor")
                    params = {"since": since} if since else {}
                    pull_resp = await client.get(
                        f"{base_url}/api/v1/sync/pull",
                        headers=headers,
                        params=params,
                    )
                    if pull_resp.status_code >= 500:
                        raise httpx.HTTPStatusError(
                            f"Cloud HTTP {pull_resp.status_code}",
                            request=pull_resp.request,
                            response=pull_resp,
                        )
                    pull_resp.raise_for_status()
                    pull_data = pull_resp.json()

                    with self.db.tx() as conn:
                        self._persist_pull_delta(conn, pull_data)
                        server_time = pull_data.get(
                            "server_time", datetime.now(UTC).isoformat()
                        )
                        self.db.set_state(conn, "last_pull_cursor", server_time)
                        self.db.set_state(conn, "last_synced_at", server_time)
                        self.db.set_state(conn, "cloud_connected", "true")

                return {
                    "cloud_connected": True,
                    "pushed_count": pushed_count,
                    "pending_upstream_count": self.db.get_pending_outbox_count(),
                    "last_synced_at": self.db.get_state("last_synced_at"),
                }
            except Exception as exc:
                with self.db.tx() as conn:
                    self.db.set_state(conn, "cloud_connected", "false")
                return {
                    "cloud_connected": False,
                    "error": str(exc),
                    "pending_upstream_count": self.db.get_pending_outbox_count(),
                    "last_synced_at": self.db.get_state("last_synced_at"),
                }

    def _apply_id_map_locally(self, conn: Any, id_map: dict[str, str]) -> None:
        # Update remaining outbox item payloads cleanly
        rows = conn.execute("SELECT mutation_id, payload FROM hub_outbox").fetchall()
        for r in rows:
            patched = _rewrite_payload_ids(json.loads(r["payload"]), id_map)
            conn.execute(
                "UPDATE hub_outbox SET payload = ? WHERE mutation_id = ?",
                (json.dumps(patched), r["mutation_id"]),
            )
        # Update local session & order references where server issued canonical UUIDs
        for local_cu, srv_id in id_map.items():
            conn.execute(
                "UPDATE dining_tables SET active_session_id = ? WHERE active_session_id = ?",
                (srv_id, local_cu),
            )
            conn.execute(
                "UPDATE local_orders SET session_id = ? WHERE session_id = ?",
                (srv_id, local_cu),
            )
            conn.execute(
                "UPDATE local_bills SET session_id = ? WHERE session_id = ?",
                (srv_id, local_cu),
            )

    def _persist_pull_delta(self, conn: Any, pull_data: dict[str, Any]) -> None:
        delta = pull_data.get("delta") or {}
        full_snapshot = bool(pull_data.get("full_snapshot", False))

        # Capture tenant_id & branch_id metadata cleanly
        for collection in ("floor_zones", "dining_tables", "printers", "open_sessions"):
            items = delta.get(collection) or []
            if items:
                self.db.set_state(conn, "tenant_id", items[0]["tenant_id"])
                self.db.set_state(conn, "branch_id", items[0]["branch_id"])
                break
        if not self.db.get_state("tenant_id"):
            for c in delta.get("categories") or []:
                self.db.set_state(conn, "tenant_id", c["tenant_id"])
                break

        for cat in delta.get("categories") or []:
            conn.execute(
                "INSERT OR REPLACE INTO categories (id, sort_order, data) VALUES (?, ?, ?)",
                (cat["id"], int(cat.get("sort_order", 0)), json.dumps(cat)),
            )

        for grp in delta.get("modifier_groups") or []:
            conn.execute(
                "INSERT OR REPLACE INTO modifier_groups (id, data) VALUES (?, ?)",
                (grp["id"], json.dumps(grp)),
            )

        for opt in delta.get("modifier_options") or []:
            conn.execute(
                "INSERT OR REPLACE INTO modifier_options (id, data) VALUES (?, ?)",
                (opt["id"], json.dumps(opt)),
            )

        for mi in delta.get("menu_items") or []:
            conn.execute(
                "INSERT OR REPLACE INTO menu_items (id, name, data) VALUES (?, ?, ?)",
                (mi["id"], mi["name"], json.dumps(mi)),
            )

        for zone in delta.get("floor_zones") or []:
            conn.execute(
                "INSERT OR REPLACE INTO floor_zones (id, sort_order, data) VALUES (?, ?, ?)",
                (zone["id"], int(zone.get("sort_order", 0)), json.dumps(zone)),
            )

        for tbl in delta.get("dining_tables") or []:
            conn.execute(
                "INSERT OR REPLACE INTO dining_tables (id, floor_zone_id, name, status, active_session_id, data) VALUES (?, ?, ?, ?, ?, ?)",
                (
                    tbl["id"],
                    tbl["floor_zone_id"],
                    tbl["name"],
                    tbl["status"],
                    tbl.get("active_session_id"),
                    json.dumps(tbl),
                ),
            )

        for printer in delta.get("printers") or []:
            conn.execute(
                "INSERT OR REPLACE INTO printers (id, data) VALUES (?, ?)",
                (printer["id"], json.dumps(printer)),
            )

        if delta.get("active_staff_pins"):
            if full_snapshot:
                conn.execute("DELETE FROM staff_pins")
            for p in delta["active_staff_pins"]:
                conn.execute(
                    "INSERT OR REPLACE INTO staff_pins (user_id, full_name, role, offline_pin_verifier) VALUES (?, ?, ?, ?)",
                    (p["user_id"], p["full_name"], p["role"], p["offline_pin_verifier"]),
                )

        if full_snapshot:
            conn.execute("DELETE FROM local_sessions")
            conn.execute("DELETE FROM local_orders")
            conn.execute("DELETE FROM local_order_items")
            conn.execute("DELETE FROM local_bills")
            conn.execute("DELETE FROM local_payments")

        for sess in delta.get("open_sessions") or []:
            conn.execute(
                "INSERT OR REPLACE INTO local_sessions (id, client_uuid, tenant_id, branch_id, status, guest_count, opened_by, opened_at, closed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    sess["id"],
                    sess.get("client_uuid"),
                    sess["tenant_id"],
                    sess["branch_id"],
                    sess["status"],
                    int(sess.get("guest_count", 2)),
                    sess["opened_by"],
                    sess["opened_at"],
                    sess.get("closed_at"),
                ),
            )
            for order in sess.get("orders") or []:
                self._upsert_order(conn, order)
            for bill in sess.get("bills") or []:
                self._upsert_bill(conn, bill)

        for order in delta.get("open_orders") or []:
            self._upsert_order(conn, order)

    def _upsert_order(self, conn: Any, order: dict[str, Any]) -> None:
        conn.execute(
            "INSERT OR REPLACE INTO local_orders (id, client_uuid, tenant_id, branch_id, session_id, order_number, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (
                order["id"],
                order.get("client_uuid"),
                order["tenant_id"],
                order["branch_id"],
                order["session_id"],
                order["order_number"],
                order["created_by"],
                order["created_at"],
            ),
        )
        rank = {"PENDING": 0, "PREPARING": 1, "READY": 2, "SERVED": 3, "VOIDED": 4}
        for oi in order.get("items") or []:
            existing = conn.execute(
                "SELECT status FROM local_order_items WHERE id = ?", (oi["id"],)
            ).fetchone()
            incoming_status = oi["status"]
            if existing and rank.get(existing["status"], 0) > rank.get(incoming_status, 0):
                incoming_status = existing["status"]
            conn.execute(
                "INSERT OR REPLACE INTO local_order_items (id, order_id, menu_item_id, item_name_snapshot, unit_price_snapshot, quantity, notes, status, void_reason, voided_by, voided_at, created_at, modifiers_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    oi["id"],
                    order["id"],
                    oi["menu_item_id"],
                    oi["item_name_snapshot"],
                    str(oi["unit_price_snapshot"]),
                    int(oi["quantity"]),
                    oi.get("notes"),
                    incoming_status,
                    oi.get("void_reason"),
                    oi.get("voided_by"),
                    oi.get("voided_at"),
                    oi["created_at"],
                    json.dumps(oi.get("modifiers") or []),
                ),
            )

    def _upsert_bill(self, conn: Any, bill: dict[str, Any]) -> None:
        conn.execute(
            "INSERT OR REPLACE INTO local_bills (id, client_uuid, tenant_id, branch_id, session_id, bill_number, subtotal, discount_amount, service_charge, tax_amount, grand_total, status, split_type, created_at, paid_at, items_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                bill["id"],
                bill.get("client_uuid"),
                bill["tenant_id"],
                bill["branch_id"],
                bill["session_id"],
                bill["bill_number"],
                str(bill["subtotal"]),
                str(bill["discount_amount"]),
                str(bill["service_charge"]),
                str(bill["tax_amount"]),
                str(bill["grand_total"]),
                bill["status"],
                bill["split_type"],
                bill["created_at"],
                bill.get("paid_at"),
                json.dumps(bill.get("items") or []),
            ),
        )
        for pay in bill.get("payments") or []:
            conn.execute(
                "INSERT OR REPLACE INTO local_payments (id, bill_id, client_uuid, tenant_id, branch_id, method, amount, reference_no, received_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    pay["id"],
                    bill["id"],
                    pay.get("client_uuid"),
                    pay["tenant_id"],
                    pay["branch_id"],
                    pay["method"],
                    str(pay["amount"]),
                    pay.get("reference_no"),
                    pay["received_by"],
                    pay["created_at"],
                ),
            )
