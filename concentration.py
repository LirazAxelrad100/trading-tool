"""Which holdings move together — concentration by correlation, not just by size.

The % Portfolio column already shows how big each position is. It cannot show that several
positions are really one bet: on 2026-09-05 WDC, NVDA, MU, AMD and NBIS moved as a bloc worth
53.7% of the portfolio, while PLTR — the single largest position at 22% — turned out to
correlate *negatively* with most of them, so the intuitive "three quarters of this is AI" read
was wrong in an important way.

Free. `data/holdings_history.json` already records each holding's value once a day, and while
the share count is unchanged a change in value *is* a change in price, so no price history
needs fetching. That assumption is the one real trap here, and `_changed_dates()` guards it:
a sale or a new lot moves the value without the price moving, which would otherwise read as a
huge fake one-day return and corrupt every correlation that ticker is in.

The guard used to drop the whole holding, and the window started at the first day ever
recorded. Together those made the panel accumulate rather than refresh: by 2026-09-16 it was
measuring 33 days from 2026-08-15 with that start date frozen for good, so VLO, LNVGY and DK
were excluded permanently for lots bought on 2026-08-18, and TSM and DELL joined them the day
they were bought. A holding that changes shares once would never be seen again.

Two changes fix that. The window is the last `WINDOW_DAYS` days, so old behaviour falls off
the back. And a share change now masks **only the days it touches** — a new lot spoils the
return into that day and the one out of it, not the other eighty-eight — leaving every clean
day in the series. Days are therefore masked per ticker, so a pair is correlated over the days
both of them can vouch for, and a pair needs `MIN_RETURNS` shared days to be compared at all.
The same mask covers a holding bought mid-window, which simply has no value recorded on the
earlier days: it joins the panel on its own once it has enough days, instead of being excluded
by a rule it can never satisfy.

Descriptive only — it names the blocs and their combined weight, and never suggests what to
do about them.
"""

import bisect
import collections
import datetime
import math
import statistics
from typing import Optional

# n=21 daily returns puts the 5% significance level near r=0.43, so 0.5 asks for a little
# more than "probably not noise" without demanding a relationship this short a window can't
# evidence. Groups also report their own average correlation, since connected-component
# grouping can chain A-B-C together on two edges while A and C barely relate.
CORRELATION_THRESHOLD = 0.5
MIN_RETURNS = 10

# Only the last three months are measured. Without this the window started at the first day
# ever recorded and never moved, so the panel would eventually be describing last August
# alongside last week and calling the mixture "now".
WINDOW_DAYS = 90


def _returns(values: list) -> list:
    return [
        math.log(values[i] / values[i - 1])
        for i in range(1, len(values))
        if values[i - 1] > 0 and values[i] > 0
    ]


def _correlation(a: list, b: list) -> float:
    mean_a, mean_b = statistics.mean(a), statistics.mean(b)
    dev_a = math.sqrt(sum((x - mean_a) ** 2 for x in a))
    dev_b = math.sqrt(sum((y - mean_b) ** 2 for y in b))
    if not dev_a or not dev_b:
        return 0.0
    return sum((x - mean_a) * (y - mean_b) for x, y in zip(a, b)) / (dev_a * dev_b)


def _pair_correlation(a: list, b: list) -> Optional[float]:
    """Correlate two masked series over the days both can vouch for. None when they don't
    share enough of them — a number from four days is not a weaker answer, it is a different
    question."""
    both = [(x, y) for x, y in zip(a, b) if x is not None and y is not None]
    if len(both) < MIN_RETURNS:
        return None
    return _correlation([x for x, _ in both], [y for _, y in both])


def _changed_dates(holding: dict, sales: list) -> set:
    """The dates this position's share count moved. On those days its recorded value changed
    for a reason other than price."""
    ticker = holding["ticker"]
    dates = {(lot.get("purchase_date") or "")[:10] for lot in holding.get("lots") or []}
    # sales_history stores `sell_datetime` ("2026-07-27T16:19"), not `sell_date`.
    dates |= {
        (s.get("sell_datetime") or s.get("sell_date") or "")[:10]
        for s in sales if s.get("ticker") == ticker
    }
    return {d for d in dates if d}


