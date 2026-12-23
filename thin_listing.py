"""Stocks whose US listing barely trades: read their prices from Lang & Schwarz instead.

A foreign company can have a US ticker that almost nobody trades. Alpha Vantage then repeats
the last trade for days, so every reading built on those bars is wrong in a quiet way: BIOVF
(Sobi, traded in Stockholm) showed a typical daily move of 0,0% and a price that stood still
for weeks, while the real share moved about 1% a day (found 2026-12-17).

The test is the price itself, not the ticker's spelling: the share of days on which the close
did not change at all. Over the 100 cached tickers BIOVF had 89%, the next one 18%, and normal
US stocks 0-4%, so the line at a third separates them without a list to maintain. US listings
that do trade (JAZZ, WDS, BLCO) stay on Alpha Vantage, which also has each day's low.
"""

import json
from pathlib import Path
from typing import Optional, Tuple

import alpha_vantage
import ls_tc

HOLDINGS_FILE = Path(__file__).parent / "data" / "holdings.json"
UNCHANGED_SHARE = 1 / 3
MIN_BARS = 20


def barely_trades(bars: list) -> bool:
    closes = [b["close"] for b in bars]
    if len(closes) < MIN_BARS:
        return False
    unchanged = sum(1 for a, b in zip(closes, closes[1:]) if a == b)
    return unchanged / (len(closes) - 1) > UNCHANGED_SHARE


def _isin(ticker: str) -> Optional[str]:
    """Her holding's own ISIN first, else one the lookup already confirmed. Never a call."""
    if HOLDINGS_FILE.exists():
        for h in json.loads(HOLDINGS_FILE.read_text()):
            if h.get("ticker") == ticker and h.get("isin"):
                return h["isin"]
    if ls_tc.LOOKUP_CACHE_FILE.exists():
        return (json.loads(ls_tc.LOOKUP_CACHE_FILE.read_text()).get(ticker) or {}).get("isin")
    return None


def is_thin(ticker: str) -> bool:
    """Whether the cached US bars show a listing that barely trades, so its US price is old."""
    cached = alpha_vantage._load_price_history_cache().get(ticker.upper())
    return bool(cached) and barely_trades(cached.get("prices") or [])


def eur_bars(ticker: str) -> list:
    """Lang & Schwarz closes as bars (date and close, in EUR), oldest first, or [] when the US
    listing trades normally or L&S has nothing. Judged on cached US bars of any age, because a
    listing doesn't start trading overnight, so this never spends an Alpha Vantage call."""
    ticker = ticker.upper()
    cached = alpha_vantage._load_price_history_cache().get(ticker)
    if not cached or not barely_trades(cached.get("prices") or []):
        return []
    isin = _isin(ticker)
    closes = ls_tc.daily_closes(isin) if isin else {}
    return [{"date": d, "close": closes[d]} for d in sorted(closes)]


def live_quote(ticker: str) -> Optional[dict]:
    """L&S's price now and the previous close, or None outside its trading hours."""
    isin = _isin(ticker.upper())
    if not isin:
        return None
    try:
        return ls_tc.fetch_price(isin)
    except ls_tc.LsTcError:
        return None


def daily_bars(ticker: str, days: int) -> Tuple[list, str]:
    """(bars, currency): the US bars in USD as before, or L&S's in EUR for a listing that
    barely trades. A ticker seen for the first time is fetched once, then judged."""
    eur = eur_bars(ticker)
    if eur:
        return eur[-days:], "EUR"
    bars = alpha_vantage.fetch_daily_prices(ticker, days=days)
    eur = eur_bars(ticker)
    return (eur[-days:], "EUR") if eur else (bars, "USD")
