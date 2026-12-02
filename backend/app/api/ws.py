from collections import defaultdict
from datetime import UTC, datetime
from typing import Any
import uuid

from fastapi import APIRouter, Depends, Query, WebSocket, WebSocketDisconnect
import jwt
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.security import decode_access_token
from app.db.session import get_db
from app.models import Branch, User
from app.models.enums import UserRole

router = APIRouter(tags=["websockets"])


class BranchConnectionManager:
    """In-memory WebSocket connection registry partitioned by (tenant_id, branch_id)."""

    def __init__(self) -> None:
        self._connections: dict[tuple[uuid.UUID, uuid.UUID], set[WebSocket]] = defaultdict(set)

    async def connect(
        self, tenant_id: uuid.UUID, branch_id: uuid.UUID, websocket: WebSocket
    ) -> None:
        await websocket.accept()
        self._connections[(tenant_id, branch_id)].add(websocket)

    def disconnect(
        self, tenant_id: uuid.UUID, branch_id: uuid.UUID, websocket: WebSocket
    ) -> None:
        key = (tenant_id, branch_id)
        sockets = self._connections.get(key)
        if not sockets:
            return
        sockets.discard(websocket)
        if not sockets:
            self._connections.pop(key, None)

    async def broadcast(
        self,
        tenant_id: uuid.UUID,
        branch_id: uuid.UUID,
        event: str,
        data: dict[str, Any],
    ) -> None:
        key = (tenant_id, branch_id)
        sockets = list(self._connections.get(key, set()))
        if not sockets:
            return
        payload = {
            "event": event,
            "branch_id": str(branch_id),
            "data": data,
            "timestamp": datetime.now(UTC).isoformat(),
        }
        stale: list[WebSocket] = []
        for ws in sockets:
            try:
                await ws.send_json(payload)
            except Exception:
                stale.append(ws)
        for ws in stale:
            self.disconnect(tenant_id, branch_id, ws)


ws_manager = BranchConnectionManager()


@router.websocket("/api/v1/ws/branches/{branch_id}")
async def branch_websocket(
    websocket: WebSocket,
    branch_id: uuid.UUID,
    token: str = Query(...),
    db: AsyncSession = Depends(get_db),
) -> None:
    """Authenticate and subscribe a client to real-time branch POS events."""
    try:
        payload = decode_access_token(token)
        user_id = uuid.UUID(payload["sub"])
        raw_tenant = payload.get("tenant_id")
        raw_branch = payload.get("branch_id")
        tenant_id = uuid.UUID(raw_tenant) if raw_tenant else None
        token_branch_id = uuid.UUID(raw_branch) if raw_branch else None
        role = UserRole(payload["role"])
    except (jwt.PyJWTError, KeyError, ValueError):
        await websocket.close(code=4001)
        return

    if tenant_id is None:
        await websocket.close(code=4003)
        return

    if token_branch_id is not None and token_branch_id != branch_id:
        await websocket.close(code=4003)
        return

    user = await db.scalar(select(User).where(User.id == user_id))
    if user is None or not user.is_active or user.tenant_id != tenant_id or user.role != role:
        await websocket.close(code=4001)
        return
    branch = await db.scalar(
        select(Branch).where(
            Branch.id == branch_id,
            Branch.tenant_id == tenant_id,
            Branch.is_active.is_(True),
        )
    )
    if branch is None:
        await websocket.close(code=4004)
        return
    await db.close()

    await ws_manager.connect(tenant_id, branch_id, websocket)
    try:
        await websocket.send_json(
            {
                "event": "ws.connected",
                "branch_id": str(branch_id),
                "data": {"status": "subscribed"},
                "timestamp": datetime.now(UTC).isoformat(),
            }
        )
        while True:
            msg = await websocket.receive_text()
            if msg == "ping":
                await websocket.send_text("pong")
    except WebSocketDisconnect:
        ws_manager.disconnect(tenant_id, branch_id, websocket)
