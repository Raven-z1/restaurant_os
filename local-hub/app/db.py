from contextlib import contextmanager
import json
import sqlite3
import threading
from typing import Any, Iterator


class HubDatabase:
    """Thread-safe SQLite WAL storage backing the Local LAN Sync Hub."""

    def __init__(self, db_path: str) -> None:
        self.db_path = db_path
        self._lock = threading.RLock()
        self._conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._conn.execute("PRAGMA journal_mode=WAL;")
        self._conn.execute("PRAGMA synchronous=NORMAL;")
        self._conn.execute("PRAGMA busy_timeout=5000;")
        self._conn.execute("PRAGMA foreign_keys=ON;")
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock:
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS hub_state (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS categories (
                    id TEXT PRIMARY KEY,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS modifier_groups (
                    id TEXT PRIMARY KEY,
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS modifier_options (
                    id TEXT PRIMARY KEY,
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS menu_items (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL,
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS floor_zones (
                    id TEXT PRIMARY KEY,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS dining_tables (
                    id TEXT PRIMARY KEY,
                    floor_zone_id TEXT NOT NULL,
                    name TEXT NOT NULL,
                    status TEXT NOT NULL,
                    active_session_id TEXT,
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS printers (
                    id TEXT PRIMARY KEY,
                    data TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS staff_pins (
                    user_id TEXT PRIMARY KEY,
                    full_name TEXT NOT NULL,
                    role TEXT NOT NULL,
                    offline_pin_verifier TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS local_sessions (
                    id TEXT PRIMARY KEY,
                    client_uuid TEXT,
                    tenant_id TEXT NOT NULL,
                    branch_id TEXT NOT NULL,
                    status TEXT NOT NULL,
                    guest_count INTEGER NOT NULL DEFAULT 2,
                    opened_by TEXT NOT NULL,
                    opened_at TEXT NOT NULL,
                    closed_at TEXT
                );
                CREATE TABLE IF NOT EXISTS local_orders (
                    id TEXT PRIMARY KEY,
                    client_uuid TEXT,
                    tenant_id TEXT NOT NULL,
                    branch_id TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    order_number TEXT NOT NULL,
                    created_by TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS local_order_items (
                    id TEXT PRIMARY KEY,
                    order_id TEXT NOT NULL,
                    menu_item_id TEXT NOT NULL,
                    item_name_snapshot TEXT NOT NULL,
                    unit_price_snapshot TEXT NOT NULL,
                    quantity INTEGER NOT NULL,
                    notes TEXT,
                    status TEXT NOT NULL,
                    void_reason TEXT,
                    voided_by TEXT,
                    voided_at TEXT,
                    created_at TEXT NOT NULL,
                    modifiers_json TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS local_bills (
                    id TEXT PRIMARY KEY,
                    client_uuid TEXT,
                    tenant_id TEXT NOT NULL,
                    branch_id TEXT NOT NULL,
                    session_id TEXT NOT NULL,
                    bill_number TEXT NOT NULL,
                    subtotal TEXT NOT NULL,
                    discount_amount TEXT NOT NULL,
                    service_charge TEXT NOT NULL,
                    tax_amount TEXT NOT NULL,
                    grand_total TEXT NOT NULL,
                    status TEXT NOT NULL,
                    split_type TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    paid_at TEXT,
                    items_json TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS local_payments (
                    id TEXT PRIMARY KEY,
                    bill_id TEXT NOT NULL,
                    client_uuid TEXT,
                    tenant_id TEXT NOT NULL,
                    branch_id TEXT NOT NULL,
                    method TEXT NOT NULL,
                    amount TEXT NOT NULL,
                    reference_no TEXT,
                    received_by TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE TABLE IF NOT EXISTS hub_outbox (
                    mutation_id TEXT PRIMARY KEY,
                    entity_type TEXT NOT NULL,
                    action TEXT NOT NULL,
                    client_uuid TEXT NOT NULL,
                    payload TEXT NOT NULL,
                    device_created_at TEXT NOT NULL,
                    actor_user_id TEXT,
                    status TEXT NOT NULL DEFAULT 'PENDING',
                    attempts INTEGER NOT NULL DEFAULT 0,
                    last_error TEXT
                );
                CREATE INDEX IF NOT EXISTS ix_hub_outbox_created ON hub_outbox (device_created_at);
                """
            )
            self._conn.commit()

    @contextmanager
    def tx(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            try:
                yield self._conn
                self._conn.commit()
            except Exception:
                self._conn.rollback()
                raise

    def get_state(self, key: str, default: str | None = None) -> str | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT value FROM hub_state WHERE key = ?", (key,)
            ).fetchone()
            return str(row["value"]) if row else default

    def set_state(self, conn: sqlite3.Connection, key: str, value: str) -> None:
        conn.execute(
            "INSERT OR REPLACE INTO hub_state (key, value) VALUES (?, ?)",
            (key, value),
        )

    def get_pending_outbox_count(self) -> int:
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS cnt FROM hub_outbox WHERE status != 'FAILED'"
            ).fetchone()
            return int(row["cnt"]) if row else 0

    def list_outbox(self, limit: int = 25) -> list[dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT * FROM hub_outbox WHERE status != 'FAILED' ORDER BY device_created_at ASC LIMIT ?",
                (limit,),
            ).fetchall()
            return [
                {
                    "mutation_id": r["mutation_id"],
                    "entity_type": r["entity_type"],
                    "action": r["action"],
                    "client_uuid": r["client_uuid"],
                    "payload": json.loads(r["payload"]),
                    "device_created_at": r["device_created_at"],
                    "actor_user_id": r["actor_user_id"],
                    "status": r["status"],
                    "attempts": r["attempts"],
                    "last_error": r["last_error"],
                }
                for r in rows
            ]

    def close(self) -> None:
        with self._lock:
            self._conn.close()
