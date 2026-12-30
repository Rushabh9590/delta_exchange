"""
Delta Exchange Open Positions & Multi-Leg Trading Dashboard Server
Serves real-time positions, wallet balances, account metrics, and 1-click multi-leg execution.
"""

import os
import sys
import time
import json
import re
import queue
import threading
import logging
from collections import deque
from datetime import datetime, timedelta
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from flask import Flask, jsonify, request, send_from_directory, make_response, send_file, Response

# Suppress Werkzeug / Flask HTTP request access logging
logging.getLogger('werkzeug').setLevel(logging.ERROR)
logger = logging.getLogger("server")

def _safe_str(val):
    if val is None:
        return ""
    if isinstance(val, bytes):
        return val.decode("utf-8", errors="replace")
    return str(val)

class LogBroadcaster:
    """Thread-safe pub/sub broadcaster for Real-Time SSE live log streaming."""
    def __init__(self):
        self._listeners = []
        self._lock = threading.Lock()

    def subscribe(self) -> queue.Queue:
        q = queue.Queue(maxsize=1000)
        with self._lock:
            self._listeners.append(q)
        return q

    def unsubscribe(self, q: queue.Queue):
        with self._lock:
            if q in self._listeners:
                self._listeners.remove(q)

    def broadcast(self, raw_line: str, source: str = None):
        if not raw_line:
            return
        raw = _safe_str(raw_line).strip()
        if not raw:
            return

        is_mm = ("[MM-" in raw) or (source == "mm")
        is_tunnel = (source == "tunnel")

        item = {
            "text": raw,
            "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "is_mm": is_mm,
            "is_tunnel": is_tunnel,
            "source": "tunnel" if is_tunnel else ("mm" if is_mm else "server")
        }

        if is_mm:
            tid_m = re.search(r"\[MM-([a-zA-Z0-9_-]+)\]", raw)
            if tid_m:
                item["trade_id"] = tid_m.group(1)
            sym_m = re.search(r"\b([CP]-[A-Z]+-[\d\.]+-[\d]+)\b", raw)
            if sym_m:
                item["symbol"] = sym_m.group(1)
            # Ensure symbol tag is present in raw text for consistent display and searching
            sym = item.get("symbol")
            if sym and f"[{sym}]" not in raw:
                tid = item.get("trade_id")
                if tid and f"[MM-{tid[-6:]}]" in raw:
                    raw = raw.replace(f"[MM-{tid[-6:]}]", f"[MM-{tid[-6:]}] [{sym}]")
                else:
                    raw = f"[{sym}] " + raw
                item["text"] = raw

        with self._lock:
            if not self._listeners:
                return
            dead = []
            for q in self._listeners:
                try:
                    q.put_nowait(item)
                except queue.Full:
                    try:
                        q.get_nowait()
                        q.put_nowait(item)
                    except Exception:
                        pass
                except Exception:
                    dead.append(q)
            for d in dead:
                if d in self._listeners:
                    self._listeners.remove(d)

log_broadcaster = LogBroadcaster()

# In-memory console log buffer for live UI log streaming (holds up to 15,000 lines)
class StdoutBufferWrapper:
    def __init__(self, original_stream, maxlen=15000):
        self._stream = original_stream
        self.buffer = deque(maxlen=maxlen)

    def write(self, s):
        if s:
            try:
                s_str = _safe_str(s)
                for line in s_str.splitlines():
                    l_str = line.strip()
                    if l_str:
                        self.buffer.append(l_str)
                        log_broadcaster.broadcast(l_str)
            except Exception:
                pass
        try:
            return self._stream.write(s)
        except Exception:
            pass

    def flush(self):
        try:
            return self._stream.flush()
        except Exception:
            pass

    def get_lines(self, count=250):
        raw = list(self.buffer)[-count:]
        return [_safe_str(x) for x in raw]

if not hasattr(sys.stdout, "get_lines"):
    sys.stdout = StdoutBufferWrapper(sys.stdout, maxlen=15000)
if not hasattr(sys.stderr, "get_lines"):
    sys.stderr = StdoutBufferWrapper(sys.stderr, maxlen=15000)

# Ensure project and python-rest-client paths are in sys.path
BASE_DIR = Path(__file__).resolve().parent
REPO_PATH = BASE_DIR / "python-rest-client"
if str(REPO_PATH) not in sys.path:
    sys.path.insert(0, str(REPO_PATH))

from login import get_delta_client, load_credentials, switch_account
from multileg import (
    get_all_products,
    get_cached_bulk_tickers,
    get_product_details,
    execute_multi_leg_strategy,
    execute_single_leg_order,
    square_off_single_position,
    square_off_all_open_positions,
    get_options_expiries_and_strikes,
    get_option_chain_data,
    sync_master_scrips,
    get_master_status,
    start_master_sync_daemon,
    get_client
)
from mm_strikes import evaluate_mm_strikes, get_mm_config, update_mm_config, start_mm_background_scanner
from mm_execution import mm_engine, rotate_log_file, set_log_broadcast_callback
from websocket import DeltaWebSocketManager
from armed_targets import armed_target_manager
from telegram_notify import (
    get_telegram_config,
    save_telegram_config,
    send_test_alert,
    set_process_role,
    is_active_telegram_sender
)

# Connect MM execution log callback to push directly to SSE log broadcaster
set_log_broadcast_callback(lambda line: log_broadcaster.broadcast(line, source="mm"))

# Designate this process as server role (mm_strikes has priority when open)
set_process_role("server")

# Start background master scrip auto-sync daemon (adaptive 15m default, 45s during 5:30 PM IST rollover window)
start_master_sync_daemon(interval_seconds=900)

# Start 24/7 MM Telegram Alert scanner daemon (scans BTC & ETH continuously without requiring browser to be open)
start_mm_background_scanner(interval_seconds=4.0)

# Start 60-second log file rotation daemon (enforces 10 MB per file limit with 3 backups)
def _start_log_rotation_daemon():
    def _rotate_loop():
        while True:
            time.sleep(60.0)
            try:
                log_dir = BASE_DIR / "logs"
                if log_dir.exists():
                    for name in ["mm_trades.log", "python.log", "tunnel.log", "startup.log"]:
                        fp = log_dir / name
                        rotate_log_file(fp, max_bytes=10 * 1024 * 1024, backup_count=3)
            except Exception:
                pass

    t = threading.Thread(target=_rotate_loop, name="log_rotation_daemon", daemon=True)
    t.start()

_TUNNEL_UTC_RE = re.compile(r"^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})Z\b")


def _format_tunnel_line_ist(line: str) -> str:
    """Converts leading UTC ISO timestamp (YYYY-MM-DDTHH:MM:SSZ) in cloudflared logs to IST (+05:30)."""
    m = _TUNNEL_UTC_RE.match(line or "")
    if not m:
        return line
    try:
        dt_ist = datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S") + timedelta(hours=5, minutes=30)
        return f"[{dt_ist.strftime('%Y-%m-%d %H:%M:%S')}]" + line[len(m.group(0)):]
    except Exception:
        return line


def _is_noisy_tunnel_line(line: str) -> bool:
    """Filters harmless client-disconnect noise from Cloudflare Tunnel logs so real errors stay visible."""
    low = (line or "").lower()
    return (
        "incoming request ended abruptly: context canceled" in low
        or "canceled by remote with error code 0" in low
    )


# Start background Cloudflare tunnel log watcher to stream tunnel lines via SSE
def _start_tunnel_log_watcher():
    def _tail():
        tunnel_file = BASE_DIR / "logs" / "tunnel.log"
        last_pos = 0
        if tunnel_file.exists():
            try:
                last_pos = tunnel_file.stat().st_size
            except Exception:
                pass
        while True:
            time.sleep(1.0)
            try:
                if not tunnel_file.exists():
                    continue
                cur_size = tunnel_file.stat().st_size
                if cur_size < last_pos:
                    last_pos = 0
                if cur_size > last_pos:
                    with open(tunnel_file, "r", encoding="utf-8", errors="replace") as f:
                        f.seek(last_pos)
                        new_lines = f.readlines()
                        last_pos = f.tell()
                    for nl in new_lines:
                        nl_str = nl.strip()
                        if nl_str and not _is_noisy_tunnel_line(nl_str):
                            log_broadcaster.broadcast(_format_tunnel_line_ist(nl_str), source="tunnel")
            except Exception:
                pass

    t = threading.Thread(target=_tail, name="tunnel_log_watcher", daemon=True)
    t.start()

_start_log_rotation_daemon()
_start_tunnel_log_watcher()

app = Flask(__name__, static_folder=str(BASE_DIR / "static"), static_url_path="/static")

@app.before_request
def handle_preflight():
    if request.method == "OPTIONS":
        res = make_response()
        origin = request.headers.get("Origin") or "*"
        res.headers["Access-Control-Allow-Origin"] = origin
        if origin != "*":
            res.headers["Access-Control-Allow-Credentials"] = "true"
        res.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
        res.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Requested-With, Cf-Access-Jwt-Assertion, CF-Access-Client-Id, CF-Access-Client-Secret, Cookie"
        return res

@app.after_request
def add_cache_headers(response):
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    origin = request.headers.get("Origin")
    if origin:
        response.headers["Access-Control-Allow-Origin"] = origin
        response.headers["Access-Control-Allow-Credentials"] = "true"
        response.headers["Vary"] = "Origin"
    else:
        response.headers["Access-Control-Allow-Origin"] = "*"
    response.headers["Access-Control-Allow-Methods"] = "GET, POST, PUT, DELETE, OPTIONS"
    response.headers["Access-Control-Allow-Headers"] = "Content-Type, Authorization, X-Requested-With, Cf-Access-Jwt-Assertion, CF-Access-Client-Id, CF-Access-Client-Secret, Cookie"
    return response

# Cached client instance & WebSocket Manager
_client = None
_ws_manager = None
WS_SYMBOLS = ["BTCUSD", "ETHUSD", "SOLUSD", "XRPUSD"]


def get_ws_manager():
    global _ws_manager
    if _ws_manager is None:
        try:
            _ws_manager = DeltaWebSocketManager(symbols=WS_SYMBOLS, verbose=False)
            _ws_manager.start()
            print(f"[WS CONNECTED] Delta WebSocket stream active on server", flush=True)
            print(f"[WS SUBSCRIPTION] Subscribed to {len(WS_SYMBOLS)} symbols: {WS_SYMBOLS} & Spot", flush=True)
        except Exception as e:
            print(f"[WS WARNING] Server WebSocket initialization skipped: {e}", flush=True)
    return _ws_manager


def get_client(account=None, force_new=False, *args, **kwargs):
    global _client
    require_auth = kwargs.get("require_auth", True)
    current_acct = (account or os.getenv("ACTIVE_ACCOUNT") or "main").strip().lower()
    if _client is None or force_new or account is not None or getattr(_client, "account_name", None) != current_acct:
        _client = get_delta_client(account=current_acct, force_new=True, require_auth=require_auth)
    return _client



def calculate_position_metrics(pos, ticker=None):
    """
    Parses and computes accurate entry-based trading metrics for a Delta position object.
    Uses True Unrealized PnL: (Current Price - Entry Price) * Size * Contract Value.
    """
    try:
        size = float(pos.get("size", 0))
    except (ValueError, TypeError):
        size = 0.0

    try:
        entry_price = float(pos.get("entry_price") or 0)
    except (ValueError, TypeError):
        entry_price = 0.0

    prod_id = pos.get("product_id")
    prod_sym = pos.get("product_symbol")

    # Resolve product specifications
    product = pos.get("product")
    if not product:
        try:
            if prod_sym or prod_id:
                product = get_product_details(prod_sym or prod_id)
        except Exception:
            product = {}
    product = product or {}

    symbol = prod_sym or product.get("symbol") or f"Product #{prod_id}"
    contract_val = float(product.get("contract_value") or (0.001 if "BTC" in symbol else 1.0))
    contract_type = product.get("contract_type") or ("call_options" if symbol.startswith("C-") else ("put_options" if symbol.startswith("P-") else "futures"))

    # Extract prices from ticker if available, fallback to position mark_price
    ticker = ticker or {}
    quotes = ticker.get("quotes") or {}

    try:
        mark_price = float(pos.get("mark_price") or ticker.get("mark_price") or 0)
    except (ValueError, TypeError):
        mark_price = 0.0

    try:
        ltp = float(ticker.get("close") or quotes.get("best_bid") or mark_price or entry_price)
    except (ValueError, TypeError):
        ltp = mark_price or entry_price

    best_bid = float(quotes.get("best_bid") or 0) if quotes.get("best_bid") is not None else None
    best_ask = float(quotes.get("best_ask") or 0) if quotes.get("best_ask") is not None else None

    # Side determination
    side = "LONG" if size > 0 else ("SHORT" if size < 0 else "FLAT")
    abs_size = abs(size)
    underlying_qty = abs_size * contract_val

    # Cost Basis (Total investment paid/received at entry)
    cost_basis = underlying_qty * entry_price

    # Accurate Entry-Based Unrealized PnL: (Price - Entry) * Size * Contract Value
    active_price = ltp if ltp > 0 else mark_price
    unrealized_pnl = (active_price - entry_price) * size * contract_val
    unrealized_pnl_mark = (mark_price - entry_price) * size * contract_val if mark_price > 0 else unrealized_pnl

    if cost_basis > 0:
        pnl_percentage = (unrealized_pnl / cost_basis) * 100.0
    else:
        pnl_percentage = 0.0

    try:
        realized_pnl = float(pos.get("realized_pnl") or 0)
    except (ValueError, TypeError):
        realized_pnl = 0.0

    notional_usd = underlying_qty * active_price if active_price > 0 else cost_basis

    # Type categorization
    type_badge = "FUTURES"
    if "call" in contract_type.lower() or symbol.startswith("C-"):
        type_badge = "CALL"
    elif "put" in contract_type.lower() or symbol.startswith("P-"):
        type_badge = "PUT"
    elif "perpetual" in contract_type.lower() or "swap" in contract_type.lower():
        type_badge = "PERPETUAL"

    u_asset = (product.get("underlying_asset") or {}).get("symbol")
    if not u_asset:
        parts = symbol.split("-")
        if len(parts) >= 2:
            u_asset = parts[1]
        else:
            u_asset = "BTC"

    strike_price = product.get("strike_price")
    if not strike_price:
        parts = symbol.split("-")
        if len(parts) >= 3 and parts[2].isdigit():
            strike_price = float(parts[2])

    desc = product.get("description") or product.get("short_description")
    if not desc:
        if type_badge in ["CALL", "PUT"]:
            desc = f"{u_asset} {strike_price or ''} {type_badge.capitalize()} Option"
        else:
            desc = f"{symbol} {type_badge}"

    return {
        "product_id": prod_id,
        "symbol": symbol,
        "description": desc,
        "contract_type": contract_type,
        "type_badge": type_badge,
        "strike_price": strike_price,
        "settlement_time": product.get("settlement_time"),
        "underlying_asset": u_asset,
        "quoting_asset": (product.get("quoting_asset") or {}).get("symbol", "USD"),
        "settling_asset": (product.get("settling_asset") or {}).get("symbol", "USD"),
        "side": side,
        "size": size,
        "abs_size": abs_size,
        "contract_value": contract_val,
        "underlying_qty": underlying_qty,
        "cost_basis": cost_basis,
        "entry_price": entry_price,
        "ltp": ltp,
        "mark_price": mark_price,
        "best_bid": best_bid,
        "best_ask": best_ask,
        "notional_usd": notional_usd,
        "unrealized_pnl": round(unrealized_pnl, 4),
        "unrealized_pnl_mark": round(unrealized_pnl_mark, 4),
        "unrealized_pnl_pct": round(pnl_percentage, 2),
        "pnl_percentage": round(pnl_percentage, 2),
        "realized_pnl": realized_pnl,
        "margin_mode": str(pos.get("margin_mode") or "PORTFOLIO").upper(),
        "margin": float(pos.get("margin") or 0),
        "liquidation_price": pos.get("liquidation_price"),
        "bankruptcy_price": pos.get("bankruptcy_price"),
        "auto_topup": pos.get("auto_topup", False),
        "updated_at": pos.get("updated_at"),
        "created_at": pos.get("created_at"),
        "raw": pos
    }


@app.route("/")
def index():
    return send_from_directory(str(BASE_DIR), "index.html")


