import base64
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import json
import socket
from typing import Any
import uuid

from fastapi import FastAPI, Header, HTTPException, Query, Response, status
from fastapi.middleware.cors import CORSMiddleware
import jwt
from pydantic import BaseModel, Field

from app.config import settings
from app.db import HubDatabase
from app.upstream_worker import UpstreamSyncWorker
from app.ws import hub_ws_manager, ws_router


def _q2(val: Decimal) -> Decimal:
    return val.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)


db = HubDatabase(settings.DB_PATH)
worker = UpstreamSyncWorker(db, settings)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    worker.start()
    try:
        yield
    finally:
        await worker.stop()
        db.close()


app = FastAPI(title="RestaurantOS Local LAN Sync Hub", version="1.0.0", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.ALLOW_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(ws_router)


class PrintTcpRequest(BaseModel):
    ip: str
    port: int = 9100
    data_base64: str
    timeout_ms: int = 3500


class CheckTcpRequest(BaseModel):
    ip: str
    port: int = 9100


def _actor_from_auth(authorization: str | None) -> tuple[str, str]:
    if authorization and authorization.lower().startswith("bearer "):
        tok = authorization.split(" ", 1)[1].strip()
        try:
            claims = jwt.decode(
                tok,
                settings.JWT_SECRET_KEY,
                algorithms=[settings.JWT_ALGORITHM],
                options={"verify_exp": False},
            )
            return str(claims["sub"]), str(claims.get("role", "WAITER"))
        except jwt.PyJWTError:
            pass
    with db.tx() as conn:
        row = conn.execute("SELECT user_id, role FROM staff_pins LIMIT 1").fetchone()
    if row:
        return str(row["user_id"]), str(row["role"])
    return "00000000-0000-0000-0000-000000000001", "MANAGER"


def _require_tenant_branch() -> tuple[str, str]:
    tid = db.get_state("tenant_id")
    bid = db.get_state("branch_id")
    if not tid or not bid:
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail="Local hub has not pulled branch catalog from cloud yet",
        )
    return tid, bid


def _next_seq(conn: Any, key: str) -> int:
    row = conn.execute("SELECT value FROM hub_state WHERE key = ?", (key,)).fetchone()
    nxt = (int(row["value"]) if row else 0) + 1
    db.set_state(conn, key, str(nxt))
    return nxt


