import math
import statistics
from datetime import date
from typing import Optional

import alpha_vantage
import thin_listing

# Rough bands for annualized volatility of an individual stock (broad market ~15-20%).
VOL_BANDS = [
    (20, "Low"),
    (35, "Moderate"),
    (55, "High"),
]


# Windows for the typical daily move, in trading days. Stops at ~5 months because Alpha
# Vantage's free tier returns 100 trading days; 6 months would need the paid `full` output.
MOVE_WINDOWS = [("1m", 21), ("3m", 63), ("5m", 100)]


def typical_moves(closes: list) -> list:
    """The median absolute daily move over each window, newest days last. Median rather than
    average, so one earnings-day jump doesn't set the figure for a whole month. Side by side
    they show whether a stock is swinging more or less lately than it used to — which the
    single annualized figure blends into one number."""
    out = []
    for key, n in MOVE_WINDOWS:
        window = closes[-(n + 1):]
        if len(window) < n * 0.8:
            continue
        moves = sorted(abs(window[i] / window[i - 1] - 1) * 100 for i in range(1, len(window)))
        out.append({"window": key, "days": len(moves), "pct": moves[len(moves) // 2]})
    return out


def compute_volatility(ticker: str, days: int = 90) -> dict:
    """Historical (realized) volatility from daily closes — how much the price has
    actually swung day to day, annualized. Purely descriptive, backward-looking:
    not a forecast of future moves. Reuses alpha_vantage's per-ticker-per-day price
    cache, so it costs nothing extra if the ticker's chart was already viewed today."""
    bars, currency = thin_listing.daily_bars(ticker, days=100)
    all_closes = [p["close"] for p in bars]
    closes = all_closes[-days:]
    if len(closes) < 10:
        return {"error": "Not enough price history to estimate volatility."}

    returns = [math.log(closes[i] / closes[i - 1]) for i in range(1, len(closes))]
    daily_std = statistics.pstdev(returns)
    annualized_pct = daily_std * math.sqrt(252) * 100

    label = next((lbl for cutoff, lbl in VOL_BANDS if annualized_pct < cutoff), "Very high")
    return {
        "annualized_pct": annualized_pct,
        "label": label,
        "days_used": len(closes),
        "typical_moves": typical_moves(all_closes),
        "price": {
            "currency": currency,
            "from": closes[0],
            "to": closes[-1],
            "change_pct": (closes[-1] / closes[0] - 1) * 100,
        },
        "swings": _swings(closes),
    }


# Rough quartiles of the ordinary day across the single stocks in this tool (72 of them,
# 2026-11-07: 1,36% / 1,73% / 2,65%). Fixed, like VOL_BANDS, so a stock's wording doesn't change
# because of which other tickers happen to be cached.
ORDINARY_DAY_BANDS = [(1.3, "less"), (2.7, "average")]
BIG_DAY_PCT = 3


def _swings(closes: list) -> dict:
    """The daily moves as a person reads them. The yearly figure blends the ordinary day and the
    rare jump into one number, and a stock with calm days and a few jumps is a different thing
    from one that moves a lot every day."""
    moves = [(closes[i] / closes[i - 1] - 1) * 100 for i in range(1, len(closes))]
    ordinary = statistics.median(abs(m) for m in moves)
    return {
        "ordinary_pct": ordinary,
        "ordinary_vs_others": next((w for cutoff, w in ORDINARY_DAY_BANDS if ordinary < cutoff), "more"),
        "days": len(moves),
        "big_days": sum(1 for m in moves if abs(m) > BIG_DAY_PCT),
        "big_day_pct": BIG_DAY_PCT,
        "biggest_pct": max(moves, key=abs),
    }


STOP_WIDTHS = [10, 15, 20, 25]

# The user's own rule (2026-10-05), not the tool's: the stop width she wants by default for a
# new holding at each volatility level. The tool never picks a width — it applies hers, the
# same way it applies her minimum position size, and she can type over it. It came from RDDT,
# bought with the 10% default when a 10% stop would have sold it 10 times in 100 days.
STOP_BY_LEVEL = {"Low": 10, "Moderate": 15, "High": 20, "Very high": 25}

# Her second rule (2026-12-04): a NEW stock gets at most 15%. The wider width by swings is
# only for a stock that has proven itself (up 25% from her buy, or one report that clearly
# passed her "wrong if"): "a new one needs to gain for me to keep it". It applies to new
# purchases only — holdings she already has keep their stops. A proven holding is a judgement
# made with her, not something the tool detects, so nothing here widens a stop by itself.
NEW_STOP_MAX = 15

# Her third rule (2026-12-09), on how that 15% behaves: it is counted from the BUY PRICE and
# stays there, instead of trailing the high. "I am willing to lose more on gains already made
# than on a stock with no gains made." So a new holding (`stop_from_buy`) gets no trailing
# suggestions until it is up PROVEN_GAIN from her average buy price; then the tool offers the
# width for its swings, trailing from that day's price. The other way to prove itself (a
# report that clearly passed her "wrong if") stays a judgement made with her.
# Tested on the past year's L&S closes: for wild stocks (NET, CRWD, S) a trailing 15% sold
# on almost every buy day within 3 months, usually near the buy price; from the buy price it
# fired on about a third to a half, at a real 13–18% loss. For calm ones it barely differs.
PROVEN_GAIN = 0.25


def new_stop_width(level: str) -> int:
    return min(STOP_BY_LEVEL[level], NEW_STOP_MAX)


def stop_default(ticker: str) -> dict:
    """Volatility level, the user's stop width for it, and how often that width would have
    fired. Both readings share alpha_vantage's per-ticker-per-day cache, so this is one call
    the first time a ticker is looked at each day and free after that."""
    vol = compute_volatility(ticker)
    if vol.get("error"):
        return vol
    width = new_stop_width(vol["label"])
    stops = stop_history(ticker)
    return {
        "level": vol["label"],
        "annualized_pct": vol["annualized_pct"],
        "typical_daily_move_pct": stops.get("typical_daily_move_pct"),
        "width": width,
        "level_width": STOP_BY_LEVEL[vol["label"]],
        "fires": (stops.get("fires") or {}).get(width),
        "days": stops.get("days"),
    }


def level_from_cache(ticker: str, days: int = 90, closes_by_date: Optional[dict] = None) -> Optional[dict]:
    """The volatility level from whatever closes are already cached, however old — never a
    call. A level moves slowly, so a few weeks' staleness doesn't change the band, and the
    watch list's rules panel reads fourteen tickers at once against a 25/day budget.
    `as_of` is the cache's last close, shown so an old reading is visible. `closes_by_date`
    lets the caller pass Lang & Schwarz's history instead (free, no cap)."""
    if closes_by_date is None:
        closes_by_date = alpha_vantage.cached_closes(ticker)
    dates = sorted(closes_by_date)[-days:]
    if len(dates) < 40:
        return None
    closes = [closes_by_date[d] for d in dates]
    returns = [math.log(closes[i] / closes[i - 1]) for i in range(1, len(closes))]
    annualized_pct = statistics.pstdev(returns) * math.sqrt(252) * 100
    label = next((lbl for cutoff, lbl in VOL_BANDS if annualized_pct < cutoff), "Very high")
    # Used for watch-list candidates, i.e. new purchases, so the new-stock cap applies.
    return {"level": label, "width": new_stop_width(label), "level_width": STOP_BY_LEVEL[label],
            "as_of": dates[-1]}


def stop_history(ticker: str, cached_only: bool = False) -> dict:
    """How often a trailing stop of each width would have sold this stock over the last
    ~100 trading days. Motivated by HPE (2026-08): a default 10% stop fired five days after
    buying, on a stock whose ordinary week moves about that much — the stop was measuring
    noise, not the thesis. Descriptive only: it shows how the stock has behaved, and the
    stop level stays the user's choice.

    The peak follows closing prices (as the tool's own reference_high does), but the trigger
    reads each day's low, because a broker's stop order fires during the day (L&S, used for a
    US listing that barely trades, has closes only, so there the close is the trigger). After a stop
    fires the peak re-arms at that day's close, so the count answers "how many times would
    this have shaken me out", not just "did it ever".

    cached_only returns {"cached": False} instead of spending an Alpha Vantage call, so the
    pre-buy modal can show this for free whenever Analyze or Check already fetched today."""
    if cached_only and not thin_listing.eur_bars(ticker):
        cached = alpha_vantage._load_price_history_cache().get(ticker)
        if not cached or cached.get("fetched_date") != date.today().isoformat():
            return {"cached": False}
    bars, _ = thin_listing.daily_bars(ticker, days=100)
    closes = [b["close"] for b in bars]
    if len(closes) < 20:
        return {"error": "Not enough price history."}

    fires = {}
    for width in STOP_WIDTHS:
        peak, count = closes[0], 0
        for b in bars:
            low = b.get("low", b["close"])
            if low <= peak * (1 - width / 100):
                count += 1
                peak = b["close"]
            else:
                peak = max(peak, b["close"])
        fires[width] = count

    moves = sorted(abs(closes[i] / closes[i - 1] - 1) * 100 for i in range(1, len(closes)))
    return {
        "cached": True,
        "days": len(closes),
        "typical_daily_move_pct": moves[len(moves) // 2],
        "typical_moves": typical_moves(closes),
        "fires": fires,
    }
