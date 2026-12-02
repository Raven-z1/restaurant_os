from collections import defaultdict
from datetime import UTC, datetime
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
import jwt

from app.config import settings

ws_router = APIRouter()


class HubConnectionManager:
    """Broadcast local WebSocket updates to LAN Waiter, Cashier, and KDS clients."""

    def __init__(self) -> None:
        self._connections: dict[str, set[WebSocket]] = defaultdict(set)

    async def connect(self, branch_id: str, websocket: WebSocket) -> None:
        await websocket.accept()
        self._connections[branch_id].add(websocket)

    def disconnect(self, branch_id: str, websocket: WebSocket) -> None:
        sockets = self._connections.get(branch_id)
        if not sockets:
            return
        sockets.discard(websocket)
        if not sockets:
            self._connections.pop(branch_id, None)

    async def broadcast(self, branch_id: str, event: str, data: dict[str, Any]) -> None:
        sockets = list(self._connections.get(branch_id, set()))
        if not sockets:
            return
        payload = {
            "event": event,
            "branch_id": branch_id,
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
            self.disconnect(branch_id, ws)


hub_ws_manager = HubConnectionManager()


@ws_router.websocket("/api/v1/ws/branches/{branch_id}")
async def local_branch_websocket(
    websocket: WebSocket,
    branch_id: str,
    token: str = "",
) -> None:
    """Subscribe a LAN device to real-time local SQLite POS & KDS events."""
    if token:
        try:
            claims = jwt.decode(
                token,
                settings.JWT_SECRET_KEY,
                algorithms=[settings.JWT_ALGORITHM],
                options={"verify_exp": False},
            )
            token_branch = claims.get("branch_id")
            if token_branch and token_branch != branch_id:
                await websocket.close(code=4003)
                return
        except jwt.PyJWTError:
            await websocket.close(code=4001)
            return

    await hub_ws_manager.connect(branch_id, websocket)
    await websocket.send_json(
        {
            "event": "ws.connected",
            "branch_id": branch_id,
            "data": {"mode": "local_hub"},
            "timestamp": datetime.now(UTC).isoformat(),
        }
    )
    try:
        while True:
            msg = await websocket.receive_text()
            if msg == "ping":
                await websocket.send_text("pong")
    except WebSocketDisconnect:
        hub_ws_manager.disconnect(branch_id, websocket)
