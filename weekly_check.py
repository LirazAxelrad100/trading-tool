"""The Monday email: is each holding still doing what I bought it for? (2026-11-24)

Her request after VLO, where next year's profit had been expected below this year's for two
weeks without her noticing: "a weekly checking of how my holdings are doing ... something
that will give me indication if the stock is doing what i want it to or i should consider it."

Built on three rules from that conversation:
- **Only what needs a look.** A holding with nothing to say is named once at the end. The
  grey status line under each row was removed the same day for being noise; an email that
  lists every holding every week would be the same mistake.
- **Her own reasons first.** Where her wrong-if is a number (`estimate_floor` on the
  holding: next year's profit per share), it is checked against the latest export. Her
  `time_limit` ({by, expect}) is said once its week arrives.
- **Facts, never a verdict.** "Next year's estimate fell 3%", never "consider selling".

Sources, all free:
- Estimates: the Zacks Growth export, compared week on week through `estimate_history.json`
  (recorded on every import, backfilled from the daily backups). Zacks' screener can't
  restrict a screen to her portfolio, so the 4-week estimate-change columns aren't available.
- Zacks Rank and analysts: her portfolio's "Daily update" and "Broker recs" exports, newest
  file of each (keep_exports() copies them out of ~/Downloads). Stale or missing files are said, not hidden.
- Price trend: Lang & Schwarz daily closes (ls_tc.daily_closes), EUR, no daily cap.

Sent once per week, on the first daily run from Monday 08:00 (daily_check.weekly_email()).
"""

import csv
import json
import os
import re
import shutil
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Optional

DATA_DIR = Path(__file__).parent / "data"
ESTIMATE_HISTORY_FILE = DATA_DIR / "estimate_history.json"
STATE_FILE = DATA_DIR / "weekly_check_state.json"
CHECKPOINTS_FILE = DATA_DIR / "checkpoints.json"
DOWNLOADS_DIR = Path.home() / "Downloads"
EXPORTS_DIR = DATA_DIR / "zacks_exports"
REMINDER_FILE = DATA_DIR / "export_reminder.json"
BACKUP_DIR = Path.home() / "Documents" / "trading-tool-backups"

NEAR_STOP = 0.05  # within 5% above the stop loss
REPORT_SOON_DAYS = 14  # time to write a decision question first
ESTIMATE_MOVE = 0.005  # a change under 0,5% is rounding, not a revision
# A cut worth a look, her rule 2 (14.12.2026): 2%+ under the estimate when she bought, or cut
# two weeks in a row by 2%+ together. LLY's −0,9% (one high estimate leaving the average while
# 8 analysts raised and 0 cut) is the kind that goes to "Smaller changes".
ESTIMATE_CUT = 0.02
GROWTH_LINE = 0.25  # her line (24.11): next year growing less than 25% on this year
DOWN_DAYS = 5  # her line (24.11): five falling closes in a row
SCORE_DROP = 0.05  # Opportunities B composite runs 0-1; smaller moves are one analyst
STALE_DAYS = 8  # an export older than this is called out
LAG_LINE = 0.10  # her rule 4 (28.11): 10+ points behind the S&P 500 fund over 12 months
LAG_MIN_DAYS = 90  # a shorter window (recent purchase) says too little
# Her market cue (26.11.2026): money parked in a calm ETF "until the market settles" moves
# once the S&P 500 has closed above its 50-day average for two weeks in a row. One close
# above was a poor signal: it crossed 23 times in the year to November, and the two
# November climbs above failed within days. Read from an S&P 500 fund's EUR closes on
# Lang & Schwarz (free, no cap); the euro rate leaks in a little, which is her money's view.
MARKET_ISIN = "IE00B5BMR087"  # iShares Core S&P 500 UCITS ETF (Acc)
MARKET_CUE_DAYS = 10
CLUSTER_RECENT_DAYS = 30  # an insider cluster older than this is history, not news


# ---------- estimate history ----------

def _load_history() -> dict:
    return json.loads(ESTIMATE_HISTORY_FILE.read_text()) if ESTIMATE_HISTORY_FILE.exists() else {}


def record_estimates(growth: dict, on: str) -> None:
    """One point per ticker per export day: {ticker: {date: {"this": x, "next": y}}}.
    Called by zacks_import.import_growth_csv() on every import."""
    hist = _load_history()
    for ticker, g in growth.items():
        if g.get("this_fy_est") is None and g.get("next_fy_est") is None:
            continue
        hist.setdefault(ticker, {})[on] = {"this": g.get("this_fy_est"), "next": g.get("next_fy_est"),
                                           "last": g.get("last_fy_actual")}
    ESTIMATE_HISTORY_FILE.write_text(json.dumps(hist, indent=1, sort_keys=True))


def backfill_from_backups() -> int:
    """Seed the history from the daily backups' copies of zacks_growth.json, keyed by each
    entry's own import date, so week-on-week works from the first email. Safe to rerun."""
    hist, added = _load_history(), 0
    for snap in sorted(BACKUP_DIR.glob("20*/zacks_growth.json")):
        for ticker, g in (json.loads(snap.read_text()).get("growth") or {}).items():
            on = (g.get("imported_at") or "")[:10]
            if on and on not in hist.get(ticker, {}) and g.get("next_fy_est") is not None:
                hist.setdefault(ticker, {})[on] = {"this": g.get("this_fy_est"), "next": g.get("next_fy_est"),
                                                   "last": g.get("last_fy_actual")}
                added += 1
    ESTIMATE_HISTORY_FILE.write_text(json.dumps(hist, indent=1, sort_keys=True))
    return added


# ---------- the financial year moving on ----------
# "This year" and "next year" are the company's financial years (14.12.2026). After it reports
# its last quarter, Zacks moves on: the old "next year" becomes "this year" and a new "next
# year" appears. Comparing "next" with "next" across that shift compares two different years
# (2028 against 2027), which usually looks like a raise and would hide a real cut, put her
# wrong-if lines against the wrong year, and fill the lead test with fake raises.
YEAR_MATCH = 0.03