@app.route("/api/positions", methods=["GET"])
def get_positions():
    """
    Fetches open margined positions from Delta Exchange.
    """
    try:
        client = get_client()
        response = client.request("GET", "/v2/positions/margined", auth=True)
        raw_data = response.json()

        if not raw_data.get("success", True) and "error" in raw_data:
            return jsonify({
                "success": False,
                "error": raw_data.get("error", "Failed to fetch positions")
            }), 400

        result = raw_data.get("result", [])
        if isinstance(result, dict):
            raw_positions = [result]
        elif isinstance(result, list):
            raw_positions = result
        else:
            raw_positions = []

        enriched_positions = []
        total_unrealized_pnl = 0.0
        total_realized_pnl = 0.0
        total_notional = 0.0
        longs_count = 0
        shorts_count = 0

        for pos in raw_positions:
            try:
                size_val = float(pos.get("size", 0))
            except (ValueError, TypeError):
                size_val = 0

            if size_val != 0:
                sym = pos.get("product_symbol") or (pos.get("product") or {}).get("symbol")
                ticker = None
                if sym:
                    try:
                        ticker = client.get_ticker(sym)
                    except Exception:
                        ticker = None
                metrics = calculate_position_metrics(pos, ticker=ticker)
                enriched_positions.append(metrics)
                total_unrealized_pnl += metrics["unrealized_pnl"]
                total_realized_pnl += metrics["realized_pnl"]
                total_notional += metrics["notional_usd"]
                if metrics["side"] == "LONG":
                    longs_count += 1
                elif metrics["side"] == "SHORT":
                    shorts_count += 1

        summary = {
            "total_open_positions": len(enriched_positions),
            "longs_count": longs_count,
            "shorts_count": shorts_count,
            "total_unrealized_pnl": round(total_unrealized_pnl, 4),
            "total_realized_pnl": round(total_realized_pnl, 4),
            "total_notional_usd": round(total_notional, 2),
            "all_positions_count": len(raw_positions)
        }

        return jsonify({
            "success": True,
            "summary": summary,
            "positions": enriched_positions,
            "raw_count": len(raw_positions)
        })

    except Exception as e:
        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


@app.route("/api/wallet", methods=["GET"])
def get_wallet():
    """
    Fetches wallet balances from Delta Exchange.
    """
    try:
        client = get_client()
        balances = client.get_all_wallet_balances()

        usd_wallet = next((b for b in balances if b.get("asset_symbol") == "USD"), None)
        inr_wallet = next((b for b in balances if b.get("asset_symbol") == "INR"), None)

        wallet_summary = {
            "usd_balance": float(usd_wallet.get("balance", 0)) if usd_wallet else 0.0,
            "usd_available": float(usd_wallet.get("available_balance", 0)) if usd_wallet else 0.0,
            "inr_balance": float(usd_wallet.get("balance_inr", 0)) if (usd_wallet and usd_wallet.get("balance_inr")) else 0.0,
            "inr_available": float(usd_wallet.get("available_balance_inr", 0)) if (usd_wallet and usd_wallet.get("available_balance_inr")) else 0.0,
            "portfolio_margin": float(usd_wallet.get("portfolio_margin", 0)) if usd_wallet else 0.0,
            "blocked_margin": float(usd_wallet.get("blocked_margin", 0)) if usd_wallet else 0.0,
            "raw_balances": balances
        }

        return jsonify({
            "success": True,
            "wallet": wallet_summary
        })
    except Exception as e:
        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


def fetch_formatted_live_orders(client, acct="sub"):
    """
    Fetches all live/open orders from Delta Exchange with page_size=500
    and formats them with symbol, sizes, prices, and timestamps.
    """
    try:
        raw_orders = client.get_live_orders(query={"page_size": 500})
        orders_list = raw_orders if isinstance(raw_orders, list) else (
            raw_orders.get("result", []) if isinstance(raw_orders, dict) else []
        )
        formatted_orders = []
        for o in orders_list:
            if not isinstance(o, dict):
                continue
            prod = o.get("product") or {}
            sym = o.get("product_symbol") or o.get("symbol") or prod.get("symbol") or f"Product #{o.get('product_id', '')}"
            formatted_orders.append({
                "id": o.get("id"),
                "product_id": o.get("product_id") or prod.get("id"),
                "symbol": sym,
                "side": str(o.get("side", "")).lower(),
                "order_type": str(o.get("order_type", "")).lower(),
                "limit_price": float(o.get("limit_price")) if o.get("limit_price") is not None else None,
                "stop_price": float(o.get("stop_price")) if o.get("stop_price") is not None else None,
                "size": int(o.get("size") or 0),
                "unfilled_size": int(o.get("unfilled_size") or 0),
                "reduce_only": bool(o.get("reduce_only", False)),
                "time_in_force": o.get("time_in_force", "gtc"),
                "state": o.get("state", "open"),
                "created_at": o.get("created_at"),
                "account": acct
            })
        formatted_orders.sort(key=lambda x: str(x.get("created_at") or ""), reverse=True)
        return formatted_orders
    except Exception as e:
        print(f"[FETCH LIVE ORDERS ERROR] {e}", flush=True)
        return []


@app.route("/api/dashboard", methods=["GET"])
def get_dashboard():
    """
    Consolidated, ultra-low-latency endpoint for positions, wallet data, and open orders
    fetched concurrently in a single round-trip.
    """
    try:
        acct = (request.args.get("account") or os.getenv("ACTIVE_ACCOUNT") or "sub").strip().lower()
        client = get_client(account=acct, require_auth=True)

        def _fetch_positions():
            try:
                pos_res = client.request("GET", "/v2/positions/margined", auth=True).json()
                res = pos_res.get("result", [])
                if isinstance(res, dict):
                    return [res]
                elif isinstance(res, list):
                    return res
                return []
            except Exception:
                return []

        def _fetch_wallet():
            try:
                balances = client.get_all_wallet_balances()
                usd_wallet = next((b for b in balances if b.get("asset_symbol") == "USD"), None)
                return {
                    "usd_balance": float(usd_wallet.get("balance", 0)) if usd_wallet else 0.0,
                    "usd_available": float(usd_wallet.get("available_balance", 0)) if usd_wallet else 0.0,
                    "inr_balance": float(usd_wallet.get("balance_inr", 0)) if (usd_wallet and usd_wallet.get("balance_inr")) else 0.0,
                    "inr_available": float(usd_wallet.get("available_balance_inr", 0)) if (usd_wallet and usd_wallet.get("available_balance_inr")) else 0.0,
                    "portfolio_margin": float(usd_wallet.get("portfolio_margin", 0)) if usd_wallet else 0.0,
                    "blocked_margin": float(usd_wallet.get("blocked_margin", 0)) if usd_wallet else 0.0
                }
            except Exception:
                return {
                    "usd_balance": 0.0, "usd_available": 0.0, "inr_balance": 0.0, "inr_available": 0.0,
                    "portfolio_margin": 0.0, "blocked_margin": 0.0
                }

        def _fetch_orders():
            return fetch_formatted_live_orders(client, acct=acct)

        ws_mgr = get_ws_manager()

        # Concurrent Phase 1: Fetch Positions, Wallet, and Orders in parallel
        with ThreadPoolExecutor(max_workers=3) as executor:
            fut_pos = executor.submit(_fetch_positions)
            fut_wal = executor.submit(_fetch_wallet)
            fut_ord = executor.submit(_fetch_orders)

            raw_positions = fut_pos.result()
            wallet_summary = fut_wal.result()
            formatted_orders = fut_ord.result()

        # Server timestamp: from live WebSocket BTC quote or high-res system clock
        delta_server_ts = time.time()
        if ws_mgr:
            btc_q = ws_mgr.get_latest_quote("BTCUSD")
            if btc_q and btc_q.get("timestamp"):
                delta_server_ts = float(btc_q.get("timestamp"))

        # Extract active positions (size != 0) and detect margin mode
        active_positions = []
        margin_mode_detected = None
        for pos in raw_positions:
            if not margin_mode_detected and pos.get("margin_mode"):
                margin_mode_detected = str(pos.get("margin_mode")).upper()
            try:
                if float(pos.get("size", 0)) != 0:
                    active_positions.append(pos)
            except (ValueError, TypeError):
                pass

        if margin_mode_detected:
            global _MARGIN_MODE_CACHE
            _MARGIN_MODE_CACHE = {"mode": margin_mode_detected, "account": acct, "ts": time.time()}

        # Phase 2: High-speed ticker resolution using WebSocket cache first, parallel REST fallback
        needed_symbols = []
        for pos in active_positions:
            sym = pos.get("product_symbol") or (pos.get("product") or {}).get("symbol")
            if sym and sym not in needed_symbols:
                needed_symbols.append(sym)

        # Proactively subscribe WebSocket stream to these active position symbols
        if ws_mgr and hasattr(ws_mgr, "subscribe_symbols") and needed_symbols:
            try:
                ws_mgr.subscribe_symbols(needed_symbols)
            except Exception:
                pass

        tickers_map = {}
        missing_symbols = []

        for sym in needed_symbols:
            found = False
            if ws_mgr:
                q = ws_mgr.get_latest_quote(sym)
                if q and (q.get("ltp") is not None or q.get("mark_price") is not None):
                    tickers_map[sym] = {
                        "close": q.get("ltp") or q.get("close"),
                        "mark_price": q.get("mark_price"),
                        "spot_price": q.get("spot_price"),
                        "quotes": {
                            "best_bid": q.get("bid"),
                            "best_ask": q.get("ask")
                        }
                    }
                    found = True
            if not found:
                missing_symbols.append(sym)

        # Fetch missing tickers concurrently
        if missing_symbols:
            def _fetch_single_ticker(s):
                try:
                    return s, client.get_ticker(s)
                except Exception:
                    return s, None

            with ThreadPoolExecutor(max_workers=min(len(missing_symbols), 8)) as t_exec:
                for s, t_obj in t_exec.map(_fetch_single_ticker, missing_symbols):
                    if t_obj:
                        tickers_map[s] = t_obj

        # Enrich active positions with metrics
        enriched_positions = []
        total_unrealized_pnl = 0.0
        total_realized_pnl = 0.0
        total_notional = 0.0
        longs_count = 0
        shorts_count = 0

        for pos in active_positions:
            sym = pos.get("product_symbol") or (pos.get("product") or {}).get("symbol")
            ticker = tickers_map.get(sym)
            metrics = calculate_position_metrics(pos, ticker=ticker)
            enriched_positions.append(metrics)
            total_unrealized_pnl += metrics["unrealized_pnl"]
            total_realized_pnl += metrics["realized_pnl"]
            total_notional += metrics["notional_usd"]
            if metrics["side"] == "LONG":
                longs_count += 1
            elif metrics["side"] == "SHORT":
                shorts_count += 1

        creds = load_credentials()
        base_url = creds.get("base_url", "https://api.india.delta.exchange")
        env_label = "India Production" if "api.india" in base_url else ("Testnet" if "testnet" in base_url else "Global Production")

        # Live conversion rate
        usd_bal = wallet_summary.get("usd_balance", 0)
        inr_bal = wallet_summary.get("inr_balance", 0)
        usd_to_inr_rate = round(inr_bal / usd_bal, 2) if (usd_bal > 0 and inr_bal > 0) else 85.0
        if usd_to_inr_rate > 0:
            global _CACHED_USD_INR_RATE
            _CACHED_USD_INR_RATE = usd_to_inr_rate

        resolved_margin_mode = margin_mode_detected or get_current_margin_mode(account=acct)

        return jsonify({
            "success": True,
            "server_timestamp": delta_server_ts,
            "environment": env_label,
            "base_url": base_url,
            "usd_to_inr_rate": usd_to_inr_rate,
            "margin_mode": resolved_margin_mode,
            "summary": {
                "total_open_positions": len(enriched_positions),
                "longs_count": longs_count,
                "shorts_count": shorts_count,
                "total_unrealized_pnl": round(total_unrealized_pnl, 4),
                "total_realized_pnl": round(total_realized_pnl, 4),
                "total_notional_usd": round(total_notional, 2),
                "all_positions_count": len(raw_positions)
            },
            "wallet": wallet_summary,
            "positions": enriched_positions,
            "orders": formatted_orders,
            "orders_count": len(formatted_orders)
        })

    except Exception as e:
        return jsonify({
            "success": False,
            "error": str(e)
        }), 500


# ==============================================================================
# MULTI-LEG & 1-CLICK TRADING API ROUTES
# ==============================================================================

@app.route("/api/products/search", methods=["GET"])
def search_products():
    """
    Returns available tradable products filtered by underlying (BTC, ETH, etc.) or contract type.
    """
    try:
        client = get_client()
        underlying = request.args.get("underlying", "").upper()
        contract_type = request.args.get("contract_type", "").lower()
        query = request.args.get("q", "").lower()

        all_prods = get_all_products(client)
        matched = []

        for p in all_prods:
            sym = p.get("symbol", "")
            c_type = (p.get("contract_type") or "").lower()
            u_asset = (p.get("underlying_asset") or {}).get("symbol", "").upper()

            if underlying and u_asset != underlying and underlying not in sym.upper():
                continue
            if contract_type and contract_type not in c_type:
                continue
            if query and query not in sym.lower() and query not in str(p.get("id")):
                continue

            matched.append({
                "id": p.get("id"),
                "symbol": sym,
                "contract_type": p.get("contract_type"),
                "strike_price": float(p.get("strike_price") or 0) if p.get("strike_price") else None,
                "settlement_time": p.get("settlement_time"),
                "tick_size": float(p.get("tick_size") or 0.5),
                "contract_value": float(p.get("contract_value") or 1.0),
                "underlying_asset": u_asset,
                "state": p.get("state", "active")
            })

        return jsonify({
            "success": True,
            "count": len(matched),
            "products": matched[:200]
        })
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/ticker", methods=["GET"])
def get_ticker_live():
    """
    Ultra-fast live ticker endpoint served directly from memory WebSocket cache or REST fallback.
    """
    try:
        symbol = request.args.get("symbol", "").upper()
        underlying = request.args.get("underlying", "").upper()
        if not symbol and underlying:
            symbol = f"{underlying}USD"
        if not symbol:
            symbol = "BTCUSD"

        # 1. Check WebSocket memory cache first (0ms instantaneous response)
        ws_mgr = get_ws_manager()
        ws_quote = ws_mgr.get_latest_quote(symbol) if ws_mgr else {}
        if ws_quote and (ws_quote.get("ltp") or ws_quote.get("spot_price") or ws_quote.get("mark_price")):
            ltp = float(ws_quote.get("ltp") or 0.0)
            mark_price = float(ws_quote.get("mark_price") or 0.0)
            spot_price = float(ws_quote.get("spot_price") or 0.0)
            underlying_price = spot_price if spot_price > 0 else (ltp if ltp > 0 else mark_price)
            contract_val = 0.001 if "BTC" in symbol else (0.01 if "ETH" in symbol else 1.0)
            now_ts = ws_quote.get("timestamp") or time.time()

            return jsonify({
                "success": True,
                "symbol": symbol,
                "underlying_price": underlying_price,
                "spot_price": spot_price if spot_price > 0 else underlying_price,
                "futures_price": ltp if ltp > 0 else (mark_price if mark_price > 0 else spot_price),
                "ltp": ltp,
                "mark_price": mark_price,
                "contract_value": contract_val,
                "timestamp": now_ts,
                "server_timestamp": now_ts,
                "source": "websocket"
            })

        # 2. REST API fallback if quote not yet populated
        client = get_client()
        ticker = client.get_ticker(symbol)
        if not ticker:
            return jsonify({"success": False, "error": "Ticker not found"}), 404

        ltp = float(ticker.get("close") or 0.0)
        mark_price = float(ticker.get("mark_price") or 0.0)
        spot_price = float(ticker.get("spot_price") or 0.0)
        contract_value = float(ticker.get("contract_value") or (0.001 if "BTC" in symbol else (0.01 if "ETH" in symbol else 1.0)))
        underlying_price = spot_price if spot_price > 0 else (ltp if ltp > 0 else mark_price)

        delta_raw_ts = ticker.get("timestamp")
        delta_server_ts = float(delta_raw_ts) / 1e6 if delta_raw_ts else time.time()

        return jsonify({
            "success": True,
            "symbol": symbol,
            "underlying_price": underlying_price,
            "spot_price": spot_price if spot_price > 0 else underlying_price,
            "futures_price": ltp if ltp > 0 else (mark_price if mark_price > 0 else spot_price),
            "ltp": ltp,
            "mark_price": mark_price,
            "contract_value": contract_value,
            "timestamp": delta_server_ts,
            "server_timestamp": delta_server_ts,
            "source": "rest"
        })
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/tickers/batch", methods=["GET", "POST"])
def get_tickers_batch():
    """
    Fetches live quotes/tickers for a list of symbols (e.g. multi-leg symbols).
    """
    try:
        symbols_param = request.args.get("symbols", "")
        symbols = []
        if request.is_json:
            data = request.get_json(silent=True) or {}
            symbols = data.get("symbols", [])
        if not symbols and symbols_param:
            symbols = [s.strip().upper() for s in symbols_param.split(",") if s.strip()]

        if not symbols:
            return jsonify({"success": True, "tickers": {}})

        ws_mgr = get_ws_manager()
        client = get_client()
        result = {}

        if ws_mgr and hasattr(ws_mgr, "subscribe_symbols") and len(symbols) <= 20:
            ws_mgr.subscribe_symbols(symbols)

        # Pre-fetch bulk tickers from REST for fallback if needed
        rest_tickers_map = {}
        try:
            bulk = client.get_tickers() or []
            for t in bulk:
                if t and t.get("symbol"):
                    rest_tickers_map[t["symbol"].upper()] = t
        except Exception:
            pass

        for sym in symbols:
            sym_upper = sym.upper()
            ws_quote = ws_mgr.get_latest_quote(sym_upper) if ws_mgr else {}
            rest_ticker = rest_tickers_map.get(sym_upper) or {}
            quotes = rest_ticker.get("quotes") or {}

            # Prioritize ws_quote then fallback to rest_ticker
            ltp = None
            if ws_quote.get("ltp") is not None and float(ws_quote.get("ltp") or 0) > 0:
                ltp = float(ws_quote["ltp"])
            elif rest_ticker.get("close") is not None:
                ltp = float(rest_ticker["close"])
            elif quotes.get("best_bid") is not None:
                ltp = float(quotes["best_bid"])

            mark_price = None
            if ws_quote.get("mark_price") is not None and float(ws_quote.get("mark_price") or 0) > 0:
                mark_price = float(ws_quote["mark_price"])
            elif rest_ticker.get("mark_price") is not None:
                mark_price = float(rest_ticker["mark_price"])

            bid = None
            if ws_quote.get("bid") is not None and float(ws_quote.get("bid") or 0) > 0:
                bid = float(ws_quote["bid"])
            elif quotes.get("best_bid") is not None:
                bid = float(quotes["best_bid"])

            ask = None
            if ws_quote.get("ask") is not None and float(ws_quote.get("ask") or 0) > 0:
                ask = float(ws_quote["ask"])
            elif quotes.get("best_ask") is not None:
                ask = float(quotes["best_ask"])

            vol = None
            if ws_quote.get("volume") is not None and float(ws_quote.get("volume") or 0) > 0:
                vol = float(ws_quote["volume"])
            elif rest_ticker.get("volume") is not None:
                vol = float(rest_ticker["volume"])

            oi = None
            if ws_quote.get("oi") is not None and float(ws_quote.get("oi") or 0) > 0:
                oi = float(ws_quote["oi"])
            elif rest_ticker.get("oi") is not None or rest_ticker.get("oi_value") is not None:
                oi = float(rest_ticker.get("oi") or rest_ticker.get("oi_value") or 0.0)

            result[sym_upper] = {
                "symbol": sym_upper,
                "ltp": ltp,
                "mark_price": mark_price or 0.0,
                "bid": bid,
                "ask": ask,
                "volume": vol or 0.0,
                "oi": oi or 0.0,
                "source": "websocket" if ws_quote.get("ltp") else "rest"
            }

        return jsonify({"success": True, "tickers": result})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/master/status", methods=["GET"])