def _masked_returns(values: list, dirty: list) -> list:
    """Daily log returns aligned to the dates that produced `values`, with None wherever the
    number would not be a clean price move: a missing snapshot, or a day the share count
    changed. Both ends of a change are dropped — the snapshot is taken at one moment in the
    day, so a purchase can land either side of it, and one extra day out of ninety is a
    cheaper mistake than one fabricated 300% return."""
    out = []
    for i in range(1, len(values)):
        before, after = values[i - 1], values[i]
        if before is None or after is None or before <= 0 or after <= 0:
            out.append(None)
        elif dirty[i] or dirty[i - 1]:
            out.append(None)
        else:
            out.append(math.log(after / before))
    return out


def _series_by_ticker(holdings: list, by_ticker: dict, sales: list, dates: list) -> dict:
    """Masked return series per held ticker, all aligned to the same date list."""
    series = {}
    for holding in holdings:
        ticker = holding["ticker"]
        points = by_ticker.get(ticker, {})
        changed = _changed_dates(holding, sales)
        values = [points.get(d) for d in dates]
        dirty = [d in changed for d in dates]
        series[ticker] = _masked_returns(values, dirty)
    return series


def _usable_days(series: list) -> int:
    return sum(1 for r in series if r is not None)


def _window(dates: list) -> list:
    """The last WINDOW_DAYS of recorded dates, so the panel describes now rather than
    everything since recording began."""
    if not dates:
        return dates
    cutoff = datetime.date.fromisoformat(dates[-1]) - datetime.timedelta(days=WINDOW_DAYS)
    return [d for d in dates if d >= cutoff.isoformat()]


# How far below the threshold still counts as "nearly". 0,48 against a 0,50 bar is not a
# distinction anyone can defend, and calling such a holding independent is the more wrong of
# the two available answers.
NEAR_MISS = 0.10


def _closest_link(ticker: str, tickers: list, correlations: dict, weights: dict) -> dict:
    """The holding this one moves with most, when that is close to the grouping threshold.

    A holding that misses the bar by two hundredths is filed under "moving on their own",
    which reads as diversification it does not provide. Real case (2026-09-17): DK and VLO
    correlate +0,48 — each other's strongest link by a wide margin, two refiners on the same
    crack spreads — and the panel listed them as two independent positions worth 13,7%
    between them. The user saw it before the tool said it: *"VLO and DK are not part of the
    big bloc, but they do form kind of a bloc of thire own."*

    Returned only for a near miss, so an actually-independent holding says nothing extra.
    """
    best, partner = None, None
    for other in tickers:
        if other == ticker:
            continue
        pair = (ticker, other) if (ticker, other) in correlations else (other, ticker)
        corr = correlations.get(pair)
        if corr is None:
            continue
        if best is None or corr > best:
            best, partner = corr, other
    if partner is None or best is None or best < CORRELATION_THRESHOLD - NEAR_MISS:
        return {}
    return {
        "closest": partner,
        "closest_correlation": best,
        "closest_weight_pct": weights.get(ticker, 0) + weights.get(partner, 0),
    }


def _group(tickers: list, correlations: dict) -> list:
    """Small groups in which **every** member moves with every other (each pair at or above
    the threshold). Built by joining, step by step, the two groups whose weakest cross pair
    is strongest, while that weakest pair still clears the bar.

    Replaced connected components on 02.12.2026. Those joined A-B-C on two links even when
    A and C did not relate at all, and by then the biggest "group" was a chain of 8 holdings,
    most of the money, whose weakest pair was below zero — held together by APPN, which had
    10 recorded days. Her words: "not chain but those that really move together as small
    groups"."""
    def corr(a, b):
        return correlations.get((a, b), correlations.get((b, a)))

    def weakest(g1, g2):
        values = [corr(a, b) for a in g1 for b in g2]
        return None if any(v is None for v in values) else min(values)

    groups = [[t] for t in tickers]
    while True:
        best = None
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                w = weakest(groups[i], groups[j])
                if w is not None and w >= CORRELATION_THRESHOLD and (best is None or w > best[0]):
                    best = (w, i, j)
        if best is None:
            break
        _, i, j = best
        groups[i] = groups[i] + groups[j]
        del groups[j]
    return [sorted(g) for g in groups]