def _rolled(a: dict, b: dict) -> bool:
    """True when the financial year moved on between an older export `a` and a newer `b`.
    Last year's actual changes only when a year closes (recorded from 14.12.2026). Before
    that, the shape: the new "this" is the old "next", while both "this" and "next" moved."""
    la, lb = (a or {}).get("last"), (b or {}).get("last")
    if la is not None and lb is not None:
        return abs(lb - la) > max(0.01, abs(la) * 0.005)
    at, an, bt, bn = (a or {}).get("this"), (a or {}).get("next"), (b or {}).get("this"), (b or {}).get("next")
    if not at or not an or bt is None or bn is None:
        return False
    return abs(bt / an - 1) <= YEAR_MATCH and abs(bt / at - 1) > YEAR_MATCH and abs(bn / an - 1) > YEAR_MATCH


def _moved_between(points: dict, d1: str, d2: str) -> bool:
    """True when the year moved on anywhere between export days d1 and d2. Checked pair by
    pair: one week apart the shape is clear, while over months a cut can blur it."""
    days = sorted(d for d in points if d1 <= d <= d2)
    return any(_rolled(points[a], points[b]) for a, b in zip(days, days[1:]))


def _same_year(points: dict, d1: str, d2: str) -> Optional[float]:
    """On day d2, the estimate for the year that was "next year" on day d1."""
    return points[d2].get("this") if _moved_between(points, d1, d2) else points[d2].get("next")


def _year_label(points: dict, d1: str, d2: str, then: str) -> str:
    """'Next year's estimate', or after the year moved on, which year that is now."""
    if _moved_between(points, d1, d2):
        return f"This year's estimate (\"next year\" {then})"
    return "Next year's estimate"


def _change(points: dict, d1: str, d2: str) -> Optional[float]:
    """Change in the estimate for d1's next year, from d1 to d2, the same year on both sides."""
    old, new = points[d1].get("next"), _same_year(points, d1, d2)
    return new / old - 1 if old and old > 0 and new is not None else None


def _point_before(points: dict, latest: str, days: int) -> Optional[tuple]:
    """The newest recorded export at least `days` before the latest one."""
    cutoff = (date.fromisoformat(latest) - timedelta(days=days)).isoformat()
    older = [d for d in points if d <= cutoff]
    return (max(older), points[max(older)]) if older else None


# ---------- Zacks portfolio exports in Downloads ----------

def _num(s) -> Optional[float]:
    try:
        return float(str(s).replace(",", "").replace("%", "").strip())
    except (TypeError, ValueError):
        return None


def keep_exports() -> list:
    """Copy new Daily update and Broker recs exports out of Downloads, so the Monday email still
    finds them after she clears that folder (24.11.2026: both were gone the same day). Called by
    zacks_watch_import whenever Downloads changes. Growth needs no copy: its import stores it."""
    kept = []
    for kind in ("update", "broker"):
        for path in DOWNLOADS_DIR.glob(f"*_-_{kind}-*.csv"):
            dest = EXPORTS_DIR / path.name
            if dest.exists() and dest.stat().st_mtime >= path.stat().st_mtime:
                continue
            EXPORTS_DIR.mkdir(exist_ok=True)
            shutil.copy2(path, dest)
            kept.append(path.name)
    return kept


def latest_export(kind: str) -> tuple:
    """({ticker: row}, file date) from the newest '<portfolio>_-_<kind>-YYYY-MM-DD.csv', in
    Downloads or among the copies kept from it."""
    files = sorted((p for d in (DOWNLOADS_DIR, EXPORTS_DIR) for p in d.glob(f"*_-_{kind}-*.csv")),
                   key=lambda p: p.stat().st_mtime)
    if not files:
        return {}, None
    path = files[-1]
    m = re.search(r"(\d{4}-\d{2}-\d{2})", path.name)
    with open(path, newline="", encoding="utf-8-sig") as f:
        rows = {r["Symbol"].strip().upper(): r for r in csv.DictReader(f) if r.get("Symbol")}
    return rows, (m.group(1) if m else None)


def _col(row: dict, start: str):
    """Zacks headers carry markup ('Upgrades<br />(1 Wk)'), so match on how they start."""
    return next((v for k, v in row.items() if k and k.startswith(start)), None)


# ---------- the check ----------

def _eu(n: float) -> str:
    return f"{n:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


RATING_WORDS = {1: "strong buy", 2: "buy", 3: "hold", 4: "sell", 5: "strong sell"}


def _rating_words(abr: float) -> str:
    """Where an average rating (1 strong buy … 5 strong sell) sits, in words: 2,25 reads
    'between buy (2) and hold (3)', so a small move is not mistaken for a move to sell."""
    low = max(1, min(5, int(abr)))
    if abr - low < 0.05 or low == 5:
        return f"at {RATING_WORDS[low]} ({low})"
    if low + 1 - abr < 0.05:
        return f"at {RATING_WORDS[low + 1]} ({low + 1})"
    return f"between {RATING_WORDS[low]} ({low}) and {RATING_WORDS[low + 1]} ({low + 1})"


def _pct(r: float, sign: bool = True) -> str:
    s = f"{abs(r) * 100:,.1f}".replace(",", "X").replace(".", ",").replace("X", ".") + "%"
    return (("+" if r > 0 else "−" if r < 0 else "") + s) if sign else s


def _d(iso: str) -> str:
    return datetime.strptime(iso[:10], "%Y-%m-%d").strftime("%d.%m.%Y")


def _price_trend(closes: dict) -> Optional[dict]:
    days = sorted(closes)
    if len(days) < 60:
        return None
    c = [closes[d] for d in days]
    avg_now = sum(c[-50:]) / 50
    avg_before = sum(c[-60:-10]) / 50
    return {"vs_avg": c[-1] / avg_now - 1, "avg_falling": avg_now < avg_before, "four_weeks": c[-1] / c[-21] - 1}


def market_cue(closes: dict) -> Optional[dict]:
    """Where the S&P 500 stands against its 50-day average, and how many closes in a row it
    has been on that side. `met` once it has been above for MARKET_CUE_DAYS."""
    days = sorted(closes)
    if len(days) < 51 + MARKET_CUE_DAYS:
        return None
    c = [closes[d] for d in days]
    side = None
    streak = 0
    for i in range(len(c) - 1, 49, -1):
        above = c[i] > sum(c[i - 49:i + 1]) / 50
        if side is None:
            side = above
        if above != side:
            break
        streak += 1
    avg = sum(c[-50:]) / 50
    return {"above": side, "streak": streak, "vs_avg": c[-1] / avg - 1,
            "met": bool(side and streak >= MARKET_CUE_DAYS), "as_of": days[-1]}


