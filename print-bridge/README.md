# RestaurantOS Local PC Print Bridge

Allows Cashier Web browsers (`http://localhost:5173` or HTTPS POS domain) to send raw ESC/POS bytes to LAN thermal printers on TCP port `9100`.

## Requirements

- Python 3.10+ (zero third-party packages required)

## Run on Cashier PC

```bash
python3 bridge.py
```

Optional origin restriction:

```bash
python3 bridge.py --allow-origin http://localhost:5173
```

## Endpoints

- `GET http://127.0.0.1:9101/health` returns `{"status": "ok"}`
- `POST http://127.0.0.1:9101/print-tcp` with JSON `{"ip": "192.168.1.201", "port": 9100, "data_base64": "..."}`
- `POST http://127.0.0.1:9101/check-tcp` with JSON `{"ip": "192.168.1.201", "port": 9100}`
