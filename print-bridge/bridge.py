#!/usr/bin/env python3
"""Lightweight localhost ESC/POS TCP print bridge for Cashier Web browsers.

Binds strictly to 127.0.0.1:9101 and forwards raw Base64 ESC/POS bytes to LAN
thermal printers on port 9100.
"""

import argparse
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import socket
from typing import Any


ALLOW_ORIGIN = os.getenv("BRIDGE_ALLOW_ORIGIN", "*")


class PrintBridgeHandler(BaseHTTPRequestHandler):
    server_version = "RestaurantOS-PrintBridge/1.0"

    def _send_cors_headers(self) -> None:
        origin = self.headers.get("Origin")
        allow_val = origin if ALLOW_ORIGIN == "*" and origin else ALLOW_ORIGIN
        self.send_header("Access-Control-Allow-Origin", allow_val)
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "86400")

    def _send_json(self, code: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self._send_cors_headers()
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 10 * 1024 * 1024:
            raise ValueError("Invalid Content-Length")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON body must be an object")
        return data

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self._send_cors_headers()
        self.end_headers()

    def do_GET(self) -> None:
        if self.path == "/health":
            self._send_json(200, {"status": "ok"})
            return
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self) -> None:
        if self.path == "/print-tcp":
            self._handle_print_tcp()
            return
        if self.path == "/check-tcp":
            self._handle_check_tcp()
            return
        self._send_json(404, {"ok": False, "error": "Not found"})

    def _handle_print_tcp(self) -> None:
        try:
            body = self._read_json()
            ip = str(body.get("ip", "")).strip()
            port = int(body.get("port", 9100))
            data_b64 = body.get("data_base64") or body.get("dataBase64")
            timeout_ms = int(body.get("timeout_ms", 3500))
            if not ip or not data_b64 or port < 1 or port > 65535:
                self._send_json(
                    400, {"ok": False, "error": "ip, valid port, and data_base64 are required"}
                )
                return
            raw_bytes = base64.b64decode(str(data_b64), validate=True)
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": f"Bad request: {exc}"})
            return

        timeout_sec = max(0.5, timeout_ms / 1000.0)
        try:
            with socket.create_connection((ip, port), timeout=timeout_sec) as sock:
                sock.settimeout(timeout_sec)
                sock.sendall(raw_bytes)
        except OSError as exc:
            self._send_json(
                502,
                {"ok": False, "error": f"Printer {ip}:{port} unreachable: {exc}"},
            )
            return

        self._send_json(200, {"ok": True, "bytes_sent": len(raw_bytes)})

    def _handle_check_tcp(self) -> None:
        try:
            body = self._read_json()
            ip = str(body.get("ip", "")).strip()
            port = int(body.get("port", 9100))
            if not ip or port < 1 or port > 65535:
                self._send_json(400, {"online": False, "error": "Invalid ip or port"})
                return
        except Exception as exc:
            self._send_json(400, {"online": False, "error": str(exc)})
            return

        try:
            with socket.create_connection((ip, port), timeout=2.0):
                pass
            self._send_json(200, {"online": True})
        except OSError:
            self._send_json(200, {"online": False})

    def log_message(self, format: str, *args: Any) -> None:
        return


def main() -> None:
    parser = argparse.ArgumentParser(description="RestaurantOS Local PC Print Bridge")
    parser.add_argument("--host", default="127.0.0.1", help="Bind host (default 127.0.0.1)")
    parser.add_argument("--port", type=int, default=9101, help="Bind port (default 9101)")
    parser.add_argument(
        "--allow-origin",
        default=os.getenv("BRIDGE_ALLOW_ORIGIN", "*"),
        help="CORS Access-Control-Allow-Origin value",
    )
    args = parser.parse_args()

    global ALLOW_ORIGIN
    ALLOW_ORIGIN = args.allow_origin

    server = ThreadingHTTPServer((args.host, args.port), PrintBridgeHandler)
    print(f"RestaurantOS PC Print Bridge listening on http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("Shutting down Print Bridge.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