def get_master_scrip_status():
    """
    Returns current master scrips cache status, product counts, and last exchange sync timestamp.
    """
    try:
        status = get_master_status()
        return jsonify(status)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/master/refresh", methods=["GET", "POST"])
def refresh_master_scrips():
    """
    Forces immediate fresh download and sync of master scrips from Delta Exchange.
    """
    try:
        client = get_client(require_auth=False)
        res = sync_master_scrips(client=client, force=True)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/options/expiries", methods=["GET"])
def get_options_expiries():
    """
    Fetches available expiration dates, strikes, contract value, and underlying asset prices.
    """
    try:
        client = get_client(require_auth=False)
        underlying = request.args.get("underlying", "BTC").strip().upper()
        if underlying not in ["BTC", "ETH"]:
            return jsonify({
                "success": False,
                "error": f"Option contracts are only available for BTC and ETH on Delta Exchange. '{underlying}' has no option contracts.",
                "underlying": underlying,
                "expiries": []
            }), 400

        data = get_options_expiries_and_strikes(underlying=underlying, client=client)
        return jsonify({
            "success": True,
            **data
        })
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/options/chain", methods=["GET"])
def get_options_chain():
    """
    Fetches full live option chain matrix (Calls & Puts) for specified underlying and expiry.
    """
    try:
        client = get_client(require_auth=False)
        underlying = request.args.get("underlying", "BTC").strip().upper()
        if underlying not in ["BTC", "ETH"]:
            return jsonify({
                "success": False,
                "error": f"Option contracts are only available for BTC and ETH on Delta Exchange. '{underlying}' has no option contracts.",
                "underlying": underlying,
                "chain": [],
                "expiries": []
            }), 400

        expiry = request.args.get("expiry", None)
        data = get_option_chain_data(underlying=underlying, expiry=expiry, client=client)

        # Enrich with WebSocket cache quotes if available without overwriting non-null data
        ws_mgr = get_ws_manager()
        if ws_mgr and data.get("chain"):
            symbols_to_sub = []
            for row in data["chain"]:
                for side_key in ("call", "put"):
                    contract = row.get(side_key)
                    if contract and contract.get("symbol"):
                        sym = contract["symbol"]
                        symbols_to_sub.append(sym)
                        q = ws_mgr.get_latest_quote(sym)
                        if q:
                            if q.get("ltp") is not None and float(q.get("ltp") or 0) > 0:
                                contract["ltp"] = float(q["ltp"])
                            if q.get("mark_price") is not None and float(q.get("mark_price") or 0) > 0:
                                contract["mark_price"] = float(q["mark_price"])
                            if q.get("bid") is not None and float(q.get("bid") or 0) > 0:
                                contract["best_bid"] = float(q["bid"])
                            if q.get("ask") is not None and float(q.get("ask") or 0) > 0:
                                contract["best_ask"] = float(q["ask"])
                            if q.get("volume") is not None and float(q.get("volume") or 0) > 0:
                                contract["volume"] = float(q["volume"])
                            if q.get("oi") is not None and float(q.get("oi") or 0) > 0:
                                contract["open_interest"] = float(q["oi"])

            # Do not bulk-subscribe all 100+ option chain strikes to DeltaWS-Manager (prevents ~50% WS CPU overhead);
            # Option Chain already reads live bulk tickers via get_cached_bulk_tickers().

        return jsonify(data)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


_MM_STRIKES_HTTP_CACHE = {}
_MM_STRIKES_HTTP_LOCK = threading.Lock()
_LAST_MM_HTTP_REQ_TS = 0.0


def _compute_and_cache_mm_strikes(
    underlying: str,
    expiry,
    min_bid: float | None,
    min_ticks: float | None,
    min_edge: float | None,
    min_oi_btc: float | None,
    min_oi_eth: float | None,
    max_cache_age: float = 5.0,
    include_all: bool = True,
) -> tuple[str | None, dict | None]:
    """Shared MM strikes evaluator & cache used by both /api/mm/strikes and _auto_trade_worker."""
    cache_key = (underlying, expiry or "ALL", min_bid, min_ticks, min_edge, min_oi_btc, min_oi_eth)
    now_ts = time.time()
    with _MM_STRIKES_HTTP_LOCK:
        cached_entry = _MM_STRIKES_HTTP_CACHE.get(cache_key)
        if cached_entry and (now_ts - cached_entry["ts"] < max_cache_age):
            return cached_entry["json"], cached_entry.get("data")

    client = get_client(require_auth=False)

    if underlying == "ALL":
        get_all_products(client)
        get_cached_bulk_tickers(client=client, max_age_seconds=min(2.0, max_cache_age))
        with ThreadPoolExecutor(max_workers=2) as executor:
            fut_btc = executor.submit(
                evaluate_mm_strikes,
                underlying="BTC",
                expiry=expiry,
                min_bid_price=min_bid,
                min_spread_ticks=min_ticks,
                min_net_edge_pct=min_edge,
                client=client,
                check_alerts=False,
                min_oi_value=min_oi_btc,
                include_all=include_all,
            )
            fut_eth = executor.submit(
                evaluate_mm_strikes,
                underlying="ETH",
                expiry=expiry,
                min_bid_price=min_bid,
                min_spread_ticks=min_ticks,
                min_net_edge_pct=min_edge,
                client=client,
                check_alerts=False,
                min_oi_value=min_oi_eth,
                include_all=include_all,
            )
            btc_data = fut_btc.result()
            eth_data = fut_eth.result()

        all_strikes = ((btc_data.get("all_strikes") or []) + (eth_data.get("all_strikes") or [])) if include_all else []
        qualified_strikes = (btc_data.get("qualified_strikes") or []) + (eth_data.get("qualified_strikes") or [])
        qualified_strikes.sort(
            key=lambda x: (
                x.get("qual_duration_sec") or 0.0,
                x.get("net_edge_pct", 0),
                x.get("spread_ticks", 0),
            ),
            reverse=True,
        )

        btc_sum = btc_data.get("summary") or {}
        eth_sum = eth_data.get("summary") or {}
        summary = {
            "total_scanned": btc_sum.get("total_scanned", 0) + eth_sum.get("total_scanned", 0),
            "total_qualified": len(qualified_strikes),
            "max_spread_ticks": max(btc_sum.get("max_spread_ticks", 0), eth_sum.get("max_spread_ticks", 0)),
            "max_net_edge_pct": max(btc_sum.get("max_net_edge_pct", 0), eth_sum.get("max_net_edge_pct", 0)),
        }

        merged_expiries = []
        seen_exp = {}
        for exp in (btc_data.get("expiries") or []) + (eth_data.get("expiries") or []):
            e_val = exp.get("expiry")
            if e_val:
                if e_val not in seen_exp:
                    exp_copy = dict(exp)
                    seen_exp[e_val] = exp_copy
                    merged_expiries.append(exp_copy)
                else:
                    seen_exp[e_val]["total_strikes"] = seen_exp[e_val].get("total_strikes", 0) + exp.get("total_strikes", 0)

        data = {
            "success": True,
            "underlying": "ALL",
            "selected_expiry": btc_data.get("selected_expiry") or eth_data.get("selected_expiry"),
            "spot_price": btc_data.get("spot_price", 0.0),
            "btc_spot": btc_data.get("spot_price", 0.0),
            "eth_spot": eth_data.get("spot_price", 0.0),
            "criteria": btc_data.get("criteria"),
            "summary": summary,
            "qualified_strikes": qualified_strikes,
            "all_strikes": all_strikes,
            "expiries": merged_expiries,
            "timestamp": time.time(),
        }
    else:
        single_min_oi = min_oi_btc if underlying == "BTC" else min_oi_eth
        data = evaluate_mm_strikes(
            underlying=underlying,
            expiry=expiry,
            min_bid_price=min_bid,
            min_spread_ticks=min_ticks,
            min_net_edge_pct=min_edge,
            client=client,
            check_alerts=False,
            min_oi_value=single_min_oi,
            include_all=include_all,
        )

    if not include_all:
        return None, data

    payload_json = app.json.dumps(data)
    with _MM_STRIKES_HTTP_LOCK:
        # Evict stale/excess filter cache entries to keep RAM bounded on 1 GB VMs
        if len(_MM_STRIKES_HTTP_CACHE) >= 3 and cache_key not in _MM_STRIKES_HTTP_CACHE:
            _MM_STRIKES_HTTP_CACHE.clear()
        _MM_STRIKES_HTTP_CACHE[cache_key] = {"ts": time.time(), "json": payload_json, "data": data}
    return payload_json, data


@app.route("/api/mm/strikes", methods=["GET"])
def get_market_making_strikes():
    """
    Fetches live option chain, applies Market Making Strike Selection Criteria
    (Spread, Mid, Net Edge, Net Edge %, Spread Ticks), and returns qualified strikes.
    Supports underlying="ALL", "BTC", or "ETH".
    """
    global _LAST_MM_HTTP_REQ_TS
    _LAST_MM_HTTP_REQ_TS = time.time()
    try:
        underlying = request.args.get("underlying", "ALL").strip().upper()
        if underlying not in ["ALL", "BTC", "ETH"]:
            return jsonify({
                "success": False,
                "error": f"Option contracts are only available for ALL, BTC and ETH on Delta Exchange. '{underlying}' has no option contracts.",
                "underlying": underlying,
                "all_strikes": [],
                "qualified_strikes": [],
                "expiries": []
            }), 400

        expiry = request.args.get("expiry", None)

        def _parse_float(val, fallback=None):
            try:
                return float(val) if val is not None and str(val).strip() != "" else fallback
            except (ValueError, TypeError):
                return fallback

        min_bid = _parse_float(request.args.get("min_bid"))
        min_ticks = _parse_float(request.args.get("min_ticks"))
        min_edge = _parse_float(request.args.get("min_edge"))
        min_oi_value = _parse_float(request.args.get("min_oi_value"), 0.0)
        min_oi_btc = _parse_float(request.args.get("min_oi_btc"), min_oi_value)
        min_oi_eth = _parse_float(request.args.get("min_oi_eth"), min_oi_value)

        payload_json, _ = _compute_and_cache_mm_strikes(
            underlying=underlying,
            expiry=expiry,
            min_bid=min_bid,
            min_ticks=min_ticks,
            min_edge=min_edge,
            min_oi_btc=min_oi_btc,
            min_oi_eth=min_oi_eth,
            max_cache_age=5.0,
        )
        return app.response_class(payload_json, mimetype="application/json")
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/mm/config", methods=["GET", "POST"])
def market_making_config():
    """
    GET: Returns Market Making criteria from .env configuration.
    POST: Persists updated criteria so both Web UI and 24/7 Telegram scanner use the exact same filters.
    """
    try:
        if request.method == "POST":
            data = request.get_json() or {}
            def _opt_float(key):
                v = data.get(key)
                if v is None or str(v).strip() == "":
                    return None
                return float(v)

            cfg = update_mm_config(
                min_bid_price=_opt_float("min_bid_price"),
                min_spread_ticks=_opt_float("min_spread_ticks"),
                min_net_edge_pct=_opt_float("min_net_edge_pct"),
                min_oi_btc=_opt_float("min_oi_btc"),
                min_oi_eth=_opt_float("min_oi_eth")
            )
            return jsonify({"success": True, "config": cfg})

        cfg = get_mm_config()
        return jsonify({"success": True, "config": cfg})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


# ==============================================================================
# TELEGRAM NOTIFICATIONS CONFIGURATION API
# ==============================================================================

@app.route("/api/telegram/config", methods=["GET"])
def get_telegram_settings():
    """
    Returns current Telegram alert configuration and threshold.
    """
    try:
        cfg = get_telegram_config()
        return jsonify({"success": True, "config": cfg})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/telegram/config", methods=["POST"])
def update_telegram_settings():
    """
    Updates Telegram alert threshold (seconds), enabled status, and credentials.
    """
    try:
        data = request.get_json() or {}
        bot_token = data.get("bot_token")
        chat_id = data.get("chat_id")
        notify_secs = data.get("notify_secs")
        enabled = data.get("enabled")

        updated = save_telegram_config(
            bot_token=bot_token if bot_token is not None else None,
            chat_id=chat_id if chat_id is not None else None,
            notify_secs=notify_secs,
            enabled=enabled
        )
        return jsonify({"success": True, "config": updated})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/telegram/test", methods=["POST"])
def test_telegram_settings():
    """
    Sends an instant verification message to Telegram chat.
    """
    try:
        data = request.get_json() or {}
        bot_token = data.get("bot_token")
        chat_id = data.get("chat_id")
        res = send_test_alert(bot_token=bot_token, chat_id=chat_id)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


# ==============================================================================
# USER PROFILE & AUTOMATION SETTINGS API
# ==============================================================================

_CACHED_USD_INR_RATE = 85.0


