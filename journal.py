"""
Trading Journal Persistence & Analytics for Delta Exchange MM Bot.
Automatically records completed/cancelled MM cycles and supports tags, notes, KPIs, and CSV export.
"""

import csv
import io
import json
import os
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent
JOURNAL_FILE = BASE_DIR / "trading_journal.json"
_JOURNAL_LOCK = threading.RLock()
_IST = timezone(timedelta(hours=5, minutes=30))


def _parse_iso_ts(val) -> float:
    if not val:
        return 0.0
    try:
        return datetime.fromisoformat(str(val).replace("Z", "+00:00")).timestamp()
    except Exception:
        return 0.0


def _entry_ist_date(e: dict) -> str:
    """Returns the entry's closed/created date in IST (UTC+05:30) as YYYY-MM-DD."""
    ts = float(e.get("closed_ts") or e.get("created_ts") or 0.0)
    if ts <= 0:
        ts = _parse_iso_ts(e.get("closed_at") or e.get("created_at") or "")
    if ts > 0:
        return datetime.fromtimestamp(ts, tz=_IST).strftime("%Y-%m-%d")
    return str(e.get("closed_at") or e.get("created_at") or "")[:10]


def _infer_underlying(symbol: str) -> str:
    sym = (symbol or "").upper()
    if "BTC" in sym:
        return "BTC"
    if "ETH" in sym:
        return "ETH"
    return "OTHER"


def _is_executed_trade(d: dict) -> bool:
    """True when at least 1 lot was bought/sold or non-zero realized PnL exists (skips 0-fill cancelled/rejected orders)."""
    if not isinstance(d, dict):
        return False
    buy_q = int(d.get("buy_filled_qty") if "buy_filled_qty" in d else (d.get("buy_qty") or 0) or 0)
    sell_q = int(d.get("sell_filled_qty") if "sell_filled_qty" in d else (d.get("sell_qty") or 0) or 0)
    pnl = abs(float(d.get("realized_pnl") if "realized_pnl" in d else (d.get("realized_pnl_usd") or 0.0) or 0.0))
    return buy_q > 0 or sell_q > 0 or pnl >= 0.00001


def _infer_outcome(state: str, realized_pnl: float) -> str:
    st = (state or "").upper()
    if realized_pnl < -0.00001:
        return "LOSS"
    if realized_pnl > 0.00001 or st == "COMPLETED_PROFIT":
        return "PROFIT"
    if st == "COMPLETED_COST":
        return "COST_FLOOR"
    return "BREAKEVEN"


def _load_entries_unlocked() -> dict[str, dict]:
    if not JOURNAL_FILE.exists():
        return {}
    try:
        raw = json.loads(JOURNAL_FILE.read_text(encoding="utf-8"))
        if isinstance(raw, list):
            return {e["trade_id"]: e for e in raw if isinstance(e, dict) and e.get("trade_id")}
        if isinstance(raw, dict) and isinstance(raw.get("entries"), list):
            return {e["trade_id"]: e for e in raw["entries"] if isinstance(e, dict) and e.get("trade_id")}
    except Exception:
        pass
    return {}


def _save_entries_unlocked(entries_map: dict[str, dict]):
    ordered = sorted(
        entries_map.values(),
        key=lambda x: float(x.get("closed_ts") or x.get("created_ts") or 0.0),
        reverse=True,
    )
    tmp_path = JOURNAL_FILE.with_suffix(".tmp")
    tmp_path.write_text(json.dumps({"entries": ordered}, indent=2), encoding="utf-8")
    os.replace(tmp_path, JOURNAL_FILE)