def _load_session_detail_dict(conn: Any, session_id: str) -> dict[str, Any]:
    sess = conn.execute("SELECT * FROM local_sessions WHERE id = ?", (session_id,)).fetchone()
    if not sess:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Session not found")

    tables_rows = conn.execute(
        "SELECT data FROM dining_tables WHERE active_session_id = ? ORDER BY name ASC",
        (session_id,),
    ).fetchall()
    tables = [json.loads(r["data"]) for r in tables_rows]

    order_rows = conn.execute(
        "SELECT * FROM local_orders WHERE session_id = ? ORDER BY created_at ASC",
        (session_id,),
    ).fetchall()
    orders: list[dict[str, Any]] = []
    items_subtotal = Decimal("0.00")

    for o in order_rows:
        oi_rows = conn.execute(
            "SELECT * FROM local_order_items WHERE order_id = ? ORDER BY created_at ASC",
            (o["id"],),
        ).fetchall()
        oi_list = []
        for oi in oi_rows:
            mods = json.loads(oi["modifiers_json"])
            mod_sum = sum((Decimal(str(m["price_delta_snapshot"])) for m in mods), Decimal("0.00"))
            unit_total = Decimal(str(oi["unit_price_snapshot"])) + mod_sum
            if oi["status"] != "VOIDED":
                items_subtotal += unit_total * int(oi["quantity"])
            oi_list.append(
                {
                    "id": oi["id"],
                    "order_id": oi["order_id"],
                    "menu_item_id": oi["menu_item_id"],
                    "item_name_snapshot": oi["item_name_snapshot"],
                    "unit_price_snapshot": oi["unit_price_snapshot"],
                    "quantity": oi["quantity"],
                    "notes": oi["notes"],
                    "status": oi["status"],
                    "void_reason": oi["void_reason"],
                    "voided_by": oi["voided_by"],
                    "voided_at": oi["voided_at"],
                    "cogs_unit_snapshot": "0.00",
                    "cogs_total_snapshot": "0.00",
                    "inventory_deducted": False,
                    "created_at": oi["created_at"],
                    "modifiers": mods,
                }
            )
        orders.append(
            {
                "id": o["id"],
                "tenant_id": o["tenant_id"],
                "branch_id": o["branch_id"],
                "session_id": o["session_id"],
                "client_uuid": o["client_uuid"],
                "order_number": o["order_number"],
                "created_by": o["created_by"],
                "created_at": o["created_at"],
                "items": oi_list,
            }
        )

    bill_rows = conn.execute(
        "SELECT * FROM local_bills WHERE session_id = ? ORDER BY created_at ASC",
        (session_id,),
    ).fetchall()
    bills: list[dict[str, Any]] = []
    billed_subtotal = Decimal("0.00")

    for b in bill_rows:
        pay_rows = conn.execute(
            "SELECT * FROM local_payments WHERE bill_id = ? ORDER BY created_at ASC",
            (b["id"],),
        ).fetchall()
        payments = [dict(p) for p in pay_rows]
        paid_total = _q2(sum((Decimal(str(p["amount"])) for p in payments), Decimal("0.00")))
        grand = Decimal(str(b["grand_total"]))
        balance_due = max(Decimal("0.00"), _q2(grand - paid_total))
        if b["status"] != "VOIDED":
            billed_subtotal += Decimal(str(b["subtotal"]))
        bills.append(
            {
                "id": b["id"],
                "tenant_id": b["tenant_id"],
                "branch_id": b["branch_id"],
                "session_id": b["session_id"],
                "client_uuid": b["client_uuid"],
                "bill_number": b["bill_number"],
                "subtotal": b["subtotal"],
                "discount_amount": b["discount_amount"],
                "service_charge": b["service_charge"],
                "tax_amount": b["tax_amount"],
                "grand_total": b["grand_total"],
                "paid_total": f"{paid_total:.2f}",
                "balance_due": f"{balance_due:.2f}",
                "status": b["status"],
                "split_type": b["split_type"],
                "created_at": b["created_at"],
                "paid_at": b["paid_at"],
                "items": json.loads(b["items_json"]),
                "payments": payments,
            }
        )

    unbilled = max(Decimal("0.00"), _q2(items_subtotal - billed_subtotal))
    return {
        "id": sess["id"],
        "tenant_id": sess["tenant_id"],
        "branch_id": sess["branch_id"],
        "client_uuid": sess["client_uuid"],
        "status": sess["status"],
        "guest_count": sess["guest_count"],
        "opened_by": sess["opened_by"],
        "opened_at": sess["opened_at"],
        "closed_at": sess["closed_at"],
        "tables": tables,
        "orders": orders,
        "bills": bills,
        "items_subtotal": f"{_q2(items_subtotal):.2f}",
        "unbilled_subtotal": f"{unbilled:.2f}",
    }


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "status": "ok",
        "hub_mode": True,
        "cloud_connected": db.get_state("cloud_connected") == "true",
        "pending_upstream_count": db.get_pending_outbox_count(),
        "last_synced_at": db.get_state("last_synced_at"),
    }


@app.post("/api/v1/sync/trigger")
async def trigger_upstream_sync() -> dict[str, Any]:
    return await worker.sync_once()


@app.post("/print-tcp")
async def print_tcp_proxy(payload: PrintTcpRequest) -> dict[str, Any]:
    try:
        raw_bytes = base64.b64decode(payload.data_base64, validate=True)
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Invalid Base64 ESC/POS payload: {exc}") from exc
    timeout_sec = max(0.5, payload.timeout_ms / 1000.0)
    try:
        with socket.create_connection((payload.ip.strip(), payload.port), timeout=timeout_sec) as sock:
            sock.settimeout(timeout_sec)
            sock.sendall(raw_bytes)
    except OSError as exc:
        raise HTTPException(status_code=502, detail=f"Printer unreachable: {exc}") from exc
    return {"ok": True, "bytes_sent": len(raw_bytes)}


@app.post("/check-tcp")
async def check_tcp_proxy(payload: CheckTcpRequest) -> dict[str, bool]:
    try:
        with socket.create_connection((payload.ip.strip(), payload.port), timeout=2.0):
            return {"online": True}
    except OSError:
        return {"online": False}


@app.get("/api/v1/auth/branches")
async def list_public_branches() -> list[dict[str, Any]]:
    tid = db.get_state("tenant_id")
    bid = db.get_state("branch_id")
    if not tid or not bid:
        return []
    return [{"id": bid, "name": db.get_state("branch_name") or "Local Branch", "code": "HUB-01"}]