# Trading days measured when Lang & Schwarz closes are used: the same window as the watch
# list's "moves with" line (main.RULE_LINK_WINDOW), so the two never disagree.
CLOSES_WINDOW = 90


def _series_from_closes(tickers: list, closes: dict) -> tuple:
    """(dates, {ticker: daily log returns}) over the last CLOSES_WINDOW trading days.
    Prices, not values, so a purchase or sale never moves them and nothing needs masking —
    and every holding has the full window from the day it is bought."""
    dates = sorted({d for t in tickers for d in closes.get(t) or {}})[-(CLOSES_WINDOW + 1):]
    series = {}
    for t in tickers:
        c = closes.get(t) or {}
        series[t] = [
            math.log(c[day] / c[prev]) if c.get(prev) and c.get(day) else None
            for prev, day in zip(dates, dates[1:])
        ]
    return dates, series


# The worst days are the biggest group's only when that group is a real share of the money;
# a pair worth a sixth of it is not what she is bracing for.
BLOC_REFERENCE_MIN_PCT = 25


# Correlation measured across calm days answers the wrong question. Holdings that trade
# independently day to day often fall together in a genuine shock, which is exactly when the
# diversification was supposed to help — so this reports how each holding actually behaved on
# the portfolio's worst days. A share of days is used rather than a fixed count so it still
# means something as the history grows.
WORST_DAY_SHARE = 0.25
MIN_WORST_DAYS = 4


def _worst_days(portfolio: list) -> Optional[list]:
    """Indices of the portfolio's worst WORST_DAY_SHARE of days, worst first, or None when
    there are too few days or none of them was a fall."""
    days = [i for i, r in enumerate(portfolio) if r is not None]
    if len(days) < MIN_WORST_DAYS * 2:
        return None
    count = max(MIN_WORST_DAYS, int(len(days) * WORST_DAY_SHARE))
    worst = sorted(days, key=lambda i: portfolio[i])[:count]
    if all(portfolio[i] >= 0 for i in worst):
        return None
    return worst


def _down_day_behaviour(returns_by_ticker: dict, reference: list) -> Optional[dict]:
    """On the days the reference (the largest bloc, else the whole portfolio) fell hardest,
    what did each holding do? A holding that still rose on those days genuinely cushioned; one
    that fell harder amplified the move regardless of how independent it looks on an average
    day."""
    worst = _worst_days(reference)
    if worst is None:
        return None

    rows = []
    for ticker, series in returns_by_ticker.items():
        picked = [series[i] for i in worst if i < len(series) and series[i] is not None]
        # "fell on 2 of 8" from a holding that was only there for two of them is noise
        # dressed as a finding; the row is left out rather than shown with a caveat.
        if len(picked) < MIN_WORST_DAYS:
            continue
        rows.append({
            "ticker": ticker,
            "avg_return_pct": statistics.mean(picked) * 100,
            "fell_on": sum(1 for r in picked if r < 0),
            "of_days": len(picked),
        })
    if not rows:
        return None
    rows.sort(key=lambda r: r["avg_return_pct"])
    return {
        "days_used": len(worst),
        "reference_avg_pct": statistics.mean([reference[i] for i in worst]) * 100,
        "holdings": rows,
    }