def _normalize_cycle_to_entry(cycle_dict: dict, existing: dict | None = None, usd_to_inr_rate: float = 85.0) -> dict | None:
    tid = cycle_dict.get("trade_id")
    if not tid:
        return None
    sym = str(cycle_dict.get("symbol") or "").upper()
    created_at = cycle_dict.get("created_at") or ""
    updated_at = cycle_dict.get("updated_at") or created_at
    c_ts = _parse_iso_ts(created_at)
    u_ts = _parse_iso_ts(updated_at) or c_ts
    hold_sec = max(0, int(u_ts - c_ts)) if (c_ts > 0 and u_ts >= c_ts) else 0

    buy_qty = int(cycle_dict.get("buy_filled_qty") or 0)
    sell_qty = int(cycle_dict.get("sell_filled_qty") or 0)
    avg_buy = float(cycle_dict.get("buy_fill_price") or cycle_dict.get("weighted_buy_price") or 0.0)
    avg_sell = float(cycle_dict.get("sell_fill_price") or cycle_dict.get("weighted_sell_price") or 0.0)
    pnl_usd = round(float(cycle_dict.get("realized_pnl") or 0.0), 6)
    rate = max(1.0, float(usd_to_inr_rate or 85.0))
    pnl_inr = round(pnl_usd * rate, 2)
    state = str(cycle_dict.get("state") or "COMPLETED")
    outcome = _infer_outcome(state, pnl_usd)

    return {
        "trade_id": tid,
        "symbol": sym,
        "underlying": _infer_underlying(sym),
        "account": str(cycle_dict.get("account") or "sub").upper(),
        "state": state,
        "outcome": outcome,
        "buy_qty": buy_qty,
        "sell_qty": sell_qty,
        "avg_buy": round(avg_buy, 4),
        "avg_sell": round(avg_sell, 4),
        "cost_floor": round(float(cycle_dict.get("cost_to_cost_price") or 0.0), 4),
        "realized_pnl_usd": pnl_usd,
        "realized_pnl_inr": pnl_inr,
        "hold_sec": hold_sec,
        "created_at": created_at,
        "closed_at": updated_at,
        "created_ts": c_ts,
        "closed_ts": u_ts,
        "tag": (existing or {}).get("tag", ""),
        "notes": (existing or {}).get("notes", ""),
    }


def record_cycle_to_journal(cycle_dict: dict, usd_to_inr_rate: float = 85.0) -> dict | None:
    """Records or updates any executed MM trade cycle in trading_journal.json (skips 0-fill cancelled/rejected orders)."""
    if not isinstance(cycle_dict, dict) or not cycle_dict.get("trade_id"):
        return None
    if not _is_executed_trade(cycle_dict):
        return None
    with _JOURNAL_LOCK:
        entries = _load_entries_unlocked()
        tid = cycle_dict["trade_id"]
        entry = _normalize_cycle_to_entry(cycle_dict, existing=entries.get(tid), usd_to_inr_rate=usd_to_inr_rate)
        if entry:
            entries[tid] = entry
            _save_entries_unlocked(entries)
            return entry
        return None


def backfill_from_history(history_cycles: list[dict], usd_to_inr_rate: float = 85.0) -> int:
    """Imports executed historical MM cycles from memory/disk that are not yet in trading_journal.json."""
    if not history_cycles:
        return 0
    added = 0
    with _JOURNAL_LOCK:
        entries = _load_entries_unlocked()
        for h in history_cycles:
            if not isinstance(h, dict) or not _is_executed_trade(h):
                continue
            tid = h.get("trade_id")
            if tid and tid not in entries:
                entry = _normalize_cycle_to_entry(h, existing=None, usd_to_inr_rate=usd_to_inr_rate)
                if entry:
                    entries[tid] = entry
                    added += 1
        if added > 0:
            _save_entries_unlocked(entries)
    return added


def update_journal_note(trade_id: str, tag: str | None = None, notes: str | None = None) -> dict | None:
    """Updates user tag and/or notes for an existing journal entry."""
    if not trade_id:
        return None
    with _JOURNAL_LOCK:
        entries = _load_entries_unlocked()
        entry = entries.get(trade_id)
        if not entry:
            return None
        if tag is not None:
            entry["tag"] = str(tag).strip()[:60]
        if notes is not None:
            entry["notes"] = str(notes).strip()[:500]
        entry["reviewed_at"] = datetime.now(timezone.utc).isoformat()
        _save_entries_unlocked(entries)
        return entry