@app.post("/api/v1/auth/pin-login")
async def pin_login(payload: dict[str, Any]) -> dict[str, Any]:
    tid, bid = _require_tenant_branch()
    branch_id = str(payload.get("branch_id") or bid)
    pin = str(payload.get("pin") or "")
    digest = hashlib.sha256(f"{branch_id}:{pin}".encode("utf-8")).hexdigest()

    with db.tx() as conn:
        user = conn.execute(
            "SELECT * FROM staff_pins WHERE offline_pin_verifier = ?",
            (digest,),
        ).fetchone()
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid PIN on Hub")

    now = datetime.now(UTC)
    token = jwt.encode(
        {
            "sub": user["user_id"],
            "tenant_id": tid,
            "branch_id": branch_id,
            "role": user["role"],
            "iat": int(now.timestamp()),
            "exp": int((now + timedelta(hours=12)).timestamp()),
        },
        settings.JWT_SECRET_KEY,
        algorithm=settings.JWT_ALGORITHM,
    )
    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {
            "id": user["user_id"],
            "tenant_id": tid,
            "branch_id": branch_id,
            "full_name": user["full_name"],
            "email": None,
            "role": user["role"],
            "is_active": True,
            "created_at": now.isoformat(),
        },
        "tenant_name": db.get_state("tenant_name") or "Local Branch Hub",
        "tenant_slug": db.get_state("tenant_slug") or "local-hub",
        "currency": db.get_state("currency") or "MMK",
        "tax_rate_default": db.get_state("tax_rate_default") or "5.00",
        "service_charge_default": db.get_state("service_charge_default") or "10.00",
    }


@app.get("/api/v1/branches")
async def list_branches() -> list[dict[str, Any]]:
    tid = db.get_state("tenant_id")
    bid = db.get_state("branch_id")
    if not tid or not bid:
        return []
    return [
        {
            "id": bid,
            "tenant_id": tid,
            "name": db.get_state("branch_name") or "Local Branch",
            "code": "HUB-01",
            "address": None,
            "phone": None,
            "is_active": True,
            "created_at": datetime.now(UTC).isoformat(),
        }
    ]


@app.get("/api/v1/menu/categories")
async def list_categories() -> list[dict[str, Any]]:
    with db.tx() as conn:
        rows = conn.execute("SELECT data FROM categories ORDER BY sort_order ASC").fetchall()
    return [json.loads(r["data"]) for r in rows]


@app.get("/api/v1/menu/items")
async def list_menu_items() -> list[dict[str, Any]]:
    with db.tx() as conn:
        rows = conn.execute("SELECT data FROM menu_items ORDER BY name ASC").fetchall()
    return [json.loads(r["data"]) for r in rows]


@app.get("/api/v1/printers")
async def list_printers() -> list[dict[str, Any]]:
    with db.tx() as conn:
        rows = conn.execute("SELECT data FROM printers").fetchall()
    return [json.loads(r["data"]) for r in rows]


@app.get("/api/v1/print-jobs")
async def list_print_jobs() -> list[dict[str, Any]]:
    return []


@app.post("/api/v1/print-jobs", status_code=201)
async def create_print_job(payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": str(uuid.uuid4()),
        "tenant_id": db.get_state("tenant_id") or "",
        "branch_id": db.get_state("branch_id") or "",
        "printer_id": payload.get("printer_id"),
        "job_type": payload.get("job_type", "RECEIPT"),
        "reference_id": payload.get("reference_id"),
        "status": payload.get("status", "SENT"),
        "error_message": payload.get("error_message"),
        "attempts": payload.get("attempts", 1),
        "created_by": "00000000-0000-0000-0000-000000000001",
        "created_at": datetime.now(UTC).isoformat(),
    }