def market_cue_text(cue: dict) -> str:
    if cue["above"]:
        if cue["met"]:
            return (f"Market cue met: the S&P 500 has closed above its 50-day average for {cue['streak']} days "
                    f"in a row ({_pct(cue['vs_avg'])}). That is your cue for moving the parked money.")
        return (f"Market: the S&P 500 is above its 50-day average ({_pct(cue['vs_avg'])}), "
                f"{cue['streak']} of {MARKET_CUE_DAYS} days in a row so far.")
    return (f"Market: the S&P 500 is below its 50-day average ({_pct(cue['vs_avg'])}), "
            f"for {cue['streak']} days. Your cue is {MARKET_CUE_DAYS} closes in a row above it.")


def _down_streak(closes: dict) -> int:
    c = [closes[d] for d in sorted(closes)]
    n = 0
    while n + 1 < len(c) and c[-1 - n] < c[-2 - n]:
        n += 1
    return n


def double_bottom(closes: dict, since: str) -> Optional[dict]:
    """A W confirmed on or after `since` (24.11.2026, her request after learning the pattern).
    The textbook checks, on daily closes: a real fall first (10%+ in the 60 days before the
    first low), two lows within 5% of each other, 15 to 120 trading days apart, a peak
    between them at least 8% higher, and the first close above that peak (the confirmation).
    Volume is the one textbook check missing: L&S gives prices only."""
    d = sorted(closes)
    c = [closes[x] for x in d]
    n, w = len(c), 10
    troughs = [i for i in range(w, n) if c[i] == min(c[max(0, i - w):i + w + 1])]
    best = None
    for a, i in enumerate(troughs):
        if max(c[max(0, i - 60):i] or [0]) < c[i] * 1.10:
            continue
        for j in troughs[a + 1:]:
            if j - i < 15 or j - i > 120 or abs(c[j] / c[i] - 1) > 0.05:
                continue
            pk = max(range(i, j + 1), key=lambda k: c[k])
            if c[pk] / max(c[i], c[j]) - 1 < 0.08:
                continue
            conf = next((k for k in range(j + 1, n) if c[k] > c[pk]), None)
            # Latest confirmation first; among pairs confirmed the same day, the deepest lows
            # (the real bottom, as a person would draw the W).
            key = (conf or 0, -min(c[i], c[j]))
            if conf is not None and d[conf] >= since and (best is None or key > best["key"]):
                best = {"low1": (d[i], c[i]), "low2": (d[j], c[j]), "peak": (d[pk], c[pk]),
                        "confirmed": (d[conf], c[conf]), "key": key}
    return best


def w_text(w: dict) -> str:
    depth = w["peak"][1] - min(w["low1"][1], w["low2"][1])
    return (f"W confirmed (double bottom): lows {_eu(w['low1'][1])} ({_d(w['low1'][0])}) and {_eu(w['low2'][1])} "
            f"({_d(w['low2'][0])}), closed above the middle peak {_eu(w['peak'][1])} on {_d(w['confirmed'][0])}. "
            f"Textbook stop loss: below {_eu(w['low2'][1])}. Textbook target: about {_eu(w['peak'][1] + depth)} "
            f"(the depth of the W added above the middle peak; a rule of thumb, not a forecast).")


V_DROP = 0.15         # a one-day fall this big starts the count
V_WINDOW_DAYS = 252   # trading days a recovery may take
V_DIP = 0.08          # a dip this deep on the way up is a second low, not a straight V


def v_recovery(closes: dict, since: str) -> Optional[dict]:
    """A V completed on or after `since` (her falling rule, 22.12.2026): after a one-day fall
    of 15%+, the first close above the close on the day before it. A second big fall before
    that belongs to the same episode, so a half recovery is never reported."""
    d = sorted(closes)
    c = [closes[x] for x in d]
    found, i = None, 1
    while i < len(c):
        if c[i] / c[i - 1] - 1 > -V_DROP:
            i += 1
            continue
        end = min(i + V_WINDOW_DAYS, len(c))
        rec = next((k for k in range(i + 1, end) if c[k] > c[i - 1]), None)
        if rec is None:
            i = end
            continue
        if d[rec] >= since:
            low = min(range(i, rec), key=lambda k: c[k])
            top, dip = c[low], 0.0
            for p in c[low:rec]:
                top = max(top, p)
                dip = max(dip, 1 - p / top)
            found = {"before": (d[i - 1], c[i - 1]), "drop": (d[i], c[i] / c[i - 1] - 1),
                     "low": (d[low], c[low]), "confirmed": (d[rec], c[rec]), "dip": dip}
        i = rec + 1
    return found


def v_text(v: dict) -> str:
    shape = ("V completed" if v["dip"] < V_DIP
             else f"Back above its price before the drop (not a straight V, it dipped {_pct(v['dip'], sign=False)} on the way)")
    return (f"{shape}: fell {_pct(v['drop'][1], sign=False)} on {_d(v['drop'][0])}, low {_eu(v['low'][1])} "
            f"({_d(v['low'][0])}), closed at {_eu(v['confirmed'][1])} on {_d(v['confirmed'][0])}, above the "
            f"{_eu(v['before'][1])} from before the drop. The other half of your falling rule: next year's estimate not cut.")


def _close_on(closes: dict, day: str) -> Optional[tuple]:
    """The last close on or before `day`, within a week of it (else the series is too short)."""
    before = [d for d in closes if d <= day]
    if not before:
        return None
    d = max(before)
    return (d, closes[d]) if (date.fromisoformat(day) - date.fromisoformat(d)).days <= 7 else None