def get_journal(
    underlying: str = "ALL",
    account: str = "ALL",
    outcome: str = "ALL",
    date_from: str = "",
    date_to: str = "",
    search: str = "",
    usd_to_inr_rate: float = 85.0,
) -> dict:
    """Returns filtered journal entries (newest first) and aggregated summary KPIs."""
    u_filter = (underlying or "ALL").strip().upper()
    a_filter = (account or "ALL").strip().upper()
    o_filter = (outcome or "ALL").strip().upper()
    sq = (search or "").strip().lower()
    rate = max(1.0, float(usd_to_inr_rate or 85.0))

    with _JOURNAL_LOCK:
        all_entries = list(_load_entries_unlocked().values())

    filtered = []
    for e in all_entries:
        if not _is_executed_trade(e):
            continue
        if u_filter != "ALL" and e.get("underlying") != u_filter:
            continue
        if a_filter != "ALL" and e.get("account") != a_filter:
            continue
        if o_filter != "ALL" and e.get("outcome") != o_filter:
            continue
        closed_date = _entry_ist_date(e)
        if date_from and closed_date and closed_date < date_from:
            continue
        if date_to and closed_date and closed_date > date_to:
            continue
        if sq:
            tid_raw = str(e.get("trade_id") or "")
            short_tid = tid_raw.split("_")[-1] if "_" in tid_raw else tid_raw[-6:]
            hay = f"{e.get('symbol','')} {tid_raw} MM-{short_tid} {e.get('tag','')} {e.get('notes','')}".lower()
            if sq not in hay:
                continue
        filtered.append(e)

    filtered.sort(key=lambda x: float(x.get("closed_ts") or x.get("created_ts") or 0.0), reverse=True)

    total_trades = len(filtered)
    executed_trades = [e for e in filtered if (e.get("buy_qty", 0) > 0 or abs(e.get("realized_pnl_usd", 0.0)) > 0)]
    wins = [e for e in executed_trades if float(e.get("realized_pnl_usd") or 0.0) > 0]
    losses = [e for e in executed_trades if float(e.get("realized_pnl_usd") or 0.0) < 0]
    gross_profit = sum(float(e.get("realized_pnl_usd") or 0.0) for e in wins)
    gross_loss = abs(sum(float(e.get("realized_pnl_usd") or 0.0) for e in losses))
    net_pnl_usd = round(sum(float(e.get("realized_pnl_usd") or 0.0) for e in filtered), 6)
    net_pnl_inr = round(net_pnl_usd * rate, 2)
    win_rate_pct = round((len(wins) / len(executed_trades)) * 100.0, 1) if executed_trades else 0.0
    hold_list = [int(e.get("hold_sec") or 0) for e in executed_trades if int(e.get("hold_sec") or 0) > 0]
    avg_hold_sec = int(sum(hold_list) / len(hold_list)) if hold_list else 0
    profit_factor = round(gross_profit / gross_loss, 2) if gross_loss > 0 else (round(gross_profit, 2) if gross_profit > 0 else 0.0)
    pnls = [float(e.get("realized_pnl_usd") or 0.0) for e in executed_trades]

    return {
        "entries": filtered,
        "summary": {
            "total_trades": total_trades,
            "executed_trades": len(executed_trades),
            "win_count": len(wins),
            "loss_count": len(losses),
            "win_rate_pct": win_rate_pct,
            "net_pnl_usd": net_pnl_usd,
            "net_pnl_inr": net_pnl_inr,
            "avg_hold_sec": avg_hold_sec,
            "profit_factor": profit_factor,
            "best_trade_usd": round(max(pnls), 5) if pnls else 0.0,
            "worst_trade_usd": round(min(pnls), 5) if pnls else 0.0,
        },
    }


def export_journal_csv(entries: list[dict]) -> str:
    """Renders filtered journal entries into a CSV string."""
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow([
        "Closed At", "Trade ID", "Symbol", "Underlying", "Account",
        "Outcome", "State", "Buy Qty", "Sell Qty", "Avg Buy ($)",
        "Avg Sell ($)", "Cost Floor ($)", "Net PnL ($)", "Net PnL (INR)",
        "Hold Sec", "Tag", "Notes"
    ])
    for e in entries:
        writer.writerow([
            e.get("closed_at", ""), e.get("trade_id", ""), e.get("symbol", ""),
            e.get("underlying", ""), e.get("account", ""), e.get("outcome", ""),
            e.get("state", ""), e.get("buy_qty", 0), e.get("sell_qty", 0),
            e.get("avg_buy", 0.0), e.get("avg_sell", 0.0), e.get("cost_floor", 0.0),
            e.get("realized_pnl_usd", 0.0), e.get("realized_pnl_inr", 0.0),
            e.get("hold_sec", 0), e.get("tag", ""), e.get("notes", "")
        ])
    return buf.getvalue()