def _compare_on_closes(ticker: str, holdings: list, history: list, sales: Optional[list],
                       closes: dict, candidate_closes: dict) -> Optional[dict]:
    """compare_candidate() on L&S closes. None when it can't answer, so the caller falls
    back to the older recorded-values path."""
    base = analyze(holdings, history, sales, closes=closes)
    if base.get("error"):
        return None
    tickers = [h["ticker"] for h in holdings if closes.get(h["ticker"])]
    _, series = _series_from_closes(tickers + [ticker], {**closes, ticker: candidate_closes})
    candidate = series.pop(ticker)
    pairs = []
    for other, s in sorted(series.items()):
        corr = _pair_correlation(candidate, s)
        if corr is not None:
            pairs.append({"ticker": other, "correlation": corr})
    if not pairs:
        return None
    pairs.sort(key=lambda p: -p["correlation"])
    linked = [p["ticker"] for p in pairs if p["correlation"] >= CORRELATION_THRESHOLD]
    # Joining a group means moving with every member, the same rule that forms the groups.
    joins = next((g for g in base["groups"] if all(t in linked for t in g["tickers"])), None)
    return {
        "ticker": ticker,
        "days": _usable_days(candidate),
        "pairs": pairs,
        "linked": linked,
        "joins_group": joins["tickers"] if joins else None,
        "joins_group_weight_pct": joins["weight_pct"] if joins else None,
        "market_adjusted": False,
        "source": "closes",
        "down_days": _candidate_down_days(candidate, series, holdings),
    }


