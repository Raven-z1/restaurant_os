# RestaurantOS Local LAN Sync Hub (Tier 2)

Lightweight on-premise FastAPI + SQLite WAL appliance that keeps Waiter tablets, Cashier terminals, Kitchen KDS screens, and LAN ESC/POS printers working in real time over shop Wi-Fi during full ISP outages, then syncs upstream and downstream with the Cloud SaaS automatically.

## Features
- **SQLite WAL Persistence:** `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;`
- **Local WebSocket Fan-Out:** Instant `table.updated`, `order.created`, `kds.*`, and `bill.paid` broadcasts over local Wi-Fi at `/api/v1/ws/branches/{branch_id}`.
- **Embedded LAN Thermal Print Proxy:** `POST /print-tcp` and `POST /check-tcp` on port `8080`, superseding standalone `print-bridge`.
- **Automatic Upstream Worker:** Every 15 seconds drains `hub_outbox` to Cloud `POST /api/v1/sync/push` and pulls catalog/staff updates via `GET /api/v1/sync/pull` using `X-Hub-Token`.

## Quick Start (Python Virtualenv)

```bash
cd local-hub
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
export CLOUD_BASE_URL="http://127.0.0.1:8000"
export HUB_TOKEN="glhub_..."
.venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8080
```

## Quick Start (Docker Compose)

```bash
cd local-hub
export HUB_TOKEN="glhub_..."
docker compose up -d
```

Check health anytime at `GET http://<hub-lan-ip>:8080/health`.