def market_lag(closes: dict, market: dict, bought: str) -> Optional[dict]:
    """Her rule 4 (28.11.2026): a stock 10+ points behind an S&P 500 fund over 12 months gets
    a review. The window starts at her purchase when that is later, since a lag from before
    she bought was known when she bought; under LAG_MIN_DAYS of window, no reading."""
    if not closes or not market:
        return None
    last = max(closes)
    start = (date.fromisoformat(last) - timedelta(days=365)).isoformat()
    since_buy = bool(bought) and bought > start
    if since_buy:
        start = bought
    if (date.fromisoformat(last) - date.fromisoformat(start)).days < LAG_MIN_DAYS:
        return None
    a, m0, m1 = _close_on(closes, start), _close_on(market, start), _close_on(market, last)
    if not (a and m0 and m1):
        return None
    stock, mkt = closes[last] / a[1] - 1, m1[1] / m0[1] - 1
    return {"stock": stock, "market": mkt, "gap": stock - mkt, "since_buy": since_buy, "start": start}


# ---------- the "numbers up, price not yet" test (13.12.2026) ----------
# Her question in the rules review: her best buys came *before* a stock's big climb (VLO in
# June, TSM in September), when profit estimates were rising and the price hadn't followed.
# Can that be spotted? Estimates are stored only from 26.10.2026, so it can't be tested on the
# past. This records it going forward instead: every Monday, each watch-list stock with its
# 4-week estimate change and price change, flagged when the estimate rose and the price barely
# moved; one and three months later, what it did against the S&P 500 fund. Every stock is
# recorded, flagged or not, so the flagged ones have something to be compared with.
LEAD_TEST_FILE = DATA_DIR / "lead_test.json"
LEAD_EST_UP = 0.02      # next year's estimate up 2% or more…
LEAD_PRICE_MAX = 0.05   # …while the price rose less than 5% (or fell)
LEAD_WINDOW = 27        # about 4 weeks of exports
LEAD_MIN_WINDOW = 13    # a newer watch-list stock is read over 2+ weeks meanwhile
LEAD_AFTER = (("1m", 28), ("3m", 91))


def load_lead_test() -> list:
    return json.loads(LEAD_TEST_FILE.read_text()) if LEAD_TEST_FILE.exists() else []


def save_lead_test(records: list) -> None:
    tmp = LEAD_TEST_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(records, indent=1))
    os.replace(tmp, LEAD_TEST_FILE)


def lead_reading(points: dict, closes: dict, today: date) -> Optional[dict]:
    """One stock's estimate change and price change over the same ~4 weeks of exports. None
    when it isn't in a recent export (dropped from her Zacks portfolio: its last estimate is old)."""
    if not points or not closes:
        return None
    latest = max(points)
    if (today - date.fromisoformat(latest)).days > STALE_DAYS:
        return None
    base = _point_before(points, latest, LEAD_WINDOW) or _point_before(points, latest, LEAD_MIN_WINDOW)
    if not base or not base[1].get("next") or base[1]["next"] <= 0 or points[latest].get("next") is None:
        return None
    p0, p1 = _close_on(closes, base[0]), _close_on(closes, latest)
    if not p0 or not p1:
        return None
    est, price = _change(points, base[0], latest), p1[1] / p0[1] - 1
    if est is None:
        return None
    return {"from": base[0], "to": latest, "est_change": est, "price_change": price,
            "flagged": est >= LEAD_EST_UP and price < LEAD_PRICE_MAX}


LEAD_THIN = 2           # this many analysts or fewer: one or two people's number
LEAD_BROAD = 5          # this many or more: broad
LEAD_SECTOR_FELL = -0.03  # the sector's move over the same weeks that counts as falling
LEAD_GAP = 0.05           # 5 points between stock and sector count as apart


# The sector funds moved to sectors.SECTOR_FUND_ISIN (13.12.2026), shared with the watch list.


def lead_context(ticker: str, broker: dict, reading: dict) -> dict:
    """What turns the two numbers into a reading (her words, 13.12: "it's just summarising
    data, but no insights"): how many analysts stand behind the estimate (Broker export),
    and what the stock's sector did over the same weeks as the estimate change. Fields are
    left out when unknown."""
    out = {}
    row = broker.get(ticker)
    if row:
        out["analysts"] = int(sum(_num(_col(row, c)) or 0 for c in ("# Buy", "# Hold", "# Sell")))
    try:
        import ls_tc
        import sectors
        sector = sectors.ticker_sector(ticker)
        isin = sectors.SECTOR_FUND_ISIN.get(sector)
        if isin:
            closes = ls_tc.daily_closes(isin)
            a, b = _close_on(closes, reading["from"]), _close_on(closes, reading["to"])
            if a and b:
                out.update({"sector": sector, "sector_change": b[1] / a[1] - 1})
    except Exception:
        pass  # the reading says less, the line still goes out
    return out


def lead_kind(c: dict) -> str:
    """One plain reading, from a few fixed cases. Describes; never says buy."""
    n, s, sec = c.get("analysts"), c.get("stock_change"), c.get("sector_change")
    if n is not None and n <= LEAD_THIN:
        return "thin"
    if s is not None and sec is not None:
        if s <= sec - LEAD_GAP:
            return "lags_sector"
        if sec <= LEAD_SECTOR_FELL and s >= sec + LEAD_GAP and (n or 0) >= LEAD_BROAD:
            return "holds_up"
        return "with_sector"
    return "unknown"


LEAD_READING = {
    "thin": "Thin: one or two people's number. Check who raised it, and why.",
    "lags_sector": "It lags its own sector while its numbers improved: the market may doubt the estimate, or know something. Find out why first.",
    # Not named after TSM: checked 13.12, TSM in Sept 2026 moved with tech (−1,3% vs −2,8%
    # before the buy, +9,5% vs +10,6% after), so it was never this case.
    "holds_up": "Broad support from analysts, and it holds up while its sector falls: the better numbers may be what's holding it up.",
    "with_sector": "It moves with its sector, so the flat price is the sector's mood more than the company.",
    "unknown": "Not enough to read it: no analyst count or sector move this week.",
}