def compare_candidate(ticker: str, holdings: list, history: list, sales: Optional[list] = None,
                      watchlist_history: Optional[list] = None, cached_only: bool = False,
                      closes: Optional[dict] = None, candidate_closes: Optional[dict] = None) -> dict:
    """Would buying this add to an existing bloc, or genuinely diversify?

    `analyze()` can only group things already held, because holdings_history records only
    holdings. A candidate needs its own daily series, so this fetches one from Alpha Vantage
    (cached per ticker per day) and lines it up against the recorded values.

    Sector is deliberately not used: GICS files the user's own AI bloc under two different
    sectors and leaves one member unclassified, so it answers a different question than
    "do these move together".

    Caveat carried through to the UI: recorded holding values are EUR while the candidate's
    closes are USD, so currency movement leaks into the comparison. Small against three weeks
    of equity moves, but not nothing."""
    import alpha_vantage  # local import: only this path needs it, and it costs API budget
    import breadth

    ticker = ticker.upper()
    if any(h["ticker"] == ticker for h in holdings):
        return {"error": f"You already hold {ticker}."}

    # Preferred since 02.12.2026: Lang & Schwarz closes for the candidate and every holding.
    # Free (so it answers even when the modal opens with cached_only), all EUR, the same 90
    # trading days and the same raw measure as the Move together groups and the watch list's
    # "moves with" line, so the three can't disagree. The market adjustment below is not used
    # here: the market series is USD, and subtracting it from EUR closes adds currency noise.
    if closes and candidate_closes:
        result = _compare_on_closes(ticker, holdings, history, sales, closes, candidate_closes)
        if result:
            return result

    base = analyze(holdings, history, sales)
    if base.get("error"):
        return base

    dates = _window(sorted({p["date"] for p in history}))
    by_ticker = collections.defaultdict(dict)
    for p in history:
        by_ticker[p["ticker"]][p["date"]] = p["value"]

    # Prefer the series this tool records itself: Finnhub's free tier serves no price history
    # (candles 403), so the fallback is Alpha Vantage against a 25/day cap. Once the watch list
    # has been refreshed on enough days, the comparison costs nothing.
    # Market series first: if it's available, restrict to days all three cover rather than
    # requiring the market to have every date — that feed lags a day or two, so demanding a
    # full overlap silently disabled the adjustment.
    market = {}
    try:
        market = breadth.market_series()
    except Exception:
        market = {}

    def usable(series: dict) -> list:
        return [d for d in dates if d in series and (not market or d in market)]

    sales = sales or []

    def measure(closes: dict):
        shared = usable(closes)
        if len(shared) < MIN_WORST_DAYS * 2:
            return None
        # Masked rather than filtered, so it stays index-aligned with the holdings' own series —
        # a silently dropped day would shift every comparison by one.
        candidate = _masked_returns([closes[d] for d in shared], [False] * len(shared))
        raw_candidate = list(candidate)  # before the market adjustment, for the down-day reading
        # Subtract the market's own move from every series. Raw correlation over a few weeks is
        # inflated by the fact that most stocks fall on the days the market falls, so a candidate
        # can score ~0.5 against a bloc simply for being a normal risky US stock. Measured live
        # (2026-09-05): AMD/WDC held at +0.62 -> +0.64 through the adjustment (genuinely linked)
        # while NBIS/NVDA fell +0.42 -> +0.28 (a third of it was just the market).
        market_returns = (
            _masked_returns([market[d] for d in shared], [False] * len(shared)) if market else None
        )
        if market_returns and any(m is None for m in market_returns):
            market_returns = None
        if market_returns:
            candidate = [
                r - m if r is not None else None
                for r, m in zip(candidate, market_returns)
            ]

        raw_series = _series_by_ticker(holdings, by_ticker, sales, shared)
        pairs = []
        for other, series in sorted(raw_series.items()):
            if market_returns:
                series = [
                    r - m if r is not None else None
                    for r, m in zip(series, market_returns)
                ]
            corr = _pair_correlation(candidate, series)
            if corr is None:
                continue
            pairs.append({"ticker": other, "correlation": corr})
        return candidate, raw_candidate, market_returns, raw_series, pairs

    # The recorded series is tried first and kept only if it actually produces a comparison.
    # Counting its days is not enough to know that: the first guard counted days after the
    # market intersection (INOD, RDDT, 2026-10-01), but DDOG (2026-10-04) then had 8 such days
    # — enough to pass, too few for MIN_RETURNS — on a watch list refreshed irregularly, so
    # every pair came back None and the check reported an error instead of falling back.
    closes = {p["date"]: p["price"] for p in (watchlist_history or []) if p["ticker"] == ticker}
    source = "recorded"
    result = measure(closes)
    if result is None or not result[4]:
        # cached_only: the Risk modal shows an earlier Check on open, but must not spend a call.
        if cached_only and not alpha_vantage.prices_cached_today(ticker):
            return {"cached": False}
        bars = alpha_vantage.fetch_daily_prices(ticker, days=len(dates) + 40)
        closes = {b["date"]: b["close"] for b in bars}
        source = "alpha vantage"
        result = measure(closes)

    if result is None:
        return {"error": f"Not enough overlapping days to compare {ticker} against your holdings."}
    candidate, raw_candidate, market_returns, raw_series, pairs = result
    if not pairs:
        return {"error": f"No holding has a comparable run of days against {ticker}."}

    pairs.sort(key=lambda p: -p["correlation"])
    linked = [p["ticker"] for p in pairs if p["correlation"] >= CORRELATION_THRESHOLD]
    joins = next(
        (g for g in base["groups"] if any(t in linked for t in g["tickers"])),
        None,
    )
    return {
        "ticker": ticker,
        "days": _usable_days(candidate),
        "pairs": pairs,
        "linked": linked,
        "joins_group": joins["tickers"] if joins else None,
        "joins_group_weight_pct": joins["weight_pct"] if joins else None,
        "market_adjusted": bool(market_returns),
        "source": source,
        "down_days": _candidate_down_days(raw_candidate, raw_series, holdings),
    }


