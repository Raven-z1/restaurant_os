import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";

import { usePosStore } from "../store/usePosStore";

export type WsStatus = "connected" | "connecting" | "offline";

export function useBranchSocket(): WsStatus {
  const token = usePosStore((s) => s.token);
  const activeBranchId = usePosStore((s) => s.activeBranchId);
  const apiBaseUrl = usePosStore((s) => s.apiBaseUrl);
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<WsStatus>("offline");

  useEffect(() => {
    if (!token || !activeBranchId) {
      setStatus("offline");
      return;
    }

    let cancelled = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let pingTimer: number | undefined;

    const buildWsUrl = () => {
      if (apiBaseUrl) {
        const u = new URL(apiBaseUrl);
        const wsProto = u.protocol === "https:" ? "wss:" : "ws:";
        return `${wsProto}//${u.host}/api/v1/ws/branches/${activeBranchId}?token=${encodeURIComponent(token)}`;
      }
      const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
      return `${wsProto}//${window.location.host}/api/v1/ws/branches/${activeBranchId}?token=${encodeURIComponent(token)}`;
    };

    const connect = () => {
      if (cancelled) return;
      setStatus("connecting");
      socket = new WebSocket(buildWsUrl());

      socket.onopen = () => {
        if (cancelled) return;
        setStatus("connected");
        pingTimer = window.setInterval(() => {
          if (socket && socket.readyState === WebSocket.OPEN) {
            socket.send("ping");
          }
        }, 25000);
      };

      socket.onmessage = (event) => {
        if (event.data === "pong") return;
        try {
          const msg = JSON.parse(event.data) as { event?: string; data?: unknown };
          if (!msg.event || msg.event === "ws.connected") return;
          window.dispatchEvent(new CustomEvent("pos:ws-event", { detail: msg }));
          queryClient.invalidateQueries({ queryKey: ["floor-zones"] });
          queryClient.invalidateQueries({ queryKey: ["session"] });
          queryClient.invalidateQueries({ queryKey: ["shift-current"] });
          queryClient.invalidateQueries({ queryKey: ["daily-summary"] });
          queryClient.invalidateQueries({ queryKey: ["kds-orders"] });
          queryClient.invalidateQueries({ queryKey: ["kds-history"] });
          queryClient.invalidateQueries({ queryKey: ["print-jobs"] });
          queryClient.invalidateQueries({ queryKey: ["branch-stock"] });
          queryClient.invalidateQueries({ queryKey: ["stock-movements"] });
          queryClient.invalidateQueries({ queryKey: ["pnl"] });
          queryClient.invalidateQueries({ queryKey: ["menu-profitability"] });
        } catch {
          // Ignore non-JSON heartbeat payloads
        }
      };

      socket.onclose = () => {
        if (pingTimer) window.clearInterval(pingTimer);
        if (cancelled) return;
        setStatus("offline");
        reconnectTimer = window.setTimeout(connect, 3000);
      };

      socket.onerror = () => {
        socket?.close();
      };
    };

    connect();

    return () => {
      cancelled = true;
      if (pingTimer) window.clearInterval(pingTimer);
      if (reconnectTimer) window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [token, activeBranchId, apiBaseUrl, queryClient]);

  return status;
}