def lead_test_week(records: list, tickers: list, closes_by: dict, market: dict, today: date,
                   broker: Optional[dict] = None, context=lead_context) -> tuple:
    """This week's readings added (once per ISO week) and older ones' results filled in.
    Returns (records, this week's flagged, results completed this week)."""
    hist, week = _load_history(), today.strftime("%G-W%V")
    records = [dict(r) for r in records]
    done = []
    for r in records:
        for label, days in LEAD_AFTER:
            key = f"after_{label}"
            target = (date.fromisoformat(r["on"]) + timedelta(days=days)).isoformat()
            if key in r or target > today.isoformat():
                continue
            s, m = _close_on(closes_by.get(r["ticker"]) or {}, target), _close_on(market, target)
            if s and m and r.get("price") and r.get("market"):
                r[key] = {"stock": s[1] / r["price"] - 1, "market": m[1] / r["market"] - 1}
                done.append((r, label))
    flagged = []
    if not any(r["week"] == week for r in records):
        m_now = _close_on(market, today.isoformat())
        for t in tickers:
            closes = closes_by.get(t) or {}
            reading = lead_reading(hist.get(t) or {}, closes, today)
            now = _close_on(closes, today.isoformat())
            if not reading or not now or not m_now:
                continue
            records.append({"ticker": t, "week": week, "on": today.isoformat(), "price": now[1],
                            "market": m_now[1], **reading})
            if reading["flagged"]:
                # Kept with the record, so the score can later say which reading worked.
                c = {**context(t, broker or {}, reading), "stock_change": reading["price_change"]}
                records[-1].update({"context": c, "reading": lead_kind(c)})
                flagged.append(records[-1])
    return records, flagged, done


def lead_test_lines(records: list, flagged: list, done: list) -> list:
    """The email's part: this week's flagged stocks, and the score so far."""
    lines = []
    for r in flagged:
        c = r.get("context") or {}
        facts = []
        if c.get("analysts") is not None:
            facts.append(f"{c['analysts']} analyst{'s' if c['analysts'] != 1 else ''} cover it")
        if c.get("sector_change") is not None:
            facts.append(f"its sector ({c['sector']}) {_pct(c['sector_change'])} over the same weeks")
        lines.append(f"  - {r['ticker']}: next year's profit estimate {_pct(r['est_change'])} since {_d(r['from'])}, "
                     f"price {_pct(r['price_change'])}.")
        if facts:
            said = "; ".join(facts)
            lines.append(f"    {said[0].upper()}{said[1:]}.")
        lines.append(f"    {LEAD_READING[r.get('reading', 'unknown')]}")
    for r, label in done:
        if r["flagged"]:
            a = r[f"after_{label}"]
            lines.append(f"  - Result, {r['ticker']} (flagged {_d(r['on'])}), {'1 month' if label == '1m' else '3 months'} later: "
                         f"{_pct(a['stock'])}, S&P 500 fund {_pct(a['market'])}.")
    score = []
    for label, name in (("1m", "a month"), ("3m", "3 months")):
        key = f"after_{label}"
        f = [r for r in records if r["flagged"] and key in r]
        o = [r for r in records if not r["flagged"] and key in r]
        if f:
            beat = lambda rs: sum(1 for r in rs if r[key]["stock"] > r[key]["market"])
            score.append(f"after {name}, {beat(f)} of {len(f)} flagged beat the S&P 500 fund"
                         + (f" (not flagged: {beat(o)} of {len(o)})" if o else ""))
    if score:
        lines.append("  So far: " + "; ".join(score) + ".")
    if not lines:
        return []
    return ["Test: estimates up, price not yet (watch list; a test, not a reason to buy):"] + lines + [""]


def _usd_words(v: float) -> str:
    """'$1,0 million', '$350 thousand', as usdWords() in app.js."""
    if v >= 1e9:
        return f"${v / 1e9:.1f} billion".replace(".", ",")
    if v >= 1e6:
        return f"${v / 1e6:.1f} million".replace(".", ",")
    return f"${round(v / 1e3)} thousand" if v >= 1e3 else f"${round(v)}"


def _roles(people: list) -> str:
    """'Chief Executive Officer, 3 board members': who bought, as titles; SEC's 'Director' is a board member."""
    counts = {}
    for p in people:
        role = "board member" if (p.get("title") or "").lower() == "director" else (p.get("title") or "insider")
        counts[role] = counts.get(role, 0) + 1
    return ", ".join(r if n == 1 else f"{n} {r}s" for r, n in sorted(counts.items(), key=lambda x: x[0] == "board member"))


def _growth(point: dict) -> Optional[float]:
    if point and point.get("this") and point["this"] > 0 and point.get("next") is not None:
        return point["next"] / point["this"] - 1
    return None