def _candidate_down_days(candidate: list, series_by_ticker: dict, holdings: list) -> Optional[dict]:
    """What the candidate did on the holdings' worst days. Correlation over calm days is the
    wrong test of a cushion — the question for something held as security is whether it
    still holds up on the days everything else falls. Raw returns, not market-adjusted: on a
    bad day the market's own fall is exactly what a cushion has to withstand.

    The holdings' daily return is the same weight-weighted mean analyze() uses, over the
    holdings with a clean number that day."""
    total = sum(h["shares"] * h["current_price"] for h in holdings) or 1
    weights = {h["ticker"]: h["shares"] * h["current_price"] / total for h in holdings}
    portfolio = []
    for i in range(len(candidate)):
        parts = [(weights.get(t, 0), s[i]) for t, s in series_by_ticker.items() if i < len(s) and s[i] is not None]
        carried = sum(w for w, _ in parts)
        portfolio.append(sum(w * r for w, r in parts) / carried if carried else None)

    days = [i for i, r in enumerate(portfolio) if r is not None and candidate[i] is not None]
    if len(days) < MIN_WORST_DAYS * 2:
        return None
    count = max(MIN_WORST_DAYS, int(len(days) * WORST_DAY_SHARE))
    worst = sorted(days, key=lambda i: portfolio[i])[:count]
    if all(portfolio[i] >= 0 for i in worst):
        return None
    picked = [candidate[i] for i in worst]
    return {
        "days_used": count,
        "portfolio_avg_pct": statistics.mean(portfolio[i] for i in worst) * 100,
        "avg_return_pct": statistics.mean(picked) * 100,
        "fell_on": sum(1 for r in picked if r < 0),
        "of_days": len(picked),
    }