def _read_profile_sizing_from_env() -> dict:
    try:
        raw_btc = str(os.getenv("MM_LOT_SIZE_BTC", "1")).strip("'\" \t\r\n")
        lot_btc = max(1, int(raw_btc))
    except (ValueError, TypeError):
        lot_btc = 1

    try:
        raw_eth = str(os.getenv("MM_LOT_SIZE_ETH", "1")).strip("'\" \t\r\n")
        lot_eth = max(1, int(raw_eth))
    except (ValueError, TypeError):
        lot_eth = 1

    try:
        raw_c2c = str(os.getenv("MM_COST_TO_COST_TICKS", "2")).strip("'\" \t\r\n")
        c2c_ticks = max(0, int(raw_c2c))
    except (ValueError, TypeError):
        c2c_ticks = 2

    raw_mode = str(os.getenv("MM_SIZING_MODE", "fixed_lot")).strip("'\" \t\r\n").lower()
    sizing_mode = raw_mode if raw_mode in ("fixed_lot", "fixed_amount") else "fixed_lot"

    try:
        raw_amt = str(os.getenv("MM_FIXED_AMOUNT_INR", "100.0")).strip("'\" \t\r\n")
        fixed_amount_inr = max(1.0, float(raw_amt))
    except (ValueError, TypeError):
        fixed_amount_inr = 100.0

    raw_mc_en = str(os.getenv("MM_MARK_CAP_ENABLED", "true")).strip("'\" \t\r\n").lower()
    mark_cap_enabled = raw_mc_en in ("true", "1", "yes", "on")

    try:
        raw_mc_pct = str(os.getenv("MM_BUY_MARK_CAP_PCT", "0.90")).strip("'\" \t\r\n")
        buy_mark_cap_pct = float(raw_mc_pct)
        if buy_mark_cap_pct <= 0 or buy_mark_cap_pct > 1.5:
            buy_mark_cap_pct = 0.90
    except (ValueError, TypeError):
        buy_mark_cap_pct = 0.90

    raw_eg_en = str(os.getenv("MM_EDGE_GUARD_ENABLED", "true")).strip("'\" \t\r\n").lower()
    edge_guard_enabled = raw_eg_en in ("true", "1", "yes", "on")

    try:
        raw_eg_pause = str(os.getenv("MM_EDGE_PAUSE_PCT", "20.0")).strip("'\" \t\r\n")
        edge_pause_pct = max(0.0, float(raw_eg_pause))
    except (ValueError, TypeError):
        edge_pause_pct = 20.0

    try:
        raw_eg_resume = str(os.getenv("MM_EDGE_RESUME_PCT", "50.0")).strip("'\" \t\r\n")
        edge_resume_pct = max(edge_pause_pct, float(raw_eg_resume))
    except (ValueError, TypeError):
        edge_resume_pct = max(edge_pause_pct, 50.0)

    raw_tg_en = str(os.getenv("MM_TICK_GUARD_ENABLED", "true")).strip("'\" \t\r\n").lower()
    tick_guard_enabled = raw_tg_en in ("true", "1", "yes", "on")

    try:
        raw_tg_pause = str(os.getenv("MM_TICK_PAUSE_TICKS", "4.0")).strip("'\" \t\r\n")
        tick_pause_ticks = max(0.0, float(raw_tg_pause))
    except (ValueError, TypeError):
        tick_pause_ticks = 4.0

    try:
        raw_tg_resume = str(os.getenv("MM_TICK_RESUME_TICKS", "8.0")).strip("'\" \t\r\n")
        tick_resume_ticks = max(tick_pause_ticks, float(raw_tg_resume))
    except (ValueError, TypeError):
        tick_resume_ticks = max(tick_pause_ticks, 8.0)

    raw_auto_mode = str(os.getenv("MM_AUTO_SIZING_MODE", "fixed_amount")).strip("'\" \t\r\n").lower()
    auto_sizing_mode = raw_auto_mode if raw_auto_mode in ("fixed_lot", "fixed_amount") else "fixed_amount"

    try:
        auto_fixed_amount_inr = max(1.0, float(str(os.getenv("MM_AUTO_FIXED_AMOUNT_INR", "100")).strip("'\" \t\r\n")))
    except (ValueError, TypeError):
        auto_fixed_amount_inr = 100.0

    try:
        auto_lot_size_btc = max(1, int(str(os.getenv("MM_AUTO_LOT_SIZE_BTC", str(lot_btc))).strip("'\" \t\r\n")))
    except (ValueError, TypeError):
        auto_lot_size_btc = lot_btc

    try:
        auto_lot_size_eth = max(1, int(str(os.getenv("MM_AUTO_LOT_SIZE_ETH", str(lot_eth))).strip("'\" \t\r\n")))
    except (ValueError, TypeError):
        auto_lot_size_eth = lot_eth

    try:
        auto_wait_seconds = max(0, int(str(os.getenv("MM_AUTO_WAIT_SECONDS", "10")).strip("'\" \t\r\n")))
    except (ValueError, TypeError):
        auto_wait_seconds = 10

    try:
        auto_max_concurrent = max(1, int(str(os.getenv("MM_AUTO_MAX_CONCURRENT", "5")).strip("'\" \t\r\n")))
    except (ValueError, TypeError):
        auto_max_concurrent = 5

    try:
        auto_cooldown_seconds = max(0, int(str(os.getenv("MM_AUTO_COOLDOWN_SECONDS", "60")).strip("'\" \t\r\n")))
    except (ValueError, TypeError):
        auto_cooldown_seconds = 60

    try:
        auto_paused_cancel_sec = max(0, int(str(os.getenv("MM_AUTO_PAUSED_CANCEL_SEC", "180")).strip("'\" \t\r\n")))
    except (ValueError, TypeError):
        auto_paused_cancel_sec = 180

    raw_auto_stop_partial = str(os.getenv("MM_AUTO_PAUSED_STOP_PARTIAL", "false")).strip("'\" \t\r\n").lower()
    auto_paused_stop_partial = raw_auto_stop_partial in ("true", "1", "yes", "on")

    raw_pp_en = str(os.getenv("MM_PINGPONG_ENABLED", "true")).strip("'\" \t\r\n").lower()
    pingpong_enabled = raw_pp_en in ("true", "1", "yes", "on")
    try:
        pingpong_max_up_moves = max(2, int(float(str(os.getenv("MM_PINGPONG_MAX_UP_MOVES", "3")).strip("'\" \t\r\n"))))
    except (ValueError, TypeError):
        pingpong_max_up_moves = 3
    try:
        pingpong_window_sec = max(3, int(float(str(os.getenv("MM_PINGPONG_WINDOW_SEC", "45")).strip("'\" \t\r\n"))))
    except (ValueError, TypeError):
        pingpong_window_sec = 45
    try:
        pingpong_freeze_sec = max(5, int(float(str(os.getenv("MM_PINGPONG_FREEZE_SEC", "45")).strip("'\" \t\r\n"))))
    except (ValueError, TypeError):
        pingpong_freeze_sec = 45

    raw_pp_drop = str(os.getenv("MM_PINGPONG_DROP_SECOND_BID", "true")).strip("'\" \t\r\n").lower()
    pingpong_drop_second_bid = raw_pp_drop in ("true", "1", "yes", "on")

    return {
        "lot_size_btc": lot_btc,
        "lot_size_eth": lot_eth,
        "cost_to_cost_ticks": c2c_ticks,
        "sizing_mode": sizing_mode,
        "fixed_amount_inr": fixed_amount_inr,
        "usd_to_inr_rate": _CACHED_USD_INR_RATE,
        "mark_cap_enabled": mark_cap_enabled,
        "buy_mark_cap_pct": buy_mark_cap_pct,
        "edge_guard_enabled": edge_guard_enabled,
        "edge_pause_pct": edge_pause_pct,
        "edge_resume_pct": edge_resume_pct,
        "tick_guard_enabled": tick_guard_enabled,
        "tick_pause_ticks": tick_pause_ticks,
        "tick_resume_ticks": tick_resume_ticks,
        "auto_sizing_mode": auto_sizing_mode,
        "auto_fixed_amount_inr": auto_fixed_amount_inr,
        "auto_lot_size_btc": auto_lot_size_btc,
        "auto_lot_size_eth": auto_lot_size_eth,
        "auto_wait_seconds": auto_wait_seconds,
        "auto_max_concurrent": auto_max_concurrent,
        "auto_cooldown_seconds": auto_cooldown_seconds,
        "auto_paused_cancel_sec": auto_paused_cancel_sec,
        "auto_paused_stop_partial": auto_paused_stop_partial,
        "pingpong_enabled": pingpong_enabled,
        "pingpong_max_up_moves": pingpong_max_up_moves,
        "pingpong_window_sec": pingpong_window_sec,
        "pingpong_freeze_sec": pingpong_freeze_sec,
        "pingpong_drop_second_bid": pingpong_drop_second_bid,
    }