@app.patch("/api/v1/print-jobs/{job_id}")
async def update_print_job(job_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    return {"id": job_id, **payload}


@app.get("/api/v1/floor/zones")
async def list_floor_zones() -> list[dict[str, Any]]:
    with db.tx() as conn:
        zones = conn.execute("SELECT data FROM floor_zones ORDER BY sort_order ASC").fetchall()
        tbls = conn.execute("SELECT data FROM dining_tables ORDER BY name ASC").fetchall()
        zone_list = [json.loads(z["data"]) for z in zones]
        table_list = [json.loads(t["data"]) for t in tbls]
        for z in zone_list:
            z_tables = []
            for t in table_list:
                if t["floor_zone_id"] == z["id"]:
                    if t.get("active_session_id"):
                        try:
                            s_det = _load_session_detail_dict(conn, t["active_session_id"])
                            t["session_summary"] = {
                                "id": s_det["id"],
                                "status": s_det["status"],
                                "guest_count": s_det["guest_count"],
                                "opened_at": s_det["opened_at"],
                                "running_total": s_det["items_subtotal"],
                            }
                        except HTTPException:
                            pass
                    z_tables.append(t)
            z["tables"] = z_tables
    return zone_list


@app.post("/api/v1/sessions/open", status_code=201)
async def open_session(
    payload: dict[str, Any],
    response: Response,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    tid, bid = _require_tenant_branch()
    actor_id, _ = _actor_from_auth(authorization)
    client_uuid = str(payload.get("client_uuid") or uuid.uuid4())
    table_id = str(payload["table_id"])
    guest_count = int(payload.get("guest_count", 2))
    now_iso = datetime.now(UTC).isoformat()

    with db.tx() as conn:
        existing = conn.execute(
            "SELECT id FROM local_sessions WHERE client_uuid = ?", (client_uuid,)
        ).fetchone()
        if existing:
            response.status_code = 200
            return _load_session_detail_dict(conn, str(existing["id"]))

        tbl_row = conn.execute("SELECT * FROM dining_tables WHERE id = ?", (table_id,)).fetchone()
        if not tbl_row:
            raise HTTPException(status_code=404, detail="Table not found")
        if tbl_row["active_session_id"]:
            raise HTTPException(status_code=409, detail="Table already occupied")

        sess_id = client_uuid
        conn.execute(
            "INSERT INTO local_sessions (id, client_uuid, tenant_id, branch_id, status, guest_count, opened_by, opened_at) VALUES (?, ?, ?, ?, 'OPEN', ?, ?, ?)",
            (sess_id, client_uuid, tid, bid, guest_count, actor_id, now_iso),
        )
        tbl_data = json.loads(tbl_row["data"])
        tbl_data["status"] = "OCCUPIED"
        tbl_data["active_session_id"] = sess_id
        conn.execute(
            "UPDATE dining_tables SET status = 'OCCUPIED', active_session_id = ?, data = ? WHERE id = ?",
            (sess_id, json.dumps(tbl_data), table_id),
        )
        conn.execute(
            "INSERT INTO hub_outbox (mutation_id, entity_type, action, client_uuid, payload, device_created_at, actor_user_id) VALUES (?, 'SESSION', 'OPEN_SESSION', ?, ?, ?, ?)",
            (
                str(uuid.uuid4()),
                client_uuid,
                json.dumps({"table_id": table_id, "guest_count": guest_count}),
                now_iso,
                actor_id,
            ),
        )
        detail = _load_session_detail_dict(conn, sess_id)

    await hub_ws_manager.broadcast(
        bid,
        "table.updated",
        {"table_id": table_id, "status": "OCCUPIED", "active_session_id": detail["id"]},
    )
    return detail


@app.get("/api/v1/sessions/{session_id}")
async def get_session(session_id: str) -> dict[str, Any]:
    with db.tx() as conn:
        return _load_session_detail_dict(conn, session_id)


@app.post("/api/v1/sessions/{session_id}/request-bill")
async def request_bill(session_id: str) -> dict[str, Any]:
    _, bid = _require_tenant_branch()
    with db.tx() as conn:
        rows = conn.execute(
            "SELECT id, data FROM dining_tables WHERE active_session_id = ?", (session_id,)
        ).fetchall()
        for r in rows:
            t = json.loads(r["data"])
            t["status"] = "BILL_REQUESTED"
            conn.execute(
                "UPDATE dining_tables SET status = 'BILL_REQUESTED', data = ? WHERE id = ?",
                (json.dumps(t), r["id"]),
            )
        detail = _load_session_detail_dict(conn, session_id)
    await hub_ws_manager.broadcast(
        bid, "table.updated", {"session_id": session_id, "status": "BILL_REQUESTED"}
    )
    return detail


@app.post("/api/v1/orders", status_code=201)
async def create_order(
    payload: dict[str, Any],
    response: Response,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    tid, bid = _require_tenant_branch()
    actor_id, _ = _actor_from_auth(authorization)
    session_id = str(payload["session_id"])
    client_uuid = str(payload.get("client_uuid") or uuid.uuid4())
    now_iso = datetime.now(UTC).isoformat()

    with db.tx() as conn:
        existing = conn.execute(
            "SELECT id FROM local_orders WHERE client_uuid = ?", (client_uuid,)
        ).fetchone()
        if existing:
            response.status_code = 200
            detail = _load_session_detail_dict(conn, session_id)
            return next(o for o in detail["orders"] if o["id"] == existing["id"])

        sess = conn.execute("SELECT * FROM local_sessions WHERE id = ?", (session_id,)).fetchone()
        if not sess or sess["status"] != "OPEN":
            raise HTTPException(status_code=409, detail="Open table session not found")

        seq = _next_seq(conn, "hub_order_seq")
        order_id = client_uuid
        order_num = f"HUB-{seq:04d}"
        conn.execute(
            "INSERT INTO local_orders (id, client_uuid, tenant_id, branch_id, session_id, order_number, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            (order_id, client_uuid, tid, bid, session_id, order_num, actor_id, now_iso),
        )

        # Build modifier lookup
        opt_rows = conn.execute("SELECT id, data FROM modifier_options").fetchall()
        opt_map = {r["id"]: json.loads(r["data"]) for r in opt_rows}
        if not opt_map:
            for g in conn.execute("SELECT data FROM modifier_groups").fetchall():
                for opt in json.loads(g["data"]).get("options", []):
                    opt_map[opt["id"]] = opt

        outbox_lines = []
        created_items_resp = []
        for line in payload.get("items") or []:
            mi_row = conn.execute(
                "SELECT data FROM menu_items WHERE id = ?", (line["menu_item_id"],)
            ).fetchone()
            if not mi_row:
                raise HTTPException(status_code=404, detail="Menu item not found")
            mi = json.loads(mi_row["data"])
            oi_id = str(uuid.uuid4())
            mods = []
            for oid in line.get("modifier_option_ids") or []:
                opt = opt_map.get(oid)
                if opt:
                    mods.append(
                        {
                            "id": str(uuid.uuid4()),
                            "modifier_name_snapshot": opt["name"],
                            "price_delta_snapshot": str(opt["price_delta"]),
                        }
                    )
            conn.execute(
                "INSERT INTO local_order_items (id, order_id, menu_item_id, item_name_snapshot, unit_price_snapshot, quantity, notes, status, created_at, modifiers_json) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)",
                (
                    oi_id,
                    order_id,
                    mi["id"],
                    mi["name"],
                    str(mi["price"]),
                    int(line.get("quantity", 1)),
                    line.get("notes"),
                    now_iso,
                    json.dumps(mods),
                ),
            )
            outbox_lines.append(
                {
                    "client_item_uuid": oi_id,
                    "menu_item_id": mi["id"],
                    "quantity": int(line.get("quantity", 1)),
                    "notes": line.get("notes"),
                    "unit_price_snapshot": str(mi["price"]),
                    "modifier_option_ids": line.get("modifier_option_ids") or [],
                }
            )
            created_items_resp.append(
                {
                    "id": oi_id,
                    "order_id": order_id,
                    "menu_item_id": mi["id"],
                    "item_name_snapshot": mi["name"],
                    "unit_price_snapshot": str(mi["price"]),
                    "quantity": int(line.get("quantity", 1)),
                    "notes": line.get("notes"),
                    "status": "PENDING",
                    "void_reason": None,
                    "voided_by": None,
                    "voided_at": None,
                    "created_at": now_iso,
                    "modifiers": mods,
                }
            )

        conn.execute(
            "INSERT INTO hub_outbox (mutation_id, entity_type, action, client_uuid, payload, device_created_at, actor_user_id) VALUES (?, 'ORDER', 'CREATE_ORDER', ?, ?, ?, ?)",
            (
                str(uuid.uuid4()),
                client_uuid,
                json.dumps(
                    {
                        "session_id": session_id,
                        "session_client_uuid": sess["client_uuid"] or session_id,
                        "items": outbox_lines,
                    }
                ),
                now_iso,
                actor_id,
            ),
        )

    await hub_ws_manager.broadcast(
        bid,
        "order.created",
        {"order_id": order_id, "session_id": session_id, "order_number": order_num},
    )
    await hub_ws_manager.broadcast(
        bid,
        "kds.ticket_created",
        {"order_id": order_id, "order_number": order_num},
    )
    return {
        "id": order_id,
        "tenant_id": tid,
        "branch_id": bid,
        "session_id": session_id,
        "client_uuid": client_uuid,
        "order_number": order_num,
        "created_by": actor_id,
        "created_at": now_iso,
        "items": created_items_resp,
    }


def _get_category_stations(conn: Any) -> dict[str, str]:
    cats = {
        r["id"]: json.loads(r["data"]).get("station", "KITCHEN")
        for r in conn.execute("SELECT id, data FROM categories").fetchall()
    }
    res: dict[str, str] = {}
    for r in conn.execute("SELECT id, data FROM menu_items").fetchall():
        mi = json.loads(r["data"])
        res[r["id"]] = cats.get(mi.get("category_id", ""), "KITCHEN")
    return res


@app.get("/api/v1/kds/orders")
async def list_kds_orders(
    station: str | None = Query(default=None),
    include_bumped: bool = Query(default=False),
) -> list[dict[str, Any]]:
    with db.tx() as conn:
        st_map = _get_category_stations(conn)
        pins = {
            r["user_id"]: r["full_name"]
            for r in conn.execute("SELECT user_id, full_name FROM staff_pins").fetchall()
        }
        orders = conn.execute("SELECT * FROM local_orders ORDER BY created_at ASC").fetchall()
        out: list[dict[str, Any]] = []
        for o in orders:
            tbls = conn.execute(
                "SELECT name FROM dining_tables WHERE active_session_id = ?",
                (o["session_id"],),
            ).fetchall()
            table_names = [t["name"] for t in tbls] or ["Table"]
            oi_rows = conn.execute(
                "SELECT * FROM local_order_items WHERE order_id = ? ORDER BY created_at ASC",
                (o["id"],),
            ).fetchall()
            items = []
            for oi in oi_rows:
                item_station = st_map.get(oi["menu_item_id"], "KITCHEN")
                if station and item_station != station:
                    continue
                if item_station == "NONE":
                    continue
                items.append(
                    {
                        "id": oi["id"],
                        "order_id": oi["order_id"],
                        "menu_item_id": oi["menu_item_id"],
                        "item_name_snapshot": oi["item_name_snapshot"],
                        "quantity": oi["quantity"],
                        "notes": oi["notes"],
                        "status": oi["status"],
                        "station": item_station,
                        "void_reason": oi["void_reason"],
                        "voided_at": oi["voided_at"],
                        "modifiers": json.loads(oi["modifiers_json"]),
                    }
                )
            if not items:
                continue
            has_active = any(i["status"] in ("PENDING", "PREPARING", "READY") for i in items)
            has_served = any(i["status"] == "SERVED" for i in items)
            if include_bumped and (has_active or not has_served):
                continue
            if not include_bumped and not has_active:
                continue
            out.append(
                {
                    "order_id": o["id"],
                    "order_number": o["order_number"],
                    "session_id": o["session_id"],
                    "table_names": table_names,
                    "waiter_name": pins.get(o["created_by"], "Staff"),
                    "created_at": o["created_at"],
                    "items": items,
                }
            )
    if include_bumped:
        out.sort(key=lambda t: t["created_at"], reverse=True)
    return out


async def _set_kds_item_status(item_id: str, new_status: str) -> dict[str, Any]:
    _, bid = _require_tenant_branch()
    with db.tx() as conn:
        oi = conn.execute("SELECT * FROM local_order_items WHERE id = ?", (item_id,)).fetchone()
        if not oi:
            raise HTTPException(status_code=404, detail="Order item not found")
        if oi["status"] == "VOIDED":
            raise HTTPException(status_code=409, detail="Item already voided")
        conn.execute(
            "UPDATE local_order_items SET status = ? WHERE id = ?", (new_status, item_id)
        )
        o = conn.execute("SELECT * FROM local_orders WHERE id = ?", (oi["order_id"],)).fetchone()
        st = _get_category_stations(conn).get(oi["menu_item_id"], "KITCHEN")
        tbls = (
            conn.execute(
                "SELECT name FROM dining_tables WHERE active_session_id = ?",
                (o["session_id"],),
            ).fetchall()
            if o
            else []
        )
        table_names = [t["name"] for t in tbls]
        resp_item = {
            "id": oi["id"],
            "order_id": oi["order_id"],
            "menu_item_id": oi["menu_item_id"],
            "item_name_snapshot": oi["item_name_snapshot"],
            "quantity": oi["quantity"],
            "notes": oi["notes"],
            "status": new_status,
            "station": st,
            "void_reason": oi["void_reason"],
            "voided_at": oi["voided_at"],
            "modifiers": json.loads(oi["modifiers_json"]),
        }
    await hub_ws_manager.broadcast(
        bid,
        "order_item.status_changed",
        {
            "order_item_id": item_id,
            "order_id": resp_item["order_id"],
            "order_number": o["order_number"] if o else "",
            "item_name": resp_item["item_name_snapshot"],
            "quantity": resp_item["quantity"],
            "station": st,
            "table_names": table_names,
            "status": new_status,
        },
    )
    return resp_item


@app.patch("/api/v1/kds/items/{item_id}/status")
@app.patch("/api/v1/orders/items/{item_id}/status")
async def update_item_status(item_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    return await _set_kds_item_status(item_id, str(payload["status"]))


@app.patch("/api/v1/kds/orders/{order_id}/bump")
async def bump_kds_order(order_id: str, station: str | None = Query(default=None)) -> dict[str, Any]:
    _, bid = _require_tenant_branch()
    with db.tx() as conn:
        st_map = _get_category_stations(conn)
        o = conn.execute("SELECT * FROM local_orders WHERE id = ?", (order_id,)).fetchone()
        if not o:
            raise HTTPException(status_code=404, detail="Order not found")
        oi_rows = conn.execute(
            "SELECT * FROM local_order_items WHERE order_id = ?", (order_id,)
        ).fetchall()
        for oi in oi_rows:
            if oi["status"] == "VOIDED":
                continue
            item_st = st_map.get(oi["menu_item_id"], "KITCHEN")
            if station and item_st != station:
                continue
            conn.execute(
                "UPDATE local_order_items SET status = 'SERVED' WHERE id = ?", (oi["id"],)
            )
    await hub_ws_manager.broadcast(
        bid,
        "kds.ticket_bumped",
        {"order_id": order_id, "order_number": o["order_number"], "station": station or "ALL"},
    )
    return {"order_id": order_id, "order_number": o["order_number"], "items": []}


@app.patch("/api/v1/kds/orders/{order_id}/recall")
async def recall_kds_order(order_id: str, station: str | None = Query(default=None)) -> dict[str, Any]:
    _, bid = _require_tenant_branch()
    with db.tx() as conn:
        st_map = _get_category_stations(conn)
        oi_rows = conn.execute(
            "SELECT * FROM local_order_items WHERE order_id = ?", (order_id,)
        ).fetchall()
        for oi in oi_rows:
            if oi["status"] == "SERVED":
                if station and st_map.get(oi["menu_item_id"], "KITCHEN") != station:
                    continue
                conn.execute(
                    "UPDATE local_order_items SET status = 'READY' WHERE id = ?", (oi["id"],)
                )
    await hub_ws_manager.broadcast(bid, "kds.ticket_recalled", {"order_id": order_id})
    return {"order_id": order_id, "items": []}


@app.post("/api/v1/orders/items/{item_id}/void")
async def void_order_item(
    item_id: str,
    payload: dict[str, Any],
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    _, bid = _require_tenant_branch()
    actor_id, _ = _actor_from_auth(authorization)
    now_iso = datetime.now(UTC).isoformat()
    reason = str(payload.get("void_reason") or "Hub void").strip()
    with db.tx() as conn:
        oi = conn.execute("SELECT * FROM local_order_items WHERE id = ?", (item_id,)).fetchone()
        if not oi:
            raise HTTPException(status_code=404, detail="Order item not found")
        if oi["status"] == "VOIDED":
            raise HTTPException(status_code=409, detail="Order item already voided")
        conn.execute(
            "UPDATE local_order_items SET status = 'VOIDED', void_reason = ?, voided_by = ?, voided_at = ? WHERE id = ?",
            (reason, actor_id, now_iso, item_id),
        )
        conn.execute(
            "INSERT INTO hub_outbox (mutation_id, entity_type, action, client_uuid, payload, device_created_at, actor_user_id) VALUES (?, 'ORDER_ITEM_VOID', 'VOID_ITEM', ?, ?, ?, ?)",
            (
                str(uuid.uuid4()),
                str(uuid.uuid4()),
                json.dumps({"order_item_id": item_id, "client_item_uuid": item_id, "void_reason": reason}),
                now_iso,
                actor_id,
            ),
        )
        updated_oi = dict(
            conn.execute("SELECT * FROM local_order_items WHERE id = ?", (item_id,)).fetchone()
        )
    await hub_ws_manager.broadcast(
        bid,
        "kds.item_voided",
        {"order_item_id": item_id, "void_reason": reason},
    )
    return {**updated_oi, "modifiers": json.loads(updated_oi.pop("modifiers_json"))}


@app.post("/api/v1/bills/generate", status_code=201)
async def generate_bills(
    payload: dict[str, Any],
    authorization: str | None = Header(default=None),
) -> list[dict[str, Any]]:
    tid, bid = _require_tenant_branch()
    actor_id, _ = _actor_from_auth(authorization)
    session_id = str(payload["session_id"])
    client_uuid = str(payload.get("client_uuid") or uuid.uuid4())
    split_type = str(payload.get("split_type") or "FULL")
    now_iso = datetime.now(UTC).isoformat()

    with db.tx() as conn:
        detail = _load_session_detail_dict(conn, session_id)
        subtotal = Decimal(str(detail["unbilled_subtotal"]))
        disc = min(Decimal(str(payload.get("discount_amount") or "0.00")), subtotal)
        net = _q2(subtotal - disc)
        sc_rate = Decimal(str(payload.get("service_charge_rate") or db.get_state("service_charge_default", "10.00")))
        tax_rate = Decimal(str(payload.get("tax_rate") or db.get_state("tax_rate_default", "5.00")))
        sc = _q2(net * sc_rate / Decimal("100"))
        tax = _q2(net * tax_rate / Decimal("100"))
        grand = _q2(net + sc + tax)
        seq = _next_seq(conn, "hub_bill_seq")
        bill_id = client_uuid

        items_list = [
            {
                "id": str(uuid.uuid4()),
                "bill_id": bill_id,
                "order_item_id": oi["id"],
                "description": oi["item_name_snapshot"],
                "quantity": oi["quantity"],
                "line_total": str(
                    _q2(
                        (
                            Decimal(str(oi["unit_price_snapshot"]))
                            + sum((Decimal(str(m["price_delta_snapshot"])) for m in oi["modifiers"]), Decimal("0.00"))
                        )
                        * int(oi["quantity"])
                    )
                ),
            }
            for o in detail["orders"]
            for oi in o["items"]
            if oi["status"] != "VOIDED"
        ]
        conn.execute(
            "INSERT INTO local_bills (id, client_uuid, tenant_id, branch_id, session_id, bill_number, subtotal, discount_amount, service_charge, tax_amount, grand_total, status, split_type, created_at, paid_at, items_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                bill_id,
                client_uuid,
                tid,
                bid,
                session_id,
                f"HUB-B-{seq:04d}",
                f"{_q2(subtotal):.2f}",
                f"{_q2(disc):.2f}",
                f"{sc:.2f}",
                f"{tax:.2f}",
                f"{grand:.2f}",
                "PAID" if grand == Decimal("0.00") else "UNPAID",
                split_type,
                now_iso,
                now_iso if grand == Decimal("0.00") else None,
                json.dumps(items_list),
            ),
        )
        conn.execute(
            "INSERT INTO hub_outbox (mutation_id, entity_type, action, client_uuid, payload, device_created_at, actor_user_id) VALUES (?, 'BILL', 'CREATE_BILL', ?, ?, ?, ?)",
            (
                str(uuid.uuid4()),
                client_uuid,
                json.dumps(
                    {
                        "session_id": session_id,
                        "session_client_uuid": detail.get("client_uuid") or session_id,
                        "split_type": split_type,
                        "discount_amount": f"{_q2(disc):.2f}",
                        "service_charge_rate": f"{sc_rate:.2f}",
                        "tax_rate": f"{tax_rate:.2f}",
                    }
                ),
                now_iso,
                actor_id,
            ),
        )
        refreshed = _load_session_detail_dict(conn, session_id)
    return [b for b in refreshed["bills"] if b["id"] == bill_id]


@app.post("/api/v1/payments", status_code=201)
async def create_payment(
    payload: dict[str, Any],
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    tid, bid = _require_tenant_branch()
    actor_id, _ = _actor_from_auth(authorization)
    bill_id = str(payload["bill_id"])
    client_uuid = str(payload.get("client_uuid") or uuid.uuid4())
    amount = _q2(Decimal(str(payload["amount"])))
    now_iso = datetime.now(UTC).isoformat()

    with db.tx() as conn:
        bill = conn.execute("SELECT * FROM local_bills WHERE id = ?", (bill_id,)).fetchone()
        if not bill:
            raise HTTPException(status_code=404, detail="Bill not found")
        pay_id = client_uuid
        conn.execute(
            "INSERT INTO local_payments (id, bill_id, client_uuid, tenant_id, branch_id, method, amount, reference_no, received_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                pay_id,
                bill_id,
                client_uuid,
                tid,
                bid,
                str(payload.get("method", "CASH")),
                f"{amount:.2f}",
                payload.get("reference_no"),
                actor_id,
                now_iso,
            ),
        )
        pay_rows = conn.execute("SELECT amount FROM local_payments WHERE bill_id = ?", (bill_id,)).fetchall()
        total_paid = _q2(sum((Decimal(str(r["amount"])) for r in pay_rows), Decimal("0.00")))
        new_status = "PAID" if total_paid >= Decimal(str(bill["grand_total"])) else "PARTIALLY_PAID"
        conn.execute(
            "UPDATE local_bills SET status = ?, paid_at = ? WHERE id = ?",
            (new_status, now_iso if new_status == "PAID" else None, bill_id),
        )

        session_closed = False
        if new_status == "PAID":
            conn.execute(
                "UPDATE local_sessions SET status = 'CLOSED', closed_at = ? WHERE id = ?",
                (now_iso, bill["session_id"]),
            )
            for t in conn.execute(
                "SELECT id, data FROM dining_tables WHERE active_session_id = ?",
                (bill["session_id"],),
            ).fetchall():
                td = json.loads(t["data"])
                td["status"] = "AVAILABLE"
                td["active_session_id"] = None
                conn.execute(
                    "UPDATE dining_tables SET status = 'AVAILABLE', active_session_id = NULL, data = ? WHERE id = ?",
                    (json.dumps(td), t["id"]),
                )
            session_closed = True

        conn.execute(
            "INSERT INTO hub_outbox (mutation_id, entity_type, action, client_uuid, payload, device_created_at, actor_user_id) VALUES (?, 'PAYMENT', 'RECORD_PAYMENT', ?, ?, ?, ?)",
            (
                str(uuid.uuid4()),
                client_uuid,
                json.dumps(
                    {
                        "bill_id": bill_id,
                        "bill_client_uuid": bill["client_uuid"] or bill_id,
                        "session_id": bill["session_id"],
                        "method": str(payload.get("method", "CASH")),
                        "amount": f"{amount:.2f}",
                        "reference_no": payload.get("reference_no"),
                    }
                ),
                now_iso,
                actor_id,
            ),
        )
        refreshed = _load_session_detail_dict(conn, bill["session_id"])
        bill_out = next(b for b in refreshed["bills"] if b["id"] == bill_id)
        pay_out = next(p for p in bill_out["payments"] if p["id"] == pay_id)

    if bill_out["status"] == "PAID":
        await hub_ws_manager.broadcast(
            bid, "bill.paid", {"bill_id": bill_id, "session_closed": session_closed}
        )
    if session_closed:
        await hub_ws_manager.broadcast(
            bid, "table.updated", {"session_id": bill["session_id"], "status": "AVAILABLE"}
        )

    return {"payment": pay_out, "bill": bill_out, "session_closed": session_closed}


@app.get("/api/v1/shifts/current")
async def get_current_shift() -> None:
    return None


@app.get("/api/v1/sync/conflicts")
async def list_conflicts_stub() -> list[dict[str, Any]]:
    return []
