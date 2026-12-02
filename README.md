# RestaurantOS POS (Phase 1)

Multi-tenant Restaurant POS SaaS platform supporting Web (Owner/Cashier) and Android APK via Capacitor (Waiter/POS).

## Stack

- **Backend:** Python 3.12+, FastAPI, SQLAlchemy 2.0 (`asyncpg`), Alembic, Pydantic v2, PostgreSQL 16, PyJWT, Passlib (`bcrypt`)
- **Frontend:** React 18, Vite, TypeScript (strict), Tailwind CSS v4, Zustand, TanStack Query v5, Lucide Icons, Capacitor 6

## Quick Start

1. **Start PostgreSQL 16**
   ```bash
   docker compose up -d
   ```

2. **Backend Migration, Seed & Server**
   ```bash
   cd backend
   uv sync
   .venv/bin/alembic upgrade head
   .venv/bin/python -m app.scripts.seed
   .venv/bin/uvicorn app.main:app --reload --port 8000
   ```

3. **Backend Tests**
   ```bash
   cd backend
   .venv/bin/pytest -v
   ```

4. **Frontend Web Dev & Build**
   ```bash
   cd frontend
   npm install
   npm run build
   npm run dev
   ```

5. **PC Print Bridge (Cashier Web LAN Printing)**
   ```bash
   python3 print-bridge/bridge.py
   ```

6. **Capacitor Android Sync**
   ```bash
   cd frontend
   npm test
   npm run build
   npx cap sync android
   ```

## Seeded Demo Credentials

- **Restaurant Slug:** `golden-lotus`
- **Owner (Email):** `owner@goldenlotus.mm` / `Owner@1234`
- **Main Yangon Cashier PIN:** `1111`
- **Main Yangon Waiter PIN:** `2222`
- **Main Yangon Kitchen PIN:** `3333`