def build(holdings: list, growth: dict, closes_for, state: dict, scores: Optional[dict] = None,
          reports: Optional[dict] = None, bloc: Optional[dict] = None, review_pct: Optional[float] = None,
          watch_closes: Optional[dict] = None, market_closes: Optional[dict] = None,
          clusters: Optional[dict] = None, lead_closes: Optional[dict] = None,
          today: Optional[date] = None) -> dict:
    """Subject, body, and the ranks and Opportunities B scores to remember for next week.
    `closes_for(holding)` returns {date: close}; `scores` is {ticker: composite} (computed by
    the caller, since it costs Finnhub calls)."""
    scores, reports = scores or {}, reports or {}
    last_scores = state.get("scores") or {}
    seen_periods = state.get("periods") or {}
    today = today or date.today()
    hist = _load_history()
    update, update_date = latest_export("update")
    broker, broker_date = latest_export("broker")
    checkpoints = json.loads(CHECKPOINTS_FILE.read_text()) if CHECKPOINTS_FILE.exists() else []
    last_ranks = state.get("ranks") or {}
    held = {h["ticker"] for h in holdings}

    flagged, quiet, raised, ranks = [], [], [], {}
    to_update = []  # her wrong-if lines left on a year that has become "this year"
    smaller = []  # (ticker, line): context, not a warning (her point 14.12: three stocks
    # flagged "worth a look" whose facts were fine made her worry for nothing)
    export_days, compared_days = set(), set()
    for h in holdings:
        t = h["ticker"]
        lines = []
        g = growth.get(t) or {}
        this_est, next_est = g.get("this_fy_est"), g.get("next_fy_est")

        # Her time limit (01.12.2026, checklist step 4): how long she gives it, and what she
        # expected to see by then. Said from the week it falls in, and every week after until
        # she moves or removes it.
        limit = h.get("time_limit") or {}
        by = limit.get("by")
        if by and by <= (today + timedelta(days=6)).isoformat():
            when = "has passed" if by < today.isoformat() else "is this week"
            lines.append(f"Your time limit ({_d(by)}) {when}. What you expected to see by then: {limit.get('expect', '(not written)')}")

        points = hist.get(t) or {}
        latest = max(points) if points else None
        cur = points[latest] if points else {}

        # Her own wrong-if, where it is a number. The line belongs to the year that was "next
        # year" when she set it; after the year moves on, that year is "this year".
        floor = h.get("estimate_floor")
        if floor:
            set_on = (h.get("estimate_floor_set_on") or limit.get("set_on") or h.get("purchase_date") or "")[:10]
            at_set = [d for d in points if d <= set_on]
            set_day = max(at_set) if at_set else (min(points) if points else None)
            moved = bool(set_day) and _moved_between(points, set_day, latest)
            est = cur.get("this") if moved else (cur.get("next") if points else next_est)
            if est is not None and est < floor:
                which = "this year's" if moved else "next year's"
                lines.append(f"Your wrong-if: {which} estimate is ${_eu(est)}, below your line of ${_eu(floor)}.")
            if moved and cur.get("next"):
                to_update.append(f"{t}: the financial year moved on. Your wrong-if line (${_eu(floor)}) was for the "
                                 f"year that is now \"this year\" (${_eu(cur['this'])}). For the new next year "
                                 f"(${_eu(cur['next'])}), 3% under would be ${_eu(cur['next'] * 0.97)}.")

        # Estimates, week on week and over four weeks, always the same financial year on both
        # sides (see _rolled).
        if points:
            export_days.add(latest)
            week = _point_before(points, latest, 6)
            month = _point_before(points, latest, 27)
            if week and _moved_between(points, week[0], latest):
                smaller.append((t, f"the financial year moved on this week: \"next year\" is now the following "
                                   f"year (${_eu(cur['next'])}); estimates are compared for the same year"))
            # Her line: growth next year dropping under 25%, said the week it crosses, not every
            # week after (MSFT, WST and BLCO were already under it when she set it). Not across
            # a year change, which compares two different pairs of years.
            g_now, g_week = _growth(cur), _growth(week[1]) if week else None
            if (g_now is not None and g_week is not None and g_week >= GROWTH_LINE > g_now
                    and not _moved_between(points, week[0], latest)):
                # Her point (14.12, TTWO): "dropped" read as a cut, when both years were raised
                # and this year more. Say which year moved.
                was = week[1]
                ch_this = cur["this"] / was["this"] - 1 if was.get("this") else None
                ch_next = cur["next"] / was["next"] - 1 if was.get("next") else None
                why = ""
                if ch_this is not None and ch_next is not None and ch_next > -ESTIMATE_MOVE and ch_this > ch_next:
                    raised_next = "also raised" if ch_next >= ESTIMATE_MOVE else "about the same"
                    why = (f", because this year's estimate was raised {_pct(ch_this)}"
                           f" and next year's {raised_next} ({_pct(ch_next)}). Not a cut")
                text = f"Expected growth next year now under your 25% line: {_pct(g_week)} → {_pct(g_now)}{why}"
                # Raised, not cut: worth knowing against her line, not a warning.
                (smaller.append((t, text[0].lower() + text[1:])) if why else lines.append(text + "."))
            # Since purchase: the estimate on the day she bought (or the earliest recorded).
            bought = (h.get("purchase_date") or "")[:10]
            if bought:
                before = [d for d in points if d <= bought]
                base_day = max(before) if before else min(points)
                base, now_same = points[base_day].get("next"), _same_year(points, base_day, latest)
                if base and now_same is not None and base_day != latest and now_same / base - 1 <= -ESTIMATE_CUT:
                    when = f"when you bought ({_d(bought)})" if before else f"since {_d(base_day)}, the earliest recorded"
                    label = _year_label(points, base_day, latest, "when you bought")
                    lines.append(f"{label} lower than {when}: ${_eu(base)} → ${_eu(now_same)} ({_pct(now_same / base - 1)}).")
            ch = _change(points, week[0], latest) if week else None
            if ch is not None:
                compared_days.add(week[0])
                old, now = week[1]["next"], _same_year(points, week[0], latest)
                if ch <= -ESTIMATE_MOVE:
                    # Her rule 2 (14.12.2026: "since I got it … or perhaps both"): worth a look
                    # when lower than when she bought (above), or cut two weeks in a row, 2%+
                    # together. A single week's cut is context.
                    prev = _point_before(points, week[0], 6)
                    ch_prev = _change(points, prev[0], week[0]) if prev else None
                    total = _change(points, prev[0], latest) if prev else None
                    if ch_prev is not None and total is not None and ch_prev <= -ESTIMATE_MOVE and total <= -ESTIMATE_CUT:
                        label = _year_label(points, prev[0], latest, "two weeks ago")
                        lines.append(f"{label} cut two weeks in a row: ${_eu(prev[1]['next'])} → "
                                     f"${_eu(_same_year(points, prev[0], week[0]))} → ${_eu(_same_year(points, prev[0], latest))} "
                                     f"({_pct(total)}). Your rule 2.")
                    else:
                        ch4 = _change(points, month[0], latest) if month else None
                        four = f", {_pct(ch4)} over four weeks" if ch4 is not None else ""
                        label = _year_label(points, week[0], latest, "last week")
                        smaller.append((t, f"{label[0].lower() + label[1:]} lower this week, ${_eu(old)} → ${_eu(now)} ({_pct(ch)}{four})"))
                elif ch >= ESTIMATE_MOVE:
                    raised.append(f"{t} {_pct(ch)}")
        # VLO's lesson (rules file, lesson 4): not cut is not the same as growing.
        if this_est and next_est is not None and this_est > 0 and next_est < this_est:
            lines.append(f"Next year's profit per share expected below this year's: ${_eu(this_est)} → ${_eu(next_est)} ({_pct(next_est / this_est - 1)}).")

        # Zacks Rank and analysts.
        rank = _num(_col(update.get(t, {}), "Zacks Rank"))
        if rank:
            ranks[t] = int(rank)
            was = last_ranks.get(t)
            if was and rank > was:
                lines.append(f"Zacks Rank worse: {was} → {int(rank)}.")
            elif rank >= 4 and not was:
                lines.append(f"Zacks Rank {int(rank)} (sell side).")
        # A profit miss, said once: the first week a new quarter appears with profit under
        # the estimate. MSFT's wrong-if, and it fits every holding.
        rep_ = reports.get(t)
        if rep_ and rep_.get("period") != seen_periods.get(t) and t in seen_periods:
            if rep_.get("actual") is not None and rep_.get("estimate") is not None and rep_["actual"] < rep_["estimate"]:
                lines.append(f"Missed at its last report: profit per share ${_eu(rep_['actual'])} against ${_eu(rep_['estimate'])} expected.")
        sc, was_sc = scores.get(t), last_scores.get(t)
        if sc is not None and was_sc is not None and was_sc - sc >= SCORE_DROP:
            lines.append(f"Opportunities B score down: {_eu(was_sc)} → {_eu(sc)}.")
        b = broker.get(t)
        if b:
            down = _num(_col(b, "Downgrades")) or 0
            abr_ch = _num(_col(b, "Change")) or 0
            if down:
                smaller.append((t, f"{int(down)} analyst downgrade{'s' if down > 1 else ''} this week"))
            elif abr_ch >= 0.1:
                abr = _num(_col(b, "ABR"))
                # Her point (14.12, BLCO 2,12 → 2,25): "worse" with "5 = strong sell" read like a
                # move towards sell. Name where the average now sits instead.
                smaller.append((t, f"analysts slightly less positive: {_eu(abr - abr_ch)} → {_eu(abr)}, "
                                   f"{_rating_words(abr)}"))

        # Price: stop loss and trend.
        price, stop = h.get("current_price"), h.get("stop_price")
        if price and stop:
            gap = price / stop - 1
            if gap < 0:
                lines.append(f"Below its stop loss ({_eu(stop)}) by {_pct(-gap, sign=False)}.")
            elif gap <= NEAR_STOP:
                lines.append(f"{_pct(gap, sign=False)} above its stop loss ({_eu(stop)}).")
        closes = closes_for(h) or {}
        streak = _down_streak(closes)
        if streak >= DOWN_DAYS:
            lines.append(f"Fell {streak} days in a row.")
        w = double_bottom(closes, (today - timedelta(days=7)).isoformat())
        if w:
            lines.append(w_text(w))
        trend = _price_trend(closes)
        if trend and trend["vs_avg"] < 0 and trend["avg_falling"]:
            lines.append(f"Falling: below its 50-day average, which is itself going down; {_pct(trend['four_weeks'])} in four weeks.")
        # Rule 4: lagging the market. A review, not a sell: the profit line says which kind.
        lag = market_lag(closes, market_closes or {}, (h.get("purchase_date") or "")[:10])
        if lag and lag["gap"] <= -LAG_LINE:
            when = f"since you bought it ({_d(lag['start'])})" if lag["since_buy"] else "over 12 months"
            gr = next_est / this_est - 1 if this_est and this_est > 0 and next_est is not None else None
            if gr is None:
                profit = "No profit estimate to compare."
            elif gr > 0:
                profit = f"Profit still expected to grow {_pct(gr)} next year, so it may just have got cheaper."
            else:
                profit = f"Profit not expected to grow next year ({_pct(gr)}), so it may have stopped working."
            lines.append(f"Lagging the market {when}: {_pct(lag['stock'])} against {_pct(lag['market'])} "
                         f"for the S&P 500 fund. Your rule 4: review. {profit}")

        # A report soon: time to write the decision question first.
        report = g.get("next_report_date")
        if report and today.isoformat() <= report <= (today + timedelta(days=REPORT_SOON_DAYS)).isoformat():
            written = any(cp.get("ticker") == t and cp.get("report_date") == report for cp in checkpoints)
            lines.append(f"Reports on {_d(report)}." + (" Your decision question is ready." if written else " No decision question written yet."))

        if lines:
            flagged.append((t, lines))
        elif not any(s_t == t for s_t, _ in smaller):
            quiet.append(t)

    head = [f"Weekly check — {today.strftime('%d.%m.%Y')}", ""]
    if export_days:
        latest = max(export_days)
        head.append(
            f"Estimates: your Growth export of {_d(latest)}"
            + (f", compared with {_d(max(compared_days))}." if compared_days else ". Nothing a week older to compare with yet.")
        )
        if (today - date.fromisoformat(latest)).days > STALE_DAYS:
            head.append("That export is more than a week old: export Growth again for current estimates.")
    for name, d in (("Daily update", update_date), ("Broker recs", broker_date)):
        if not d:
            head.append(f"No '{name}' export found, so its part is missing.")
        elif (today - date.fromisoformat(d)).days > STALE_DAYS:
            head.append(f"Your '{name}' export is from {_d(d)}: export it again for this week's figures.")
    head.append("")

    # The portfolio as a whole: her two rules that no single holding can show.
    total = sum(h["shares"] * h["current_price"] for h in holdings)
    if bloc and bloc.get("tickers"):
        was = state.get("bloc_pct")
        head.append(
            f"Moving together: {' · '.join(bloc['tickers'])}, {_pct(bloc['weight_pct'] / 100, sign=False)} of your active money"
            + (f" (last week {_pct(was / 100, sign=False)})." if was is not None else ".")
        )
    elif bloc is not None:
        head.append("Moving together: no group of your holdings moves together right now.")
    if review_pct and total:
        past = sorted(((h["ticker"], h["shares"] * h["current_price"] / total) for h in holdings
                       if h["shares"] * h["current_price"] / total * 100 >= review_pct), key=lambda x: -x[1])
        if past:
            head.append(f"Past your {review_pct:g}% review line: " + " · ".join(f"{t} ({_pct(p, sign=False)})" for t, p in past) + ".")
    cue = market_cue(market_closes or {})
    if cue:
        head.append(market_cue_text(cue))
    head.append("")

    body = head
    if flagged:
        body.append("Worth a look:")
        for t, lines in flagged:
            body += ["", t] + [f"  - {l}" for l in lines]
        body.append("")
    # Watch list: only a W confirmed or a V completed this week, the moments her falling rule
    # waits for.
    watch_ws = []
    for t, closes in (watch_closes or {}).items():
        w = double_bottom(closes or {}, (today - timedelta(days=7)).isoformat())
        if w:
            watch_ws.append(f"{t}: {w_text(w)}")
        v = v_recovery(closes or {}, (today - timedelta(days=7)).isoformat())
        if v:
            watch_ws.append(f"{t}: {v_text(v)}")
    if watch_ws:
        body += ["On your watch list:"] + [f"  - {x}" for x in watch_ws] + [""]
    # Insiders buying together (13.12.2026): each cluster said once, while it is recent.
    seen_clusters = state.get("insider_clusters") or []
    new_clusters = {t: c for t, c in (clusters or {}).items()
                    if c and f"{t}:{c['start']}" not in seen_clusters
                    and (today - date.fromisoformat(c["end"])).days <= CLUSTER_RECENT_DAYS}
    if new_clusters:
        body.append("Insiders buying together (the strongest insider sign; a reason to look, not to buy):")
        for t, c in new_clusters.items():
            when = f"on {_d(c['start'])}" if c["days"] == 1 else f"within {c['days']} days ({_d(c['start'])} – {_d(c['end'])})"
            body.append(f"  - {t} ({'holding' if t in held else 'watch list'}): {len(c['people'])} insiders bought {when}, "
                        f"{_usd_words(c['value'])} together: {_roles(c['people'])}.")
        body.append("")
    lead_records, flagged_lead, lead_done = lead_test_week(
        load_lead_test(), list(watch_closes or {}), lead_closes or watch_closes or {}, market_closes or {}, today,
        broker=broker)
    body += lead_test_lines(lead_records, flagged_lead, lead_done)
    if to_update:
        body += ["Lines to set again (the financial year moved on):"] + [f"  - {x}" for x in to_update] + [""]
    if smaller:
        body += ["Smaller changes (context, not warnings):"] + [f"  - {t}: {l}." for t, l in smaller] + [""]
    if raised:
        body.append("Next year's estimate raised this week: " + " · ".join(raised) + ".")
    if quiet:
        body.append("Nothing new: " + " · ".join(quiet) + ".")
    body += ["", "Facts only. Whether any of this changes your reason to own a stock is your call."]

    n = len(flagged)
    subject = f"Weekly check: {n} holding{'s' if n != 1 else ''} worth a look" if n else "Weekly check: nothing worth a look"
    return {"subject": subject, "body": "\n".join(body), "ranks": ranks,
            "scores": {t: v for t, v in scores.items() if v is not None},
            "periods": {**seen_periods, **{t: r["period"] for t, r in reports.items() if r}},
            "bloc_pct": bloc["weight_pct"] if bloc and bloc.get("tickers") else None,
            "insider_clusters": seen_clusters + [f"{t}:{c['start']}" for t, c in new_clusters.items()],
            "lead_test": lead_records}