def analyze(holdings: list, history: list, sales: Optional[list] = None,
            old: Optional[list] = None, company_of: Optional[dict] = None,
            cached_closes: Optional[dict] = None, closes: Optional[dict] = None) -> dict:
    """Which holdings move together. `holdings` are the active ones and alone set the groups,
    the weights and the worst days. `old` holdings, when given, are read against those same
    days and those same active holdings (see _old_holdings) without joining the groups, so
    every % here still means a share of the active money.

    `closes` ({ticker: {date: EUR close}}, Lang & Schwarz) is the preferred source since
    02.12.2026: every holding gets the full window at once, and recorded values are taken at
    08:00 from the previous evening, a day off from any market series. Without it, the
    recorded values are used as before."""
    sales = sales or []
    if not holdings or (not history and not closes):
        return {"error": "No holdings history recorded yet."}

    by_ticker = collections.defaultdict(dict)
    for p in history or []:
        by_ticker[p["ticker"]][p["date"]] = p["value"]

    total = sum(h["shares"] * h["current_price"] for h in holdings) or 1
    weights = {h["ticker"]: h["shares"] * h["current_price"] / total * 100 for h in holdings}

    excluded = []
    if closes:
        priced = [h["ticker"] for h in holdings if closes.get(h["ticker"])]
        excluded += [{"ticker": h["ticker"], "days": 0, "reason": "no Lang & Schwarz prices (ISIN missing)"}
                     for h in holdings if h["ticker"] not in priced]
        dates, all_series = _series_from_closes(priced, closes)
        window_trimmed = False
        # Old holdings read on the same trading days, from their own closes where L&S has them.
        for h in old or []:
            if closes.get(h["ticker"]):
                by_ticker[h["ticker"]] = closes[h["ticker"]]
    else:
        recorded = sorted({p["date"] for p in history})
        dates = _window(recorded)
        window_trimmed = len(dates) < len(recorded)
        all_series = _series_by_ticker(holdings, by_ticker, sales, dates)
    if len(dates) < 2:
        return {"error": "Not enough price history yet to compare holdings against each other."}
    since = dates[0]

    usable = {}
    for ticker, series in sorted(all_series.items()):
        days = _usable_days(series)
        if days < MIN_RETURNS:
            excluded.append({
                "ticker": ticker,
                "days": days,
                "reason": (
                    "no full day recorded yet" if not days
                    else "only %d clean days so far, %d are needed" % (days, MIN_RETURNS)
                ),
            })
            continue
        usable[ticker] = series

    if len(usable) < 2:
        return {"error": "Not enough recorded history yet to compare holdings against each other."}

    tickers = sorted(usable)
    correlations = {}
    for i, a in enumerate(tickers):
        for b in tickers[i + 1:]:
            correlations[(a, b)] = _pair_correlation(usable[a], usable[b])

    groups, singles = [], []
    for members in _group(tickers, correlations):
        weight = sum(weights.get(t, 0) for t in members)
        if len(members) == 1:
            singles.append({"ticker": members[0], "weight_pct": weight,
                            **_closest_link(members[0], tickers, correlations, weights)})
            continue
        pairs = [
            (correlations[(a, b)], a, b)
            for i, a in enumerate(members)
            for b in members[i + 1:]
            if correlations[(a, b)] is not None
        ]
        if not pairs:
            continue
        weakest = min(pairs)
        groups.append({
            "tickers": members,
            "weight_pct": weight,
            "avg_correlation": statistics.mean(p[0] for p in pairs),
            "min_correlation": weakest[0],
            "weakest_pair": [weakest[1], weakest[2]],
        })

    # The portfolio's own daily return: each holding's return weighted by its share of the
    # portfolio, over whichever holdings have a clean number that day. Summing the recorded
    # values instead would make the basket's own composition move the total — a holding
    # dropping out for a masked day would read as a crash.
    portfolio_returns = []
    for i in range(len(dates) - 1):
        parts = [(weights.get(t, 0), s[i]) for t, s in usable.items() if s[i] is not None]
        carried = sum(w for w, _ in parts)
        portfolio_returns.append(
            sum(w * r for w, r in parts) / carried if carried else None
        )

    groups.sort(key=lambda g: -g["weight_pct"])
    singles.sort(key=lambda s: -s["weight_pct"])
    # The worst days are the largest bloc's, not the whole portfolio's (her choice, 2026-10-14):
    # the fall she is preparing for is that bloc's, and the whole portfolio's worst days are
    # milder because the holdings outside the bloc soften them. Since groups became small
    # (02.12.2026), only a bloc of BLOC_REFERENCE_MIN_PCT or more counts; else the portfolio.
    bloc = (groups[0]["tickers"]
            if groups and groups[0]["weight_pct"] >= BLOC_REFERENCE_MIN_PCT else None)
    reference = portfolio_returns
    if bloc:
        reference = []
        for i in range(len(dates) - 1):
            parts = [(weights.get(t, 0), usable[t][i]) for t in bloc if usable[t][i] is not None]
            carried = sum(w for w, _ in parts)
            reference.append(sum(w * r for w, r in parts) / carried if carried else None)
    down_days = _down_day_behaviour(usable, reference)
    worst = _worst_days(reference)
    if down_days and worst:
        low = worst[0]
        down_days["bloc"] = bloc
        down_days["worst_day"] = {"date": dates[low + 1], "reference_pct": reference[low] * 100}
    return {
        "old": (
            _old_holdings(old, company_of or {}, cached_closes or {}, by_ticker, dates, usable, worst)
            if old else None
        ),
        "down_days": down_days,
        "days": len(dates),
        "window_days": WINDOW_DAYS,
        # Sent rather than hardcoded in the UI, so the copy cannot drift from the bar the
        # grouping actually used.
        "threshold": CORRELATION_THRESHOLD,
        # Only worth telling her about the cap once it is actually throwing days away;
        # until then "32 days, the last 90 days only" is two numbers explaining nothing.
        "window_trimmed": window_trimmed,
        "source": "closes" if closes else "recorded",
        "returns": max(_usable_days(s) for s in usable.values()),
        "from_date": since,
        "to_date": dates[-1],
        "groups": groups,
        "independent": singles,
        "excluded": excluded,
    }


# An old holding's link is "against" an active one at or below this. Same bar the old Check used.
AGAINST = -0.35