@app.route("/api/settings/profile", methods=["GET"])
def get_profile_settings():
    """
    Returns user profile trading settings: BTC & ETH auto-trade lot sizes, cost-to-cost tick cushion, and Telegram settings.
    """
    try:
        from dotenv import load_dotenv
        load_dotenv(dotenv_path=BASE_DIR / ".env", override=True)
        sizing = _read_profile_sizing_from_env()
        tg_cfg = get_telegram_config()

        resp = jsonify({
            "success": True,
            **sizing,
            "telegram": tg_cfg
        })
        resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        resp.headers["Pragma"] = "no-cache"
        resp.headers["Expires"] = "0"
        return resp
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/settings/profile", methods=["POST"])
def update_profile_settings():
    """
    Updates user profile: saves BTC & ETH lot sizes, cost-to-cost ticks, and Telegram settings to .env.
    """
    try:
        from dotenv import set_key
        env_file = str(BASE_DIR / ".env")
        data = request.get_json() or {}
        
        lot_btc = data.get("lot_size_btc")
        lot_eth = data.get("lot_size_eth")
        c2c_ticks = data.get("cost_to_cost_ticks")
        sizing_mode = data.get("sizing_mode")
        fixed_amount_inr = data.get("fixed_amount_inr")
        mark_cap_enabled = data.get("mark_cap_enabled")
        buy_mark_cap_pct = data.get("buy_mark_cap_pct")
        edge_guard_enabled = data.get("edge_guard_enabled")
        edge_pause_pct = data.get("edge_pause_pct")
        edge_resume_pct = data.get("edge_resume_pct")
        tick_guard_enabled = data.get("tick_guard_enabled")
        tick_pause_ticks = data.get("tick_pause_ticks")
        tick_resume_ticks = data.get("tick_resume_ticks")
        auto_sizing_mode = data.get("auto_sizing_mode")
        auto_fixed_amount_inr = data.get("auto_fixed_amount_inr")
        auto_lot_size_btc = data.get("auto_lot_size_btc")
        auto_lot_size_eth = data.get("auto_lot_size_eth")
        auto_wait_seconds = data.get("auto_wait_seconds")
        auto_max_concurrent = data.get("auto_max_concurrent")
        auto_cooldown_seconds = data.get("auto_cooldown_seconds")
        auto_paused_cancel_sec = data.get("auto_paused_cancel_sec")
        auto_paused_stop_partial = data.get("auto_paused_stop_partial")
        pingpong_enabled = data.get("pingpong_enabled")
        pingpong_max_up_moves = data.get("pingpong_max_up_moves")
        pingpong_window_sec = data.get("pingpong_window_sec")
        pingpong_freeze_sec = data.get("pingpong_freeze_sec")
        pingpong_drop_second_bid = data.get("pingpong_drop_second_bid")
        
        if lot_btc is not None:
            try:
                val_btc = max(1, int(str(lot_btc).strip("'\" \t\r\n")))
                try:
                    set_key(env_file, "MM_LOT_SIZE_BTC", str(val_btc), quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_LOT_SIZE_BTC", str(val_btc))
                os.environ["MM_LOT_SIZE_BTC"] = str(val_btc)
            except (ValueError, TypeError):
                pass
                
        if lot_eth is not None:
            try:
                val_eth = max(1, int(str(lot_eth).strip("'\" \t\r\n")))
                try:
                    set_key(env_file, "MM_LOT_SIZE_ETH", str(val_eth), quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_LOT_SIZE_ETH", str(val_eth))
                os.environ["MM_LOT_SIZE_ETH"] = str(val_eth)
            except (ValueError, TypeError):
                pass

        if c2c_ticks is not None:
            try:
                val_c2c = max(0, int(str(c2c_ticks).strip("'\" \t\r\n")))
                try:
                    set_key(env_file, "MM_COST_TO_COST_TICKS", str(val_c2c), quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_COST_TO_COST_TICKS", str(val_c2c))
                os.environ["MM_COST_TO_COST_TICKS"] = str(val_c2c)
            except (ValueError, TypeError):
                pass

        if sizing_mode is not None:
            mode_clean = str(sizing_mode).strip("'\" \t\r\n").lower()
            if mode_clean in ("fixed_lot", "fixed_amount"):
                try:
                    set_key(env_file, "MM_SIZING_MODE", mode_clean, quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_SIZING_MODE", mode_clean)
                os.environ["MM_SIZING_MODE"] = mode_clean

        if fixed_amount_inr is not None:
            try:
                val_amt = round(max(1.0, float(str(fixed_amount_inr).strip("'\" \t\r\n"))), 2)
                try:
                    set_key(env_file, "MM_FIXED_AMOUNT_INR", str(val_amt), quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_FIXED_AMOUNT_INR", str(val_amt))
                os.environ["MM_FIXED_AMOUNT_INR"] = str(val_amt)
            except (ValueError, TypeError):
                pass

        if mark_cap_enabled is not None:
            mc_str = "true" if str(mark_cap_enabled).strip().lower() in ("true", "1", "yes", "on") else "false"
            try:
                set_key(env_file, "MM_MARK_CAP_ENABLED", mc_str, quote_mode="never")
            except TypeError:
                set_key(env_file, "MM_MARK_CAP_ENABLED", mc_str)
            os.environ["MM_MARK_CAP_ENABLED"] = mc_str

        if buy_mark_cap_pct is not None:
            try:
                val_mc = round(min(1.5, max(0.10, float(str(buy_mark_cap_pct).strip("'\" \t\r\n")))), 2)
                try:
                    set_key(env_file, "MM_BUY_MARK_CAP_PCT", str(val_mc), quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_BUY_MARK_CAP_PCT", str(val_mc))
                os.environ["MM_BUY_MARK_CAP_PCT"] = str(val_mc)
            except (ValueError, TypeError):
                pass

        if edge_guard_enabled is not None:
            eg_str = "true" if str(edge_guard_enabled).strip().lower() in ("true", "1", "yes", "on") else "false"
            try:
                set_key(env_file, "MM_EDGE_GUARD_ENABLED", eg_str, quote_mode="never")
            except TypeError:
                set_key(env_file, "MM_EDGE_GUARD_ENABLED", eg_str)
            os.environ["MM_EDGE_GUARD_ENABLED"] = eg_str

        if edge_pause_pct is not None:
            try:
                val_ep = round(max(0.0, float(str(edge_pause_pct).strip("'\" \t\r\n"))), 2)
                try:
                    set_key(env_file, "MM_EDGE_PAUSE_PCT", str(val_ep), quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_EDGE_PAUSE_PCT", str(val_ep))
                os.environ["MM_EDGE_PAUSE_PCT"] = str(val_ep)
            except (ValueError, TypeError):
                pass

        if edge_resume_pct is not None:
            try:
                cur_ep = float(os.getenv("MM_EDGE_PAUSE_PCT", "20.0") or 20.0)
                val_er = round(max(cur_ep, float(str(edge_resume_pct).strip("'\" \t\r\n"))), 2)
                try:
                    set_key(env_file, "MM_EDGE_RESUME_PCT", str(val_er), quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_EDGE_RESUME_PCT", str(val_er))
                os.environ["MM_EDGE_RESUME_PCT"] = str(val_er)
            except (ValueError, TypeError):
                pass

        if tick_guard_enabled is not None:
            tg_str = "true" if str(tick_guard_enabled).strip().lower() in ("true", "1", "yes", "on") else "false"
            try:
                set_key(env_file, "MM_TICK_GUARD_ENABLED", tg_str, quote_mode="never")
            except TypeError:
                set_key(env_file, "MM_TICK_GUARD_ENABLED", tg_str)
            os.environ["MM_TICK_GUARD_ENABLED"] = tg_str

        if tick_pause_ticks is not None:
            try:
                val_tp = round(max(0.0, float(str(tick_pause_ticks).strip("'\" \t\r\n"))), 2)
                try:
                    set_key(env_file, "MM_TICK_PAUSE_TICKS", str(val_tp), quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_TICK_PAUSE_TICKS", str(val_tp))
                os.environ["MM_TICK_PAUSE_TICKS"] = str(val_tp)
            except (ValueError, TypeError):
                pass

        if tick_resume_ticks is not None:
            try:
                cur_tp = float(os.getenv("MM_TICK_PAUSE_TICKS", "4.0") or 4.0)
                val_tr = round(max(cur_tp, float(str(tick_resume_ticks).strip("'\" \t\r\n"))), 2)
                try:
                    set_key(env_file, "MM_TICK_RESUME_TICKS", str(val_tr), quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_TICK_RESUME_TICKS", str(val_tr))
                os.environ["MM_TICK_RESUME_TICKS"] = str(val_tr)
            except (ValueError, TypeError):
                pass

        if auto_sizing_mode is not None:
            am_clean = str(auto_sizing_mode).strip("'\" \t\r\n").lower()
            if am_clean in ("fixed_lot", "fixed_amount"):
                try:
                    set_key(env_file, "MM_AUTO_SIZING_MODE", am_clean, quote_mode="never")
                except TypeError:
                    set_key(env_file, "MM_AUTO_SIZING_MODE", am_clean)
                os.environ["MM_AUTO_SIZING_MODE"] = am_clean

        for env_key, raw_val, is_float, min_val in [
            ("MM_AUTO_FIXED_AMOUNT_INR", auto_fixed_amount_inr, True, 1.0),
            ("MM_AUTO_LOT_SIZE_BTC", auto_lot_size_btc, False, 1),
            ("MM_AUTO_LOT_SIZE_ETH", auto_lot_size_eth, False, 1),
            ("MM_AUTO_WAIT_SECONDS", auto_wait_seconds, False, 0),
            ("MM_AUTO_MAX_CONCURRENT", auto_max_concurrent, False, 1),
            ("MM_AUTO_COOLDOWN_SECONDS", auto_cooldown_seconds, False, 0),
            ("MM_AUTO_PAUSED_CANCEL_SEC", auto_paused_cancel_sec, False, 0),
            ("MM_PINGPONG_MAX_UP_MOVES", pingpong_max_up_moves, False, 2),
            ("MM_PINGPONG_WINDOW_SEC", pingpong_window_sec, False, 3),
            ("MM_PINGPONG_FREEZE_SEC", pingpong_freeze_sec, False, 5),
        ]:
            if raw_val is not None:
                try:
                    v = round(max(min_val, float(str(raw_val).strip("'\" \t\r\n"))), 2) if is_float else max(min_val, int(float(str(raw_val).strip("'\" \t\r\n"))))
                    try:
                        set_key(env_file, env_key, str(v), quote_mode="never")
                    except TypeError:
                        set_key(env_file, env_key, str(v))
                    os.environ[env_key] = str(v)
                except (ValueError, TypeError):
                    pass

        if auto_paused_stop_partial is not None:
            sp_str = "true" if str(auto_paused_stop_partial).strip().lower() in ("true", "1", "yes", "on") else "false"
            try:
                set_key(env_file, "MM_AUTO_PAUSED_STOP_PARTIAL", sp_str, quote_mode="never")
            except TypeError:
                set_key(env_file, "MM_AUTO_PAUSED_STOP_PARTIAL", sp_str)
            os.environ["MM_AUTO_PAUSED_STOP_PARTIAL"] = sp_str

        if pingpong_enabled is not None:
            pp_str = "true" if str(pingpong_enabled).strip().lower() in ("true", "1", "yes", "on") else "false"
            try:
                set_key(env_file, "MM_PINGPONG_ENABLED", pp_str, quote_mode="never")
            except TypeError:
                set_key(env_file, "MM_PINGPONG_ENABLED", pp_str)
            os.environ["MM_PINGPONG_ENABLED"] = pp_str

        if pingpong_drop_second_bid is not None:
            ppd_str = "true" if str(pingpong_drop_second_bid).strip().lower() in ("true", "1", "yes", "on") else "false"
            try:
                set_key(env_file, "MM_PINGPONG_DROP_SECOND_BID", ppd_str, quote_mode="never")
            except TypeError:
                set_key(env_file, "MM_PINGPONG_DROP_SECOND_BID", ppd_str)
            os.environ["MM_PINGPONG_DROP_SECOND_BID"] = ppd_str

        # Update Telegram settings if provided
        tg_updated = save_telegram_config(
            bot_token=data.get("bot_token"),
            chat_id=data.get("chat_id"),
            notify_secs=data.get("notify_secs"),
            enabled=data.get("enabled")
        )

        sizing = _read_profile_sizing_from_env()
        resp = jsonify({
            "success": True,
            **sizing,
            "telegram": tg_updated
        })
        resp.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
        resp.headers["Pragma"] = "no-cache"
        resp.headers["Expires"] = "0"
        return resp
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


# ==============================================================================
# ACCOUNT SWITCHING API (Main vs Sub Account)
# ==============================================================================

# Margin Mode Caching
_MARGIN_MODE_CACHE = {"mode": None, "account": None, "ts": 0}

def get_current_margin_mode(account=None, force_refresh=False):
    """
    Returns the active account's Delta Exchange margin mode (e.g. PORTFOLIO, ISOLATED).
    Uses a 30s TTL cache to avoid repetitive REST roundtrips.
    """
    global _MARGIN_MODE_CACHE
    creds = load_credentials()
    active_acct = account or creds.get("active_account", "main")
    now = time.time()

    if not force_refresh and _MARGIN_MODE_CACHE["mode"] and _MARGIN_MODE_CACHE["account"] == active_acct and (now - _MARGIN_MODE_CACHE["ts"] < 30):
        return _MARGIN_MODE_CACHE["mode"]

    try:
        client = get_client(account=active_acct)
        prof = client.request("GET", "/v2/profile", auth=True)
        if prof and prof.status_code == 200:
            p_data = prof.json().get("result", {})
            mode = str(p_data.get("margin_mode") or "PORTFOLIO").upper()
            _MARGIN_MODE_CACHE = {"mode": mode, "account": active_acct, "ts": now}
            return mode
    except Exception as e:
        logger.warning(f"Error fetching profile margin mode: {e}")

    return _MARGIN_MODE_CACHE.get("mode") or "PORTFOLIO"


@app.route("/api/account/status", methods=["GET"])
def get_account_status():
    """
    Returns current active account ('main' or 'sub'), margin mode, masked API key, and wallet balances.
    """
    try:
        creds = load_credentials()
        active_acct = creds.get("active_account", "main")
        api_key = creds.get("api_key") or ""
        masked_key = f"{api_key[:4]}...{api_key[-4:]}" if len(api_key) > 8 else "***"

        client = get_client(account=active_acct, force_new=True)
        balances = []
        try:
            balances = client.get_all_wallet_balances() or []
        except Exception as b_err:
            print(f"[WARN] Failed to fetch balances for account status: {b_err}")

        usd_balance = 0.0
        for b in balances:
            if b.get("asset_symbol") == "USD" or b.get("asset_id") == 14:
                usd_balance = float(b.get("available_balance", 0) or 0)
                break

        margin_mode = get_current_margin_mode(active_acct)

        return jsonify({
            "success": True,
            "active_account": active_acct,
            "margin_mode": margin_mode,
            "api_key_masked": masked_key,
            "base_url": creds.get("base_url"),
            "usd_available": usd_balance,
            "balances": balances
        })
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/account/switch", methods=["POST"])
def switch_active_account():
    """
    Switches active account between 'main' and 'sub' on the fly.
    """
    try:
        data = request.get_json() or {}
        target = data.get("account", "").strip().lower()
        if target not in ("main", "sub"):
            return jsonify({"success": False, "error": "Account must be 'main' or 'sub'."}), 400

        global _client, _MARGIN_MODE_CACHE
        _client = switch_account(target, update_env_file=True)
        _MARGIN_MODE_CACHE["ts"] = 0  # Invalidate cache on account switch

        return get_account_status()
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/account/margin-mode", methods=["GET", "POST"])
def account_margin_mode():
    """
    Gets or switches the Delta Exchange account margin mode (portfolio vs isolated).
    """
    try:
        creds = load_credentials()
        active_acct = creds.get("active_account", "main")
        client = get_client(account=active_acct)

        if request.method == "POST":
            data = request.get_json() or {}
            target_mode = (data.get("margin_mode") or "").strip().lower()
            if target_mode not in ("portfolio", "isolated", "cross"):
                return jsonify({"success": False, "error": "Margin mode must be 'portfolio', 'cross', or 'isolated'."}), 400

            prof_res = client.request("GET", "/v2/profile", auth=True).json().get("result", {})
            sub_id = prof_res.get("id")

            try:
                res = client.change_margin_mode(target_mode, subaccount_user_id=sub_id)
                new_mode = target_mode.upper()
                global _MARGIN_MODE_CACHE
                _MARGIN_MODE_CACHE = {"mode": new_mode, "account": active_acct, "ts": time.time()}
                return jsonify({"success": True, "margin_mode": new_mode, "active_account": active_acct, "data": res})
            except Exception as m_err:
                err_msg = str(m_err)
                if "same_margin_mode" in err_msg:
                    new_mode = target_mode.upper()
                    _MARGIN_MODE_CACHE = {"mode": new_mode, "account": active_acct, "ts": time.time()}
                    return jsonify({"success": True, "margin_mode": new_mode, "active_account": active_acct, "message": f"Already set to {new_mode} margin mode."})
                return jsonify({"success": False, "error": err_msg}), 400
        else:
            mode = get_current_margin_mode(active_acct, force_refresh=True)
            return jsonify({"success": True, "margin_mode": mode, "active_account": active_acct})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


# ==============================================================================
# 1-LOT MARKET MAKING TRADE EXECUTION API
# ==============================================================================

@app.route("/api/mm/trade/start", methods=["POST"])
def start_market_making_trade():
    """
    Starts a 1-lot Market Making cycle for a qualified strike:
    - Step 1: Place Limit BUY (Maker / post-only)
    - Step 2: On BUY fill, place Limit SELL (Maker)
    - Constraint: STRICTLY NO STOP-LOSS, NO TIMEOUT -> EXIT COST-TO-COST OR WAIT
    """
    try:
        data = request.get_json() or {}
        symbol = data.get("symbol")
        if not symbol:
            return jsonify({"success": False, "error": "Contract 'symbol' is required."}), 400

        size = int(data.get("size") or 1)
        entry_price = float(data.get("entry_price")) if data.get("entry_price") else None
        target_exit_price = float(data.get("target_exit_price")) if data.get("target_exit_price") else None
        two_way_peg = data.get("two_way_peg", True)
        max_entry_price = float(data.get("max_entry_price")) if data.get("max_entry_price") is not None and float(data.get("max_entry_price")) > 0 else None
        min_spread_pct = float(data.get("min_spread_pct", 0.60)) if data.get("min_spread_pct") else 0.60
        min_spread_ticks = float(data.get("min_spread_ticks")) if data.get("min_spread_ticks") is not None and float(data.get("min_spread_ticks")) > 0 else None
        min_spread = float(data.get("min_spread")) if data.get("min_spread") is not None and float(data.get("min_spread")) > 0 else None
        max_chase_ticks = int(data.get("max_chase_ticks")) if data.get("max_chase_ticks") is not None and int(data.get("max_chase_ticks")) >= 0 else None
        account = data.get("account")
        cost_to_cost_ticks = data.get("cost_to_cost_ticks")
        if cost_to_cost_ticks is not None:
            try:
                cost_to_cost_ticks = max(0, int(cost_to_cost_ticks))
            except (ValueError, TypeError):
                cost_to_cost_ticks = None

        cycle = mm_engine.start_trade(
            symbol=symbol,
            size=size,
            entry_price=entry_price,
            target_exit_price=target_exit_price,
            cost_to_cost_ticks=cost_to_cost_ticks,
            two_way_peg=two_way_peg,
            max_entry_price=max_entry_price,
            min_spread_pct=min_spread_pct,
            min_spread_ticks=min_spread_ticks,
            min_spread=min_spread,
            max_chase_ticks=max_chase_ticks,
            account=account,
            sizing_mode=data.get("sizing_mode") or _read_profile_sizing_from_env()["sizing_mode"],
            fixed_amount_inr=data.get("fixed_amount_inr") or _read_profile_sizing_from_env()["fixed_amount_inr"],
            usd_to_inr_rate=data.get("usd_to_inr_rate") or _CACHED_USD_INR_RATE,
        )
        return jsonify({"success": True, "trade": cycle.to_dict()})
    except ValueError as ve:
        return jsonify({"success": False, "error": str(ve)}), 400
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/mm/trade/active", methods=["GET"])
def get_active_market_making_trades():
    """
    Returns list of all active MM trade cycles and their live state.
    """
    try:
        trades = mm_engine.list_active()
        return jsonify({"success": True, "trades": trades})
    except Exception as e:
        print(f"[API ERROR /api/mm/trade/active] {e}", flush=True)
        return jsonify({"success": False, "error": str(e)}), 500


# ==============================================================================
# AUTO TRADE MODE ENGINE (Background Worker + Waiting Period Stability Timer)
# ==============================================================================
def _load_persisted_auto_trade_state() -> tuple[bool, dict]:
    try:
        from dotenv import load_dotenv
        env_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
        if os.path.exists(env_path):
            load_dotenv(dotenv_path=env_path, override=False)
    except Exception:
        pass
    default_filters = {
        "underlying": "ALL",
        "min_bid": 0.3,
        "min_ticks": 5.0,
        "min_edge": 50.0,
        "min_oi_btc": 80.0,
        "min_oi_eth": 800.0,
        "account": str(os.getenv("ACTIVE_ACCOUNT", "sub") or "sub").strip("'\" \t\r\n").lower(),
    }
    raw_en = str(os.getenv("MM_AUTO_TRADE_ENABLED", "false")).strip("'\" \t\r\n").lower()
    enabled = raw_en in ("true", "1", "yes", "on")
    raw_filters = str(os.getenv("MM_AUTO_TRADE_FILTERS", "")).strip("'\" \t\r\n")
    if raw_filters:
        try:
            parsed = json.loads(raw_filters)
            if isinstance(parsed, dict):
                default_filters.update(parsed)
        except Exception:
            pass
    return enabled, default_filters


def _save_persisted_auto_trade_state(enabled: bool, filters: dict):
    try:
        from dotenv import set_key, find_dotenv
        env_file = find_dotenv() or os.path.join(os.path.dirname(os.path.abspath(__file__)), ".env")
        en_str = "true" if enabled else "false"
        f_json = json.dumps(filters, separators=(",", ":"))
        for k, v in (("MM_AUTO_TRADE_ENABLED", en_str), ("MM_AUTO_TRADE_FILTERS", f_json)):
            try:
                set_key(env_file, k, v, quote_mode="never" if k == "MM_AUTO_TRADE_ENABLED" else "auto")
            except TypeError:
                set_key(env_file, k, v)
            os.environ[k] = v
    except Exception as e:
        print(f"[AUTO TRADE PERSIST NOTICE] {e}", flush=True)


_INIT_AUTO_ENABLED, _INIT_AUTO_FILTERS = _load_persisted_auto_trade_state()
_AUTO_TRADE_LOCK = threading.Lock()
_AUTO_TRADE_STATE = {
    "enabled": _INIT_AUTO_ENABLED,
    "filters": _INIT_AUTO_FILTERS,
    "qualified_since": {},   # symbol -> first_seen_ts
    "cooldown_until": {},    # symbol -> cooldown_expiry_ts
    "paused_full_since": {}, # trade_id -> first_ts when slots are full
    "last_error": None,
}


def _auto_trade_worker():
    """Background daemon that monitors qualified MM strikes, enforces waiting period, and auto-launches trades."""
    import math
    while True:
        try:
            with _AUTO_TRADE_LOCK:
                enabled_now = _AUTO_TRADE_STATE["enabled"]
                filters = dict(_AUTO_TRADE_STATE["filters"])
            if not enabled_now:
                time.sleep(1.0)
                continue

            prof = _read_profile_sizing_from_env()
            auto_max_conc = int(prof.get("auto_max_concurrent", 5))
            wait_secs = int(prof.get("auto_wait_seconds", 10))
            max_conc = auto_max_conc
            cooldown_secs = int(prof.get("auto_cooldown_seconds", 60))
            paused_cancel_sec = int(prof.get("auto_paused_cancel_sec", 180))
            paused_stop_partial = bool(prof.get("auto_paused_stop_partial", False))
            auto_mode = prof.get("auto_sizing_mode", "fixed_amount")
            auto_amt_inr = float(prof.get("auto_fixed_amount_inr", 100.0))
            auto_btc_lots = int(prof.get("auto_lot_size_btc", 50))
            auto_eth_lots = int(prof.get("auto_lot_size_eth", 10))
            c2c_ticks = int(prof.get("cost_to_cost_ticks", 2))
            usd_inr = max(1.0, float(_CACHED_USD_INR_RATE or 85.0))

            underlying = str(filters.get("underlying", "ALL")).upper()
            min_bid = float(filters.get("min_bid", 0.3) or 0.0)
            min_ticks = float(filters.get("min_ticks", 5.0) or 0.0)
            min_edge = float(filters.get("min_edge", 50.0) or 0.0)
            min_oi_btc = float(filters.get("min_oi_btc", 80.0) or 0.0)
            min_oi_eth = float(filters.get("min_oi_eth", 800.0) or 0.0)
            acct = str(filters.get("account", "sub") or "sub").lower()

            browser_active = (time.time() - _LAST_MM_HTTP_REQ_TS) < 10.0
            _, scan_data = _compute_and_cache_mm_strikes(
                underlying=underlying,
                expiry=None,
                min_bid=min_bid,
                min_ticks=min_ticks,
                min_edge=min_edge,
                min_oi_btc=min_oi_btc,
                min_oi_eth=min_oi_eth,
                max_cache_age=3.0,
                include_all=browser_active,
            )
            qualified_list = (scan_data or {}).get("qualified_strikes") or []

            now_ts = time.time()
            active_trades = mm_engine.list_active() or []
            running_trades = [
                t for t in active_trades
                if t.get("is_running") and t.get("state") not in ("COMPLETED_PROFIT", "COMPLETED_COST", "CANCELLED", "ERROR")
            ]
            active_syms = {str(t.get("symbol", "")).upper() for t in running_trades}

            # Full-Slot Paused Countdown: Only start countdown when Max Open slots are FULL
            paused_action_target = None
            with _AUTO_TRADE_LOCK:
                p_since = _AUTO_TRADE_STATE["paused_full_since"]
                if paused_cancel_sec <= 0 or len(running_trades) < max_conc:
                    p_since.clear()
                else:
                    eligible_paused = {}
                    for t in running_trades:
                        tid = t.get("trade_id")
                        if not tid:
                            continue
                        if t.get("buy_peg_status") not in ("PAUSED_LOW_EDGE", "PAUSED_LOW_TICKS"):
                            continue
                        b_fill = int(t.get("buy_filled_qty") or 0)
                        s_fill = int(t.get("sell_filled_qty") or 0)
                        b_unfilled = int(t.get("buy_unfilled_qty") or 0)
                        is_zero_fill = (b_fill == 0 and s_fill == 0)
                        is_partial_fill = (b_fill > 0 and b_unfilled > 0)
                        if is_zero_fill or (paused_stop_partial and is_partial_fill):
                            eligible_paused[tid] = (t, is_zero_fill)

                    for old_tid in list(p_since.keys()):
                        if old_tid not in eligible_paused:
                            p_since.pop(old_tid, None)

                    oldest_tid = None
                    oldest_ts = None
                    for tid in eligible_paused:
                        ts0 = p_since.setdefault(tid, now_ts)
                        if (now_ts - ts0) >= paused_cancel_sec:
                            if oldest_ts is None or ts0 < oldest_ts:
                                oldest_ts = ts0
                                oldest_tid = tid
                    if oldest_tid:
                        paused_action_target = (oldest_tid, *eligible_paused[oldest_tid])

            if paused_action_target:
                tid, t_obj, is_zero_fill = paused_action_target
                sym_p = str(t_obj.get("symbol") or "").upper()
                try:
                    if is_zero_fill:
                        mm_engine.cancel_trade(tid, market_close=False)
                        print(f"[AUTO TRADE] Cancelled 0-fill paused trade {tid} ({sym_p}) after {paused_cancel_sec}s full-slot timeout to free slot.", flush=True)
                    else:
                        mm_engine.stop_buying(tid)
                        print(f"[AUTO TRADE] Stopped buying on partial-fill paused trade {tid} ({sym_p}) after {paused_cancel_sec}s full-slot timeout.", flush=True)
                except Exception as p_err:
                    print(f"[AUTO TRADE NOTICE] Failed paused cleanup for {tid}: {p_err}", flush=True)
                with _AUTO_TRADE_LOCK:
                    _AUTO_TRADE_STATE["paused_full_since"].pop(tid, None)
                    if sym_p:
                        _AUTO_TRADE_STATE["cooldown_until"][sym_p] = time.time() + cooldown_secs

            # Map currently qualified eligible strikes
            qualified_map = {}
            for item in qualified_list:
                sym = str(item.get("symbol") or "").upper()
                if not sym or item.get("oi_reduce_only_mode"):
                    continue
                qualified_map[sym] = item

            ready_candidates = []
            with _AUTO_TRADE_LOCK:
                if not _AUTO_TRADE_STATE["enabled"]:
                    continue
                q_since = _AUTO_TRADE_STATE["qualified_since"]
                cd_until = _AUTO_TRADE_STATE["cooldown_until"]

                # Reset timer for strikes that dropped out of criteria
                for old_sym in list(q_since.keys()):
                    if old_sym not in qualified_map or old_sym in active_syms:
                        q_since.pop(old_sym, None)

                # Start/check timer for currently qualified strikes
                for sym, item in qualified_map.items():
                    if sym in active_syms:
                        continue
                    if cd_until.get(sym, 0.0) > now_ts:
                        q_since.pop(sym, None)
                        continue
                    first_ts = q_since.setdefault(sym, now_ts)
                    if (now_ts - first_ts) >= wait_secs:
                        ready_candidates.append(item)

            if not ready_candidates:
                continue

            free_slots = max(0, max_conc - len(running_trades))
            if free_slots <= 0:
                continue

            # Highest Net Edge % first
            ready_candidates.sort(key=lambda x: float(x.get("net_edge_pct") or 0.0), reverse=True)

            for item in ready_candidates[:free_slots]:
                sym = str(item.get("symbol") or "").upper()
                is_eth = (item.get("underlying") == "ETH") or ("ETH" in sym)
                tick = float(item.get("tick_size") or (0.01 if is_eth else 0.1))
                bid_val = float(item.get("bid") or 0.0)
                ask_val = float(item.get("ask") or 0.0)
                if bid_val <= 0:
                    continue

                rec_buy = bid_val + tick if (ask_val > 0 and (bid_val + tick) < ask_val) else bid_val
                rec_buy = round(round(rec_buy / tick) * tick, 4)
                rec_sell = (ask_val - tick) if ask_val > 0 else (rec_buy + 1.0)
                if rec_sell <= rec_buy:
                    rec_sell = rec_buy + tick
                rec_sell = round(round(rec_sell / tick) * tick, 4)

                if auto_mode == "fixed_amount":
                    contract_val = 0.01 if is_eth else 0.001
                    budget_usd = auto_amt_inr / usd_inr
                    lot_cost_usd = max(1e-9, rec_buy * contract_val)
                    trade_size = max(1, int(math.floor(budget_usd / lot_cost_usd)))
                else:
                    trade_size = auto_eth_lots if is_eth else auto_btc_lots

                try:
                    mm_engine.start_trade(
                        symbol=sym,
                        size=trade_size,
                        entry_price=rec_buy,
                        target_exit_price=rec_sell,
                        cost_to_cost_ticks=c2c_ticks,
                        two_way_peg=True,
                        min_spread_pct=0.60,
                        account=acct,
                        sizing_mode=auto_mode,
                        fixed_amount_inr=auto_amt_inr,
                        usd_to_inr_rate=usd_inr,
                    )
                    print(f"[AUTO TRADE] Launched {sym} ({trade_size} lots @ ${rec_buy}, mode={auto_mode}, wait={wait_secs}s)", flush=True)
                    with _AUTO_TRADE_LOCK:
                        _AUTO_TRADE_STATE["qualified_since"].pop(sym, None)
                        _AUTO_TRADE_STATE["cooldown_until"][sym] = time.time() + cooldown_secs
                        _AUTO_TRADE_STATE["last_error"] = None
                except Exception as start_e:
                    with _AUTO_TRADE_LOCK:
                        _AUTO_TRADE_STATE["cooldown_until"][sym] = time.time() + 15.0
                        _AUTO_TRADE_STATE["last_error"] = str(start_e)
                    print(f"[AUTO TRADE NOTICE] Failed to launch {sym}: {start_e}", flush=True)
        except Exception as loop_e:
            with _AUTO_TRADE_LOCK:
                _AUTO_TRADE_STATE["last_error"] = str(loop_e)
            print(f"[AUTO TRADE LOOP ERROR] {loop_e}", flush=True)
        time.sleep(2.5)


@app.route("/api/mm/auto-trade/status", methods=["GET"])
def get_auto_trade_status():
    """Returns live Auto Trade status and per-strike waiting countdowns."""
    prof = _read_profile_sizing_from_env()
    wait_secs = int(prof.get("auto_wait_seconds", 10))
    max_conc = int(prof.get("auto_max_concurrent", 5))
    paused_cancel_sec = int(prof.get("auto_paused_cancel_sec", 180))
    now_ts = time.time()
    with _AUTO_TRADE_LOCK:
        enabled = _AUTO_TRADE_STATE["enabled"]
        filters = dict(_AUTO_TRADE_STATE["filters"])
        waiting_map = {
            sym: max(0, int(round(wait_secs - (now_ts - ts))))
            for sym, ts in _AUTO_TRADE_STATE["qualified_since"].items()
        } if enabled else {}
        paused_countdown_map = {
            tid: max(0, int(round(paused_cancel_sec - (now_ts - ts))))
            for tid, ts in _AUTO_TRADE_STATE["paused_full_since"].items()
        } if (enabled and paused_cancel_sec > 0) else {}
        last_err = _AUTO_TRADE_STATE.get("last_error")

    active_trades = mm_engine.list_active() or []
    active_count = sum(
        1 for t in active_trades
        if t.get("is_running") and t.get("state") not in ("COMPLETED_PROFIT", "COMPLETED_COST", "CANCELLED", "ERROR")
    )
    return jsonify({
        "success": True,
        "enabled": enabled,
        "filters": filters,
        "waiting_map": waiting_map,
        "paused_countdown_map": paused_countdown_map,
        "wait_seconds": wait_secs,
        "active_count": active_count,
        "max_concurrent": max_conc,
        "last_error": last_err,
    })


_AUTO_TRADE_THREAD_STARTED = False


def _ensure_auto_trade_worker_started():
    global _AUTO_TRADE_THREAD_STARTED
    if _AUTO_TRADE_THREAD_STARTED:
        return
    with _AUTO_TRADE_LOCK:
        if not _AUTO_TRADE_THREAD_STARTED:
            _AUTO_TRADE_THREAD_STARTED = True
            threading.Thread(target=_auto_trade_worker, daemon=True, name="MMAutoTradeWorker").start()


@app.route("/api/mm/auto-trade/toggle", methods=["POST"])
def toggle_auto_trade():
    """Enables/disables Auto Trade Mode and/or syncs the active MM strike filters."""
    _ensure_auto_trade_worker_started()
    data = request.get_json() or {}
    with _AUTO_TRADE_LOCK:
        if "enabled" in data:
            new_en = bool(data["enabled"])
            _AUTO_TRADE_STATE["enabled"] = new_en
            if not new_en:
                _AUTO_TRADE_STATE["qualified_since"].clear()
                _AUTO_TRADE_STATE["paused_full_since"].clear()
        f = _AUTO_TRADE_STATE["filters"]
        if data.get("underlying") in ("ALL", "BTC", "ETH"):
            f["underlying"] = data["underlying"]
        for k in ("min_bid", "min_ticks", "min_edge", "min_oi_btc", "min_oi_eth"):
            if k in data and data[k] is not None:
                try:
                    f[k] = float(data[k])
                except (ValueError, TypeError):
                    pass
        if data.get("account"):
            f["account"] = str(data["account"]).lower()
        enabled = _AUTO_TRADE_STATE["enabled"]
        filters = dict(f)
    _save_persisted_auto_trade_state(enabled, filters)
    return jsonify({"success": True, "enabled": enabled, "filters": filters})


@app.route("/api/mm/trade/upload-price", methods=["POST"])
def upload_trade_limit_price():
    """
    Allows user to upload/update the limit price of an active order.
    """
    try:
        data = request.get_json() or {}
        trade_id = data.get("trade_id")
        price = data.get("price")
        side = data.get("side")
        if not trade_id or price is None:
            return jsonify({"success": False, "error": "'trade_id' and 'price' are required."}), 400

        res = mm_engine.upload_price(trade_id, float(price), side=side)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/mm/trade/resume-peg", methods=["POST"])
def resume_trade_peg():
    """
    Allows user to resume dynamic two-way floating peg (clearing manual price override).
    """
    try:
        data = request.get_json() or {}
        trade_id = data.get("trade_id")
        side = data.get("side")
        if not trade_id:
            return jsonify({"success": False, "error": "'trade_id' is required."}), 400

        res = mm_engine.resume_peg(trade_id, side=side)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/mm/trade/stop-buying", methods=["POST"])
def stop_buying_market_making_trade():
    """
    Stops only the BUY leg of an active MM trade, allowing the SELL exit order
    for open held inventory to continue running.
    """
    try:
        data = request.get_json() or {}
        trade_id = data.get("trade_id")
        if not trade_id:
            return jsonify({"success": False, "error": "'trade_id' is required."}), 400

        res = mm_engine.stop_buying(trade_id)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/mm/trade/auto-buy-peg", methods=["POST"])
def toggle_auto_buy_peg_trade():
    """
    Enables or disables automatic BUY pegging for a specific active MM trade cycle.
    """
    try:
        data = request.get_json() or {}
        trade_id = data.get("trade_id")
        if not trade_id:
            return jsonify({"success": False, "error": "'trade_id' is required."}), 400
        enabled = bool(data.get("enabled", True))
        res = mm_engine.set_auto_buy_peg(trade_id, enabled)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/mm/trade/add-lots", methods=["POST"])
def add_lots_market_making_trade():
    """
    Adds extra BUY lots to an active MM trade to average down entry cost.
    Automatically updates held inventory, weighted avg cost, Cost-to-Cost floor, and SELL exit order.
    """
    try:
        data = request.get_json() or {}
        trade_id = data.get("trade_id")
        extra_lots = data.get("extra_lots")
        limit_price = data.get("limit_price")

        if not trade_id:
            return jsonify({"success": False, "error": "'trade_id' is required."}), 400
        try:
            extra_lots_int = int(extra_lots)
        except (ValueError, TypeError):
            return jsonify({"success": False, "error": "'extra_lots' must be a valid integer >= 1."}), 400
        if extra_lots_int < 1:
            return jsonify({"success": False, "error": "'extra_lots' must be >= 1."}), 400

        parsed_price = None
        if limit_price is not None and str(limit_price).strip() != "":
            try:
                parsed_price = float(limit_price)
                if parsed_price <= 0:
                    return jsonify({"success": False, "error": "'limit_price' must be > 0."}), 400
            except (ValueError, TypeError):
                return jsonify({"success": False, "error": "'limit_price' must be a valid number."}), 400

        res = mm_engine.add_lots(trade_id, extra_lots_int, limit_price=parsed_price)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/mm/trade/details", methods=["GET"])
def get_market_making_trade_details():
    """
    Returns open working orders and executed fills/trades for a specific MM trade cycle.
    """
    try:
        trade_id = request.args.get("trade_id")
        if not trade_id:
            return jsonify({"success": False, "error": "'trade_id' query param is required."}), 400
        res = mm_engine.get_trade_details(trade_id)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/mm/trade/cancel", methods=["POST"])
def cancel_market_making_trade():
    """
    Cancels an active MM trade cycle and closes open positions at market order.
    """
    try:
        data = request.get_json() or {}
        trade_id = data.get("trade_id")
        if not trade_id:
            return jsonify({"success": False, "error": "'trade_id' is required."}), 400

        market_close = data.get("market_close", True)
        res = mm_engine.cancel_trade(trade_id, market_close=market_close)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/mm/trade/cancel-all", methods=["POST"])
def cancel_all_market_making_trades():
    """
    Stops all active MM trade cycles and immediately closes any open positions at market order.
    """
    try:
        data = request.get_json() or {}
        market_close = data.get("market_close", True)
        res = mm_engine.cancel_all_trades(market_close=market_close)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


def _read_log_tail_lines(file_path: Path, max_bytes: int = 2 * 1024 * 1024) -> list:
    """Reads lines from a log file, seeking to the last `max_bytes` if max_bytes > 0."""
    with open(file_path, "rb") as f:
        f.seek(0, os.SEEK_END)
        size = f.tell()
        if max_bytes > 0 and size > max_bytes:
            f.seek(size - max_bytes)
            f.readline()  # discard partial first line
        else:
            f.seek(0)
        raw = f.read()
    return [ln.strip() for ln in raw.decode("utf-8", errors="replace").splitlines() if ln.strip()]


def collect_all_mm_logs(trade_filter: str = "ALL", search_query: str = "", limit: int = 1000):
    """
    Collects, deduplicates, and chronologically orders MM trade logs from:
    1. Persistent logs/mm_trades.log
    2. Server console logs/python.log (harvesting any [MM-xxxxxx] events from past runs)
    3. Active & historical cycles from mm_engine and .mm_trades_state.json
    Returns: (list_of_log_objects, list_of_trades_metadata, total_count)
    """
    logs_map = {}
    trades_metadata = {}
    canonical_map = {}

    def _ingest(line, default_tid="", default_sym="", status=None):
        if not line:
            return
        raw = line.strip()
        dt_str = ""
        dt_m = re.match(r"^\[(\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}:\d{2})\]\s*", raw)
        if dt_m:
            dt_str = dt_m.group(1)
            raw = raw[len(dt_m.group(0)):].strip()
        else:
            ts_m = re.match(r"^\[(\d{2}:\d{2}:\d{2})\]\s*", raw)
            if ts_m:
                dt_str = ts_m.group(1)
                raw = raw[len(ts_m.group(0)):].strip()

        tid = default_tid
        mm_m = re.match(r"^\[MM-([a-zA-Z0-9_-]+)\]\s*", raw)
        if mm_m:
            tid = mm_m.group(1)
            raw = raw[len(mm_m.group(0)):].strip()
        elif not tid:
            mm_any = re.search(r"\[MM-([a-zA-Z0-9_-]+)\]", raw)
            if mm_any:
                tid = mm_any.group(1)

        # Canonicalize tid to full trade_id if known
        if tid:
            tid = canonical_map.get(tid, tid)

        sym = default_sym
        sym_m = re.search(r"\b([CP]-[A-Z]+-[\d\.]+-+[\d]+)\b", raw)
        if sym_m:
            sym = sym_m.group(1)
            raw = re.sub(r"\[" + re.escape(sym) + r"\]\s*", "", raw).strip()

        parts = []
        if dt_str:
            parts.append(f"[{dt_str}]")
        if tid:
            parts.append(f"[MM-{tid[-6:]}]")
        if sym:
            parts.append(f"[{sym}]")
        parts.append(raw)
        normalized_text = " ".join(parts)

        key = f"{dt_str}_{tid}_{raw}"
        if key in logs_map:
            if sym and not logs_map[key].get("symbol"):
                logs_map[key]["symbol"] = sym
            return

        if dt_str and len(dt_str) == 8:
            today_str = datetime.now().strftime("%Y-%m-%d")
            sort_val = f"{today_str} {dt_str}"
        else:
            sort_val = dt_str or "0000-00-00 00:00:00"

        logs_map[key] = {
            "trade_id": tid,
            "symbol": sym,
            "status": status or "history",
            "timestamp": dt_str,
            "sort_key": sort_val,
            "text": normalized_text
        }

    # 1. State file & memory (copy references quickly under lock, do not hold lock during regex parsing)
    try:
        with mm_engine._lock:
            active_snapshot = list(mm_engine.active_cycles.items())
            history_snapshot = list(mm_engine.history_cycles)

        for tid, cycle in active_snapshot:
            short = tid.split("_")[-1] if "_" in tid else tid[-6:]
            canonical_map[short] = tid
            canonical_map[tid] = tid

            created_at = getattr(cycle, "created_at", None)
            ts = 0.0
            if created_at:
                try:
                    ts = datetime.fromisoformat(str(created_at).replace("Z", "+00:00")).timestamp()
                except Exception:
                    pass
            if ts == 0.0:
                m = re.match(r"mm_(\d{10})_", tid)
                if m:
                    ts = float(m.group(1))

            c_state = getattr(cycle, "state", "ACTIVE")
            c_running = getattr(cycle, "is_running", True)
            is_active = c_running and c_state not in ("COMPLETED_PROFIT", "COMPLETED_COST", "CANCELLED", "ERROR", "REJECTED_MAX_OI")

            trades_metadata[tid] = {
                "trade_id": tid,
                "symbol": cycle.symbol,
                "status": "active" if is_active else "history",
                "state": c_state,
                "realized_pnl": float(getattr(cycle, "realized_pnl", 0.0) or 0.0),
                "created_at": str(created_at) if created_at else None,
                "sort_timestamp": ts
            }
            for l in list(getattr(cycle, "logs", [])):
                _ingest(l, default_tid=tid, default_sym=cycle.symbol, status="active" if is_active else "history")

        for h in history_snapshot:
            tid = h.get("trade_id", "")
            sym = h.get("symbol", "")
            if tid:
                short = tid.split("_")[-1] if "_" in tid else tid[-6:]
                canonical_map[short] = tid
                canonical_map[tid] = tid
                created_at = h.get("created_at")
                ts = 0.0
                if created_at:
                    try:
                        ts = datetime.fromisoformat(str(created_at).replace("Z", "+00:00")).timestamp()
                    except Exception:
                        pass
                if ts == 0.0:
                    m = re.match(r"mm_(\d{10})_", tid)
                    if m:
                        ts = float(m.group(1))

                if tid not in trades_metadata or trades_metadata[tid]["status"] != "active":
                    trades_metadata[tid] = {
                        "trade_id": tid,
                        "symbol": sym,
                        "status": "history",
                        "state": h.get("state", "HISTORICAL"),
                        "realized_pnl": float(h.get("realized_pnl") or 0.0),
                        "created_at": str(created_at) if created_at else None,
                        "sort_timestamp": ts
                    }
                for l in h.get("logs", []):
                    _ingest(l, default_tid=tid, default_sym=sym, status="history")
    except Exception:
        pass

    try:
        state_file = BASE_DIR / ".mm_trades_state.json"
        if state_file.exists():
            with open(state_file, "r", encoding="utf-8", errors="replace") as f:
                sdata = json.load(f)
            for h in sdata.get("history", []):
                tid = h.get("trade_id", "")
                sym = h.get("symbol", "")
                if tid:
                    short = tid.split("_")[-1] if "_" in tid else tid[-6:]
                    canonical_map[short] = tid
                    canonical_map[tid] = tid
                    created_at = h.get("created_at")
                    ts = 0.0
                    if created_at:
                        try:
                            ts = datetime.fromisoformat(str(created_at).replace("Z", "+00:00")).timestamp()
                        except Exception:
                            pass
                    if ts == 0.0:
                        m = re.match(r"mm_(\d{10})_", tid)
                        if m:
                            ts = float(m.group(1))

                    if tid not in trades_metadata or trades_metadata[tid]["status"] != "active":
                        trades_metadata[tid] = {
                            "trade_id": tid,
                            "symbol": sym,
                            "status": "history",
                            "state": h.get("state", "HISTORICAL"),
                            "realized_pnl": float(h.get("realized_pnl") or 0.0),
                            "created_at": str(created_at) if created_at else None,
                            "sort_timestamp": ts
                        }
                    for l in h.get("logs", []):
                        _ingest(l, default_tid=tid, default_sym=sym, status="history")
    except Exception:
        pass

    # 2. logs/mm_trades.log (tail last 512KB for ALL view; read full log when inspecting a specific trade_id)
    want_specific_trade = bool(trade_filter and trade_filter.upper() != "ALL")
    mm_tail_bytes = 0 if (limit <= 0 or want_specific_trade) else (512 * 1024)
    mm_files = [BASE_DIR / "logs" / "mm_trades.log"] if (limit > 0 and not want_specific_trade) else [BASE_DIR / "logs" / "mm_trades.log.1", BASE_DIR / "logs" / "mm_trades.log"]
    for mm_f in mm_files:
        if mm_f.exists():
            try:
                for line in _read_log_tail_lines(mm_f, max_bytes=mm_tail_bytes):
                    _ingest(line)
            except Exception:
                pass

    # 3. logs/python.log (tail last 512KB when limit > 0)
    py_tail_bytes = (512 * 1024) if limit > 0 else 0
    py_files = [BASE_DIR / "logs" / "python.log"] if limit > 0 else [BASE_DIR / "logs" / "python.log.1", BASE_DIR / "logs" / "python.log"]
    for py_f in py_files:
        if py_f.exists():
            try:
                for line in _read_log_tail_lines(py_f, max_bytes=py_tail_bytes):
                    if "[MM-" in line:
                        _ingest(line)
            except Exception:
                pass

    # Populate any discovered trades into trades_metadata
    for item in logs_map.values():
        raw_tid = item.get("trade_id")
        if not raw_tid:
            continue
        tid = canonical_map.get(raw_tid, raw_tid)
        sym = item.get("symbol")
        dt_str = item.get("timestamp")

        ts = 0.0
        if dt_str:
            try:
                ts = datetime.strptime(dt_str[:19], "%Y-%m-%d %H:%M:%S").timestamp()
            except Exception:
                pass

        if tid not in trades_metadata:
            trades_metadata[tid] = {
                "trade_id": tid,
                "symbol": sym or "Option",
                "status": item.get("status", "history"),
                "state": "HISTORICAL",
                "realized_pnl": 0.0,
                "created_at": dt_str,
                "sort_timestamp": ts
            }
            short = tid.split("_")[-1] if "_" in tid else tid[-6:]
            canonical_map[short] = tid
        else:
            if sym and trades_metadata[tid].get("symbol") in ["", "Option", None]:
                trades_metadata[tid]["symbol"] = sym
            if trades_metadata[tid].get("sort_timestamp", 0.0) == 0.0 and ts > 0.0:
                trades_metadata[tid]["sort_timestamp"] = ts
                trades_metadata[tid]["created_at"] = dt_str

        # If log content reveals terminal state, update metadata to historical state
        txt = (item.get("text") or "")
        if "Final State: CANCELLED" in txt or "Cancellation / Stop" in txt or "Cancelled by user" in txt:
            if tid in trades_metadata:
                trades_metadata[tid]["state"] = "CANCELLED"
                trades_metadata[tid]["status"] = "history"
        elif "COMPLETED_PROFIT" in txt:
            if tid in trades_metadata:
                trades_metadata[tid]["state"] = "COMPLETED_PROFIT"
                trades_metadata[tid]["status"] = "history"
        elif "COMPLETED_COST" in txt:
            if tid in trades_metadata:
                trades_metadata[tid]["state"] = "COMPLETED_COST"
                trades_metadata[tid]["status"] = "history"

    # Fill in symbol for items if missing but in metadata
    for item in logs_map.values():
        raw_tid = item.get("trade_id")
        tid = canonical_map.get(raw_tid, raw_tid)
        if tid and not item.get("symbol") and tid in trades_metadata:
            item["symbol"] = trades_metadata[tid]["symbol"]
        sym = item.get("symbol")
        if sym and sym not in item["text"]:
            short_tid = (tid or raw_tid or "")[-6:]
            if short_tid and f"[MM-{short_tid}]" in item["text"]:
                item["text"] = item["text"].replace(f"[MM-{short_tid}]", f"[MM-{short_tid}] [{sym}]")
            else:
                item["text"] = f"[{sym}] " + item["text"]

    # Convert to list and sort chronologically
    all_items = list(logs_map.values())
    all_items.sort(key=lambda x: x["sort_key"])

    total_count = len(all_items)

    # Filter by trade
    if trade_filter and trade_filter != "ALL":
        tf = trade_filter.lower().strip()
        all_items = [
            it for it in all_items
            if (it.get("trade_id", "").lower().endswith(tf) or tf in it.get("trade_id", "").lower())
        ]

    # Filter by search across text, symbol, trade_id, and status
    if search_query:
        sq = search_query.lower().strip()
        all_items = [
            it for it in all_items
            if (
                sq in (it.get("text") or "").lower()
                or sq in (it.get("symbol") or "").lower()
                or sq in (it.get("trade_id") or "").lower()
                or sq in (it.get("status") or "").lower()
            )
        ]

    # Limit
    if limit > 0 and len(all_items) > limit:
        all_items = all_items[-limit:]

    # Deduplicate and sort trades_list: active first, then sort_timestamp descending (newest first)
    trades_list = list(trades_metadata.values())
    trades_list.sort(
        key=lambda x: (
            1 if x.get("status") == "active" else 0,
            float(x.get("sort_timestamp") or 0.0)
        ),
        reverse=True
    )
    return all_items, trades_list, total_count


@app.route("/api/system/logs", methods=["GET"])
def get_system_logs():
    """
    Returns real-time and historical execution logs (MM trades, server console, and tunnel output).
    Supports high limit / full history, trade filtering, and text search across old logs.
    """
    try:
        source = request.args.get("source", "all").lower()
        limit_arg = request.args.get("limit", "1000")
        try:
            limit = int(limit_arg)
        except Exception:
            limit = 1000
        if limit < 0:
            limit = 0

        search_query = (request.args.get("search") or "").strip()
        trade_filter = (request.args.get("trade_id") or "ALL").strip()

        # 1. MM trade logs (only when source is 'mm' or 'all')
        if source in ("mm", "all"):
            mm_items, trades_list, total_mm_count = collect_all_mm_logs(
                trade_filter=trade_filter,
                search_query=search_query,
                limit=limit
            )
        else:
            mm_items, trades_list, total_mm_count = [], [], 0

        tail_bytes = (2 * 1024 * 1024) if limit > 0 else 0

        # 2. Server console logs (only when source is 'server' or 'all')
        server_logs = []
        total_server_lines = 0
        if source in ("server", "all"):
            py_log_path = BASE_DIR / "logs" / "python.log"
            if py_log_path.exists():
                try:
                    all_lines = _read_log_tail_lines(py_log_path, max_bytes=tail_bytes)
                    total_server_lines = len(all_lines)
                    if search_query:
                        sq = search_query.lower()
                        all_lines = [l for l in all_lines if sq in l.lower()]
                    if limit > 0:
                        server_logs = all_lines[-limit:]
                    else:
                        server_logs = all_lines[-50000:]
                except Exception:
                    pass

            if not server_logs and hasattr(sys.stdout, "get_lines"):
                all_lines = sys.stdout.get_lines(count=15000)
                total_server_lines = len(all_lines)
                if search_query:
                    sq = search_query.lower()
                    all_lines = [l for l in all_lines if sq in l.lower()]
                if limit > 0:
                    server_logs = all_lines[-limit:]
                else:
                    server_logs = all_lines

        # 3. Cloudflare tunnel logs (only when source is 'tunnel' or 'all')
        tunnel_logs = []
        total_tunnel_lines = 0
        if source in ("tunnel", "all"):
            tunnel_path = BASE_DIR / "logs" / "tunnel.log"
            if tunnel_path.exists():
                try:
                    all_lines = [
                        _format_tunnel_line_ist(l)
                        for l in _read_log_tail_lines(tunnel_path, max_bytes=tail_bytes)
                        if not _is_noisy_tunnel_line(l)
                    ]
                    total_tunnel_lines = len(all_lines)
                    if search_query:
                        sq = search_query.lower()
                        all_lines = [l for l in all_lines if sq in l.lower()]
                    if limit > 0:
                        tunnel_logs = all_lines[-limit:]
                    else:
                        tunnel_logs = all_lines[-10000:]
                except Exception:
                    pass

        tunnel_url = None
        url_file = BASE_DIR / "logs" / "latest_tunnel_url.txt"
        if url_file.exists():
            try:
                tunnel_url = url_file.read_text().strip()
            except Exception:
                pass

        safe_mm_items = [
            {
                "trade_id": _safe_str(it.get("trade_id")),
                "symbol": _safe_str(it.get("symbol")),
                "status": _safe_str(it.get("status")),
                "timestamp": _safe_str(it.get("timestamp")),
                "text": _safe_str(it.get("text"))
            }
            for it in mm_items
        ]
        safe_trades_list = [
            {
                "trade_id": _safe_str(t.get("trade_id")),
                "symbol": _safe_str(t.get("symbol")),
                "status": _safe_str(t.get("status")),
                "state": _safe_str(t.get("state")),
                "realized_pnl": float(t.get("realized_pnl") or 0.0),
                "created_at": _safe_str(t.get("created_at")),
                "sort_timestamp": float(t.get("sort_timestamp") or 0.0)
            }
            for t in trades_list
        ]
        safe_server_logs = [_safe_str(x) for x in server_logs]
        safe_tunnel_logs = [_safe_str(x) for x in tunnel_logs]

        return jsonify({
            "success": True,
            "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "mm_logs": safe_mm_items,
            "trades_list": safe_trades_list,
            "total_mm_count": total_mm_count,
            "server_logs": safe_server_logs,
            "total_server_count": total_server_lines,
            "tunnel_logs": safe_tunnel_logs,
            "total_tunnel_count": total_tunnel_lines,
            "tunnel_url": _safe_str(tunnel_url) if tunnel_url else None
        })
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/system/logs/download", methods=["GET"])
def download_system_logs():
    """
    Downloads raw log file as attachment (mm_trades.log, python.log, or tunnel.log).
    """
    try:
        source = request.args.get("source", "mm").lower()
        now_str = datetime.now().strftime("%Y%m%d_%H%M%S")

        if source in ("mm", "all"):
            items, _, _ = collect_all_mm_logs(trade_filter="ALL", search_query="", limit=0)
            content = "\n".join([item["text"] for item in items])
            filename = f"delta_mm_execution_logs_{now_str}.log"
            return Response(
                content,
                mimetype="text/plain; charset=utf-8",
                headers={"Content-Disposition": f"attachment; filename={filename}"}
            )

        elif source == "server":
            py_log = BASE_DIR / "logs" / "python.log"
            filename = f"delta_server_console_{now_str}.log"
            if py_log.exists():
                return send_file(py_log, as_attachment=True, download_name=filename, mimetype="text/plain")
            elif hasattr(sys.stdout, "get_lines"):
                content = "\n".join(sys.stdout.get_lines(count=15000))
                return Response(
                    content,
                    mimetype="text/plain; charset=utf-8",
                    headers={"Content-Disposition": f"attachment; filename={filename}"}
                )
            return Response("No server console logs available.", mimetype="text/plain")

        elif source == "tunnel":
            tunnel_log = BASE_DIR / "logs" / "tunnel.log"
            filename = f"delta_cloudflare_tunnel_{now_str}.log"
            if tunnel_log.exists():
                return send_file(tunnel_log, as_attachment=True, download_name=filename, mimetype="text/plain")
            return Response("No tunnel logs available.", mimetype="text/plain")

        return jsonify({"success": False, "error": "Invalid log source"}), 400
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/system/logs/stream", methods=["GET"])
def stream_system_logs():
    """
    Real-Time Server-Sent Events (SSE) log stream.
    Delivers sub-millisecond execution logs to the UI without HTTP polling overhead.
    """
    source = request.args.get("source", "all").lower()
    trade_filter = (request.args.get("trade_id") or "ALL").strip()
    search_query = (request.args.get("search") or "").strip().lower()

    q = log_broadcaster.subscribe()

    def generate():
        # Handshake event to confirm SSE connection
        handshake_payload = json.dumps({
            "status": "connected",
            "timestamp": datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        })
        yield f"event: handshake\ndata: {handshake_payload}\n\n"
        try:
            while True:
                try:
                    item = q.get(timeout=2.0)
                except queue.Empty:
                    # Keep-alive heartbeat comment every 2 seconds
                    yield ": heartbeat\n\n"
                    continue

                item_is_mm = item.get("is_mm", False)
                item_is_tunnel = item.get("is_tunnel", False)

                # Tab source filtering
                if source == "mm" and not item_is_mm:
                    continue
                elif source == "server" and (item_is_mm or item_is_tunnel):
                    continue
                elif source == "tunnel" and not item_is_tunnel:
                    continue

                # Trade ID filtering for MM
                if item_is_mm and trade_filter != "ALL":
                    tf = trade_filter.lower()
                    it_tid = item.get("trade_id", "").lower()
                    if not (it_tid.endswith(tf) or tf.endswith(it_tid) or tf in it_tid):
                        continue

                # Text search filtering across text, symbol, trade_id, and status
                if search_query:
                    txt = (item.get("text") or "").lower()
                    sym = (item.get("symbol") or "").lower()
                    tid = (item.get("trade_id") or "").lower()
                    st = (item.get("status") or "").lower()
                    if search_query not in txt and search_query not in sym and search_query not in tid and search_query not in st:
                        continue

                yield f"data: {json.dumps(item)}\n\n"
        except GeneratorExit:
            pass
        finally:
            log_broadcaster.unsubscribe(q)

    return Response(
        generate(),
        mimetype="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Content-Type": "text/event-stream",
            "X-Accel-Buffering": "no",
            "Connection": "keep-alive"
        }
    )


@app.route("/api/ws/private/status", methods=["GET"])
def get_private_ws_status():
    """
    Returns the real-time private WebSocket stream status (connection, auth, active listeners).
    """
    try:
        account = request.args.get("account")
        from websocket import get_private_ws_manager
        mgr = get_private_ws_manager(account=account)
        return jsonify({"success": True, "status": mgr.get_status()})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/orders/multi-leg", methods=["POST"])
def place_multi_leg():
    """
    Executes all legs of a multi-leg strategy simultaneously in 1 click.
    """
    try:
        data = request.get_json() or {}
        legs = data.get("legs", [])

        if not legs or not isinstance(legs, list):
            return jsonify({"success": False, "error": "No trading legs provided."}), 400

        client = get_client()
        result = execute_multi_leg_strategy(legs, client=client, parallel=True)
        return jsonify(result)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/orders/single", methods=["POST"])
def place_single_order():
    """
    Executes a single manual order (Market / Limit).
    """
    try:
        data = request.get_json() or {}
        acct = (data.get("account") or os.getenv("ACTIVE_ACCOUNT") or "sub").strip().lower()
        client = get_client(account=acct)
        result = execute_single_leg_order(data, client=client)
        return jsonify(result)
    except Exception as e:
        print(f"[API ERROR /api/orders/single] {e}", flush=True)
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/orders/ladder-entry", methods=["POST"])
def place_ladder_entry_order():
    """
    Places an initial Entry Order (Limit/Market) with optional Armed Multi-Target Ladder.
    """
    try:
        data = request.get_json() or {}
        symbol = data.get("symbol")
        if not symbol:
            return jsonify({"success": False, "error": "'symbol' is required."}), 400

        side = data.get("side", "buy")
        size = int(data.get("size") or 1)
        order_type = data.get("order_type", "limit")
        limit_price = float(data.get("limit_price")) if data.get("limit_price") else None
        time_in_force = data.get("time_in_force", "gtc")
        post_only = bool(data.get("post_only", False))
        account = (data.get("account") or os.getenv("ACTIVE_ACCOUNT") or "sub").strip().lower()
        targets = data.get("targets", [])

        res = armed_target_manager.create_order_with_ladder(
            symbol=symbol,
            side=side,
            size=size,
            order_type=order_type,
            limit_price=limit_price,
            time_in_force=time_in_force,
            post_only=post_only,
            account=account,
            targets=targets
        )
        return jsonify(res)
    except ValueError as ve:
        print(f"[API VAL-ERROR /api/orders/ladder-entry] {ve}", flush=True)
        return jsonify({"success": False, "error": str(ve)}), 400
    except Exception as e:
        print(f"[API ERROR /api/orders/ladder-entry] {e}", flush=True)
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/orders/armed", methods=["GET"])
def get_armed_orders():
    """Returns active and recent armed multi-target ladders."""
    try:
        active = armed_target_manager.list_active()
        history = armed_target_manager.list_history()
        return jsonify({"success": True, "active": active, "history": history})
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/orders/armed/cancel", methods=["POST"])
def cancel_armed_ladder_order():
    """Cancels an armed ladder cycle and cancels its entry order if unfilled."""
    try:
        data = request.get_json() or {}
        cycle_id = data.get("cycle_id")
        if not cycle_id:
            return jsonify({"success": False, "error": "'cycle_id' is required."}), 400
        res = armed_target_manager.cancel_armed_cycle(cycle_id)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/orders/live", methods=["GET"])
def get_live_open_orders():
    """
    Returns all currently live/open working limit, stop, and take-profit orders
    from Delta Exchange for the active account.
    """
    try:
        acct = (request.args.get("account") or os.getenv("ACTIVE_ACCOUNT") or "sub").strip().lower()
        client = get_client(account=acct)
        formatted_orders = fetch_formatted_live_orders(client, acct=acct)

        return jsonify({
            "success": True,
            "account": acct,
            "count": len(formatted_orders),
            "orders": formatted_orders
        })
    except Exception as e:
        print(f"[API ERROR /api/orders/live] {e}", flush=True)
        return jsonify({"success": False, "error": str(e), "orders": []}), 500


@app.route("/api/orders/fills", methods=["GET"])
def get_fill_history():
    """
    Returns recent executed fill history from Delta Exchange (/v2/fills)
    for the active account.
    """
    try:
        acct = (request.args.get("account") or os.getenv("ACTIVE_ACCOUNT") or "sub").strip().lower()
        try:
            page_size = min(200, max(10, int(request.args.get("page_size") or 100)))
        except (ValueError, TypeError):
            page_size = 100

        client = get_client(account=acct)
        res = client.request("GET", "/v2/fills", query={"page_size": page_size}, auth=True)
        if hasattr(res, "json"):
            payload = res.json() if res.status_code == 200 else {}
            raw_fills = payload.get("result", []) if isinstance(payload, dict) else []
        elif isinstance(res, dict):
            raw_fills = res.get("result", [])
        elif isinstance(res, list):
            raw_fills = res
        else:
            raw_fills = []

        formatted = []
        for f in raw_fills:
            if not isinstance(f, dict):
                continue
            meta = f.get("meta_data") if isinstance(f.get("meta_data"), dict) else {}
            formatted.append({
                "id": f.get("id"),
                "order_id": f.get("order_id"),
                "product_id": f.get("product_id"),
                "symbol": str(f.get("product_symbol") or f.get("symbol") or "").upper(),
                "side": str(f.get("side") or "").lower(),
                "size": f.get("size") or 0,
                "price": float(f.get("price") or 0.0),
                "role": str(f.get("role") or meta.get("role") or "taker").lower(),
                "fill_type": str(f.get("fill_type") or "normal").lower(),
                "commission": float(f.get("commission") or 0.0),
                "created_at": f.get("created_at") or "",
            })

        return jsonify({
            "success": True,
            "account": acct,
            "count": len(formatted),
            "fills": formatted,
        })
    except Exception as e:
        print(f"[API ERROR /api/orders/fills] {e}", flush=True)
        return jsonify({"success": False, "error": str(e), "fills": []}), 500


@app.route("/api/orders/cancel", methods=["POST"])
def cancel_live_order():
    """
    Cancels a single live open order on Delta Exchange.
    """
    try:
        data = request.get_json() or {}
        order_id = data.get("order_id")
        product_id = data.get("product_id")
        if not order_id:
            return jsonify({"success": False, "error": "'order_id' is required."}), 400

        acct = (data.get("account") or os.getenv("ACTIVE_ACCOUNT") or "sub").strip().lower()
        client = get_client(account=acct)

        # Auto-resolve product_id if not supplied by frontend
        if not product_id:
            try:
                ord_info = client.get_order_by_id(int(order_id))
                if isinstance(ord_info, dict):
                    product_id = ord_info.get("product_id")
            except Exception:
                pass

        if not product_id:
            return jsonify({"success": False, "error": f"Could not resolve product_id for order #{order_id}."}), 400

        res = client.cancel_order(product_id=int(product_id), order_id=int(order_id))
        return jsonify({
            "success": True,
            "message": f"Order #{order_id} cancelled.",
            "result": res
        })
    except Exception as e:
        print(f"[API ERROR /api/orders/cancel] {e}", flush=True)
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/orders/edit", methods=["POST"])
def edit_live_order():
    """
    Modifies an open order's limit price or quantity on Delta Exchange.
    Expects JSON:
    {
        "order_id": int | str,
        "product_id": int | str (optional),
        "limit_price": float | str (optional),
        "size": int (optional),
        "account": str (optional)
    }
    """
    try:
        data = request.get_json() or {}
        order_id = data.get("order_id") or data.get("id")
        product_id = data.get("product_id")
        limit_price = data.get("limit_price")
        size = data.get("size")
        acct = (data.get("account") or os.getenv("ACTIVE_ACCOUNT") or "sub").strip().lower()

        if not order_id:
            return jsonify({"success": False, "error": "'order_id' is required."}), 400

        client = get_client(account=acct)

        # Auto-resolve product_id or missing limit_price/size from live order
        ord_info = None
        if not product_id or limit_price is None or size is None:
            try:
                ord_info = client.get_order_by_id(int(order_id))
                if isinstance(ord_info, dict):
                    if not product_id:
                        product_id = ord_info.get("product_id")
                    if limit_price is None and ord_info.get("limit_price") is not None:
                        limit_price = ord_info.get("limit_price")
                    if size is None and ord_info.get("size") is not None:
                        size = int(float(ord_info.get("size")))
            except Exception:
                pass

        if not product_id:
            return jsonify({"success": False, "error": f"Could not resolve product_id for order #{order_id}."}), 400

        payload = {
            "id": int(order_id),
            "product_id": int(product_id)
        }

        if limit_price is not None:
            try:
                px = float(limit_price)
                if px <= 0:
                    return jsonify({"success": False, "error": "Price must be greater than 0."}), 400
                payload["limit_price"] = str(px)
            except (ValueError, TypeError):
                return jsonify({"success": False, "error": "Invalid price value."}), 400

        if size is not None:
            try:
                sz = int(size)
                if sz <= 0:
                    return jsonify({"success": False, "error": "Quantity must be at least 1."}), 400
                payload["size"] = sz
            except (ValueError, TypeError):
                return jsonify({"success": False, "error": "Invalid quantity value."}), 400

        if len(payload) <= 2:
            return jsonify({"success": False, "error": "Provide either limit_price or size to modify."}), 400

        res = client.edit_order(payload)
        return jsonify({
            "success": True,
            "message": f"Order #{order_id} updated.",
            "result": res
        })
    except Exception as e:
        print(f"[API ERROR /api/orders/edit] {e}", flush=True)
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/orders/cancel-all", methods=["POST"])
def cancel_all_live_orders():
    """
    Cancels all open orders on Delta Exchange for the specified account in 1 click.
    """
    try:
        data = request.get_json(silent=True) or {}
        acct = (data.get("account") or os.getenv("ACTIVE_ACCOUNT") or "sub").strip().lower()
        client = get_client(account=acct)
        res = client.cancel_all_orders()
        return jsonify({
            "success": True,
            "account": acct,
            "message": f"All open orders cancelled on [{acct.upper()}].",
            "result": res
        })
    except Exception as e:
        print(f"[API ERROR /api/orders/cancel-all] {e}", flush=True)
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/orders/square-off", methods=["POST"])
def square_off_pos():
    """
    Squares off a single open position at market.
    """
    try:
        data = request.get_json() or {}
        identifier = data.get("product_id") or data.get("symbol")
        if not identifier:
            return jsonify({"success": False, "error": "Product ID or Symbol required."}), 400

        acct = (data.get("account") or os.getenv("ACTIVE_ACCOUNT") or "sub").strip().lower()
        client = get_client(account=acct)
        res = square_off_single_position(identifier, client=client)
        return jsonify(res)
    except Exception as e:
        print(f"[API ERROR /api/orders/square-off] {e}", flush=True)
        return jsonify({"success": False, "error": str(e)}), 500


@app.route("/api/orders/square-off-all", methods=["POST"])
def square_off_all():
    """
    Squares off ALL currently open positions at market in 1 click.
    """
    try:
        data = request.get_json(silent=True) or {}
        acct = (data.get("account") or os.getenv("ACTIVE_ACCOUNT") or "sub").strip().lower()
        client = get_client(account=acct)
        res = square_off_all_open_positions(client=client)
        return jsonify(res)
    except Exception as e:
        return jsonify({"success": False, "error": str(e)}), 500


if __name__ == "__main__":
    port = int(os.getenv("PORT", 5000))
    print(f"==================================================", flush=True)
    print(f" Delta Exchange Open Positions & Multi-Leg Server", flush=True)
    print(f" Local Web UI:    http://127.0.0.1:{port}", flush=True)
    print(f" Wi-Fi LAN UI:    http://10.90.1.60:{port}", flush=True)
    print(f"==================================================", flush=True)
    # Start server WebSocket stream managers (Public + Private accounts)
    get_ws_manager()
    try:
        from websocket import get_private_ws_manager
        get_private_ws_manager("main")
        get_private_ws_manager("sub")
    except Exception as ws_e:
        print(f"[PRIVATE WS INIT NOTICE] {ws_e}", flush=True)

    def _warm_mm_caches():
        try:
            c = get_client(require_auth=False)
            get_all_products(c)
            get_cached_bulk_tickers(client=c, max_age_seconds=2.0)
            print("[STARTUP WARMUP] Option products & bulk tickers cache ready.", flush=True)
        except Exception as warm_e:
            print(f"[STARTUP WARMUP NOTICE] {warm_e}", flush=True)

    threading.Thread(target=_warm_mm_caches, daemon=True, name="MMCacheWarmup").start()
    _ensure_auto_trade_worker_started()
    app.run(host="0.0.0.0", port=port, debug=False, threaded=True)