def due(state: dict, today: Optional[date] = None) -> bool:
    """Once per ISO week, from Monday on: a missed Monday goes out on the next day's run."""
    today = today or date.today()
    return state.get("last_week") != today.strftime("%G-W%V")


def load_state() -> dict:
    return json.loads(STATE_FILE.read_text()) if STATE_FILE.exists() else {}


def mark_sent(report: dict, today: Optional[date] = None) -> None:
    today = today or date.today()
    STATE_FILE.write_text(json.dumps({"last_week": today.strftime("%G-W%V"), "sent_on": today.isoformat(),
                                      **{k: report.get(k) for k in ("ranks", "scores", "periods", "bloc_pct", "insider_clusters")}}, indent=1))


def export_reminder(growth_imported_at: Optional[str], today: Optional[date] = None) -> Optional[dict]:
    """The Sunday email (her request, 24.11.2026): which Zacks exports tomorrow's check still
    needs. None on other days, when all three were exported this weekend, or once sent."""
    today = today or date.today()
    if today.weekday() != 6:
        return None
    if REMINDER_FILE.exists() and json.loads(REMINDER_FILE.read_text()).get("sent_on") == today.isoformat():
        return None
    saturday = (today - timedelta(days=1)).isoformat()
    exports = [
        ("Growth", "next year's estimates", (growth_imported_at or "")[:10] or None),
        ("Daily update", "Zacks Rank", latest_export("update")[1]),
        ("Broker recs", "analyst upgrades and downgrades", latest_export("broker")[1]),
    ]
    needed = [e for e in exports if not e[2] or e[2] < saturday]
    if not needed:
        return None
    done = [e[0] for e in exports if e not in needed]
    body = ["For tomorrow's weekly check, export these from your Zacks portfolio page",
            "(open the tab, then press Export):", ""]
    body += [f"  - {name} ({what}): " + (f"last export {_d(d)}" if d else "no export yet") for name, what, d in needed]
    body.append("")
    if done:
        body += [f"Already exported this weekend: {', '.join(done)}.", ""]
    body.append("The tool picks the files up from Downloads by itself. Anything you don't export is"
                " checked from the older file, and the Monday email says so when it is more than a week old.")
    n = len(needed)
    return {"subject": f"Zacks: {n} export{'s' if n != 1 else ''} for tomorrow's weekly check", "body": "\n".join(body)}


def mark_reminded(today: Optional[date] = None) -> None:
    REMINDER_FILE.write_text(json.dumps({"sent_on": (today or date.today()).isoformat()}))


def finnhub_readings(tickers: list) -> tuple:
    """Each holding's Opportunities B composite and its latest reported quarter (three free
    Finnhub calls each, a second apart for its rate limit). A failure leaves the ticker out
    rather than stopping the email."""
    import time
    import opportunities_b
    import prices
    scores, reports = {}, {}
    for i, t in enumerate(tickers):
        if i:
            time.sleep(1)
        try:
            r = opportunities_b.score_ticker(t)
            scores[t] = r["composite"] if r else None
        except Exception:
            scores[t] = None
        try:
            rows = prices.fetch_earnings_history(t, limit=1)
            reports[t] = rows[0] if rows else None
        except Exception:
            reports[t] = None
    return scores, reports