def _old_holdings(old: list, company_of: dict, cached_closes: dict, by_ticker: dict,
                  dates: list, usable: dict, worst: Optional[list]) -> dict:
    """The old holdings, read on the active holdings' terms: does each company move with any
    active holding, and what did it do on the same worst days as the active ones.

    One reading per company (GOOGL and GOOG are one). Old holdings never change shares, so a
    recorded value moves exactly with price. They have been recorded only since 2026-10-01, so
    for earlier days each return falls back to whatever Alpha Vantage closes are already
    cached — never fetched here, so this costs nothing. Those closes are USD while recorded
    values are EUR, so a little currency leaks in on those days; recorded days take over.

    Raw correlation, the same measure that forms the groups on the same screen: a company is
    said to move with a holding only if it clears the bar the active holdings had to clear."""
    used_cache = False
    series = {}
    for h in old:
        t = h["ticker"]
        rec, closes = by_ticker.get(t, {}), cached_closes.get(t, {})
        close_dates = sorted(closes)

        def close_on(day: str) -> Optional[float]:
            """The last close on or before `day`. The recorded dates include weekends, which
            a market feed has no close for, so Monday's return starts from Sunday's date —
            and Sunday's price is Friday's close. Not reached further back than a long weekend."""
            i = bisect.bisect_right(close_dates, day) - 1
            if i < 0:
                return None
            found = close_dates[i]
            gap = (datetime.date.fromisoformat(day) - datetime.date.fromisoformat(found)).days
            return closes[found] if gap <= 4 else None

        out = []
        for prev, day in zip(dates, dates[1:]):
            if rec.get(prev) and rec.get(day):
                out.append(math.log(rec[day] / rec[prev]))
            elif close_on(prev) and close_on(day):
                out.append(math.log(close_on(day) / close_on(prev)))
                used_cache = True
            else:
                out.append(None)
        series[t] = out
    weights = {h["ticker"]: h["shares"] * h["current_price"] for h in old}

    def weighted(tickers: list) -> list:
        """Weight-weighted mean of the members' returns, over whoever has one that day."""
        out = []
        for i in range(len(dates) - 1):
            parts = [(weights[t], series[t][i]) for t in tickers if series[t][i] is not None]
            carried = sum(w for w, _ in parts)
            out.append(sum(w * r for w, r in parts) / carried if carried else None)
        return out

    def on_worst(returns: list) -> Optional[dict]:
        picked = [returns[i] for i in (worst or []) if returns[i] is not None]
        if len(picked) < MIN_WORST_DAYS:
            return None
        return {
            "avg_return_pct": statistics.mean(picked) * 100,
            "fell_on": sum(1 for r in picked if r < 0),
            "of_days": len(picked),
        }

    members = collections.defaultdict(list)
    for h in sorted(old, key=lambda h: -weights[h["ticker"]]):
        members[company_of.get(h["ticker"], h["ticker"])].append(h["ticker"])

    companies, excluded = [], []
    for name, tickers in members.items():
        returns = weighted(tickers)
        days = _usable_days(returns)
        if days < MIN_RETURNS:
            excluded.append({"company": name, "reason": "only %d days so far, %d are needed" % (days, MIN_RETURNS)})
            continue
        pairs = _pairs(returns, usable)
        companies.append({
            "company": name,
            "tickers": tickers,
            "days": days,
            "closest": pairs[0] if pairs else None,
            "against": [p for p in pairs if p["correlation"] <= AGAINST],
            "down_days": on_worst(returns),
        })

    together = weighted([h["ticker"] for h in old])
    return {
        "companies": companies,
        "excluded": excluded,
        "down_days": on_worst(together),
        "worst_day_pct": (
            together[worst[0]] * 100 if worst and together[worst[0]] is not None else None
        ),
        "used_cached_prices": used_cache,
    }


def _pairs(returns: list, usable: dict) -> list:
    """Correlation of one series against each active holding, strongest first."""
    pairs = []
    for ticker, other in usable.items():
        corr = _pair_correlation(returns, other)
        if corr is not None:
            pairs.append({"ticker": ticker, "correlation": corr})
    pairs.sort(key=lambda p: -p["correlation"])
    return pairs
