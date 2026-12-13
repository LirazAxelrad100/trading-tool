import copy
import json
import re
import socket
import time
from datetime import date, datetime
from pathlib import Path

import concentration
import insiders
import ls_tc
import main
import notifier
import prices
import weekly_check
import zacks_import

RETRY_ATTEMPTS = 3
RETRY_DELAY_SECONDS = 20


def fetch_rate_with_retry() -> float:
    """A launchd-fired run right after the Mac wakes from sleep can hit a DNS
    failure because Wi-Fi hasn't reconnected yet — this happened for real and
    silently dropped a day's check. A few retries a beat apart covers that
    transient case without adding real delay on the common path."""
    last_error = None
    for attempt in range(1, RETRY_ATTEMPTS + 1):
        try:
            return prices.fetch_usd_to_eur_rate()
        except prices.PriceError as e:
            last_error = e
            if attempt < RETRY_ATTEMPTS:
                time.sleep(RETRY_DELAY_SECONDS)
    raise last_error


def send_email_with_retry(subject: str, body: str) -> bool:
    last_error = None
    for attempt in range(1, RETRY_ATTEMPTS + 1):
        try:
            notifier.send_email(subject, body)
            return True
        except Exception as e:
            last_error = e
            if attempt < RETRY_ATTEMPTS:
                time.sleep(RETRY_DELAY_SECONDS)
    print(f"Failed to send email after {RETRY_ATTEMPTS} attempts: {last_error}")
    return False


def eu_num(n: float) -> str:
    """EU number: period thousands, comma decimal (e.g. 1414.57 -> '1.234,57').
    Matches the web UI's Intl.NumberFormat('de-DE') so the emailed alert reads
    the same as the on-screen one. The X placeholder swap avoids clobbering the
    two separators mid-replace."""
    return f"{n:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


def eu_pct(ratio: float) -> str:
    """EU percentage from a ratio, 1 decimal (e.g. 0.10 -> '10,0%')."""
    return f"{ratio * 100:,.1f}".replace(",", "X").replace(".", ",").replace("X", ".") + "%"


def format_breakout(result: dict) -> str:
    if result.get("proven"):
        return (
            f"{result['ticker']}: up {eu_pct(result['gain_pct'])} from your buy price, so it has "
            f"proven itself. Its stop loss can now follow the price at {result['proven_width']}% "
            f"({result['proven_level'].lower()} swings): {eu_num(result['proven_new_stop'])} "
            f"(now {eu_num(result['current_stop'])})."
        )
    return (
        f"{result['ticker']}: up {eu_pct(result['pct_move'])} "
        f"({eu_num(result['old_high'])} -> {eu_num(result['new_price'])}). "
        f"Current stop {eu_num(result['current_stop'])}, suggested new stop "
        f"{eu_num(result['suggested_new_stop'])}."
    )


def format_stop_hit(result: dict) -> str:
    gain_word = "gain" if result["total_gain"] >= 0 else "loss"
    line = (
        f"{result['ticker']}: at or below stop loss "
        f"(price {eu_num(result['new_price'])}, stop {eu_num(result['current_stop'])}). "
        f"Exit plan: {result['exit_plan_label']}. "
        f"Estimated {gain_word}: {eu_num(result['total_gain'])}, "
        f"estimated tax: {eu_num(result['estimated_tax'])}."
    )
    c = result.get("analyst_consensus")
    if c:
        line += (
            f" Analyst consensus ({c['period']}): {c['strong_buy']} strong buy, "
            f"{c['buy']} buy, {c['hold']} hold, {c['sell']} sell, {c['strong_sell']} strong sell."
        )
    return line


def format_error(result: dict) -> str:
    return f"{result['ticker']}: ERROR — {result['error']}"


def price_holding(holding: dict, get_rate) -> None:
    """Same order as the web app's refresh_all_prices(): Lang & Schwarz first, Finnhub as
    the fallback.

    This check used to go straight to Finnhub for every holding. It runs at 08:00 CET, when
    the US market is shut, and apply_quote() only rolls a price forward while it is open —
    so every morning the stops were compared against whatever price the last manual refresh
    had stored, not a live one. The email could say "no stop hit" about a stock that had
    fallen through its stop overnight. Lang & Schwarz trades from about 07:30 CET and is the
    venue Trade Republic actually uses, so for any holding with an ISIN the 08:00 price is
    real. Raises PriceError if nothing could be fetched."""
    if main.apply_ls_tc_price(holding):
        return
    rate = get_rate()
    main.apply_quote(holding, prices.fetch_quote(holding["ticker"], rate), rate)


REMINDED_FILE = Path(__file__).parent / "data" / "dividend_reminders.json"


def eu_date(iso: str) -> str:
    y, m, d = iso[:10].split("-")
    return f"{d}.{m}.{y}"


def dividend_reminders() -> list:
    """Dividends paid since a bank's allowance figure was entered, not yet reminded about.
    The tool subtracts them as an estimate (dividends.py), but the bank's own figure is exact,
    so each payment earns one email asking to re-enter it. Re-entering moves the date past
    the payment, and the reminder stops on its own."""
    reminded = set(json.loads(REMINDED_FILE.read_text())) if REMINDED_FILE.exists() else set()
    out = []
    for broker, entry in main.tax_settings_with_dividends().items():
        d = entry.get("dividends")
        if not d:
            continue
        for p in d["paid"]:
            key = f"{broker}|{p['ticker']}|{p['payment_date']}"
            if key not in reminded:
                out.append({**p, "broker": broker, "key": key, "since": d["since"],
                            "allowance_now": max(0.0, entry["allowance_left"] - d["paid_eur"])})
    return out


def format_dividends(due: list) -> list:
    """One line per bank: what was paid, then the single thing to do."""
    lines = []
    for broker in sorted({r["broker"] for r in due}):
        rows = [r for r in due if r["broker"] == broker]
        paid = ", ".join(f"{r['ticker']} on {eu_date(r['payment_date'])} ({eu_num(r['eur'])} EUR)" for r in rows)
        lines.append(
            f"{broker}: dividends paid since your allowance figure of {eu_date(rows[0]['since'])}: {paid}, "
            f"before tax. The tool now estimates {eu_num(rows[0]['allowance_now'])} EUR left. Read the exact "
            f"figure in the bank's app and enter it in History -> Figures only your bank knows."
        )
    return lines


CHECKPOINTS_FILE = Path(__file__).parent / "data" / "checkpoints.json"


def checkpoint_emails() -> None:
    """Questions she wrote down before a company's quarterly report, sent back to her a couple
    of days after it (2026-10-11). Rules answer "how much"; this answers "when do I sit down
    and what do I look at" — the report is when real news arrives and analysts revise, and a
    question written before the result can't be bent to fit it afterwards. One email per
    question, its own subject so it stands out from the stop check, with the next-year profit
    estimate from when she wrote it beside the latest export. Marked sent only after the email
    went out, so a failed send tries again tomorrow. The file is hers (data/, not in git)."""
    if not CHECKPOINTS_FILE.exists():
        return
    checkpoints = json.loads(CHECKPOINTS_FILE.read_text())
    today = date.today().isoformat()
    growth = json.loads(zacks_import.GROWTH_FILE.read_text()) if zacks_import.GROWTH_FILE.exists() else {}
    changed = False
    for cp in checkpoints:
        if cp.get("sent_on") or cp["remind_on"] > today:
            continue
        # A plain reminder (no ticker): her own subject and text, sent as written — e.g.
        # renewing an exemption order that the bank's app would only accept with an end date.
        if "subject" in cp:
            if send_email_with_retry(cp["subject"], cp["body"]):
                cp["sent_on"] = today
                changed = True
            continue
        g =(growth.get("growth") or {}).get(cp["ticker"], {})
        exported = (g.get("imported_at") or "")[:10]
        lines = [
            f"{cp['ticker']} reported on {eu_date(cp['report_date'])}. On {eu_date(cp['written_on'])} you wrote down:",
            "",
            f"  {cp['question']}",
            "",
        ]
        if g.get("next_fy_est") is not None and cp.get("next_fy_est_then") is not None:
            then, now = cp["next_fy_est_then"], g["next_fy_est"]
            lines.append(
                f"Next year's expected profit per share: {eu_num(then)} when you wrote it, "
                f"{eu_num(now)} in your export of {eu_date(exported)} ({'+' if now > then else ''}{eu_pct((now - then) / then)})."
            )
        if exported and exported < cp["report_date"]:
            lines.append("Your latest Zacks export is from before the report, so export again before deciding.")
        lines += ["", "About 10 minutes: read the question, look at the numbers, decide."]
        if send_email_with_retry(f"Decision time: {cp['ticker']} — the question you wrote on {eu_date(cp['written_on'])}", "\n".join(lines)):
            cp["sent_on"] = today
            changed = True
    if changed:
        CHECKPOINTS_FILE.write_text(json.dumps(checkpoints, indent=2, ensure_ascii=False))


def weekly_email(holdings: list) -> None:
    """Once a week, from Monday: what changed for each active holding (weekly_check.py).
    Marked sent only after the email went out, so a failed send tries again tomorrow."""
    state = weekly_check.load_state()
    if not weekly_check.due(state):
        return
    growth = (json.loads(zacks_import.GROWTH_FILE.read_text()) if zacks_import.GROWTH_FILE.exists() else {}).get("growth") or {}
    active = main.active_only(holdings)
    scores, reports = weekly_check.finnhub_readings([h["ticker"] for h in active])
    try:
        result = concentration.analyze(active, main.load_holdings_history(), main.load_sales_history(),
                                       closes=main.holdings_closes(active))
        groups = result.get("groups") or []
        bloc = None if result.get("error") else (groups[0] if groups else {})
    except Exception:
        bloc = None  # the line is left out rather than guessed
    try:
        review_pct = json.loads(main.SIZING_RULES_FILE.read_text()).get("review_pct")
    except Exception:
        review_pct = None
    watch_closes = {}
    for it in main.load_watchlist():
        try:
            watch_closes[it["ticker"]] = main.ls_closes_for(it["ticker"], it.get("current_price"))
        except Exception:
            pass  # a ticker L&S doesn't carry is simply not checked
    # Insiders buying together, for holdings and the watch list. A ticker SEC doesn't know
    # (non-US) or a failed read is left out rather than stopping the email.
    clusters = {}
    for t in dict.fromkeys([h["ticker"] for h in active] + [it["ticker"] for it in main.load_watchlist()]):
        try:
            clusters[t] = insiders.summary(t).get("cluster")
        except Exception:
            pass
    # The "estimates up, price not yet" test also needs closes for stocks recorded earlier and
    # since removed from the watch list, so their results can still be filled in.
    lead_closes = dict(watch_closes)
    for r in weekly_check.load_lead_test():
        if r["ticker"] not in lead_closes and not all(f"after_{l}" in r for l, _ in weekly_check.LEAD_AFTER):
            try:
                lead_closes[r["ticker"]] = main.ls_closes_for(r["ticker"])
            except Exception:
                lead_closes[r["ticker"]] = {}
    report = weekly_check.build(
        active, growth,
        lambda h: ls_tc.daily_closes(h["isin"]) if h.get("isin") else {}, state,
        scores=scores, reports=reports, bloc=bloc, review_pct=review_pct,
        watch_closes=watch_closes, market_closes=ls_tc.daily_closes(weekly_check.MARKET_ISIN),
        clusters=clusters, lead_closes=lead_closes,
    )
    if send_email_with_retry(report["subject"], report["body"]):
        weekly_check.mark_sent(report)
        weekly_check.save_lead_test(report["lead_test"])


def export_reminder_email() -> None:
    """Sundays: the Zacks exports tomorrow's weekly check still needs (weekly_check.py)."""
    data = json.loads(zacks_import.GROWTH_FILE.read_text()) if zacks_import.GROWTH_FILE.exists() else {}
    reminder = weekly_check.export_reminder(data.get("last_imported_at"))
    if reminder and send_email_with_retry(reminder["subject"], reminder["body"]):
        weekly_check.mark_reminded()


WATCH_FILE = Path(__file__).parent / "data" / "early_warning.json"
NEWS_DAYS = 3  # covers a missed day or a weekend; `seen` stops repeats


def _early_filings(ticker: str, w: dict) -> list:
    out = []
    for f in insiders.early_sale_filings(ticker, w["since"]):
        if f["form"].startswith("SC TO"):
            text = f"an offer to buy shares ({f['form']}), usually from a buyer wanting the company."
        else:
            text = (f"a registration to sell shares ({f['form']}). A big holder needs one before it can sell "
                    "a block quickly. It can also be for the company's own shares or bonds; the first page says whose.")
        out.append({"id": f["id"], "lines": [f"SEC, {eu_date(f['filed'])}: {text}", f"  {f['url']}"]})
    return out


def _early_news(ticker: str, w: dict) -> list:
    if not w.get("news_terms"):
        return []
    today = date.today()
    rows = prices._finnhub_get("company-news", {
        "symbol": ticker, "from": date.fromordinal(today.toordinal() - NEWS_DAYS).isoformat(), "to": today.isoformat(),
    }) or []
    terms = re.compile("|".join(w["news_terms"]), re.I)
    # Headlines that match a term but are known noise, e.g. the automatic "Fund X decreases stake
    # in Y" lines written from every quarterly 13F (Icahn's BLCO trim, 13.11.2026). Headline only.
    ignore = re.compile("|".join(w["ignore_terms"]), re.I) if w.get("ignore_terms") else None
    out = []
    for r in rows:
        if not terms.search(f"{r.get('headline', '')} {r.get('summary', '')}"):
            continue
        if ignore and ignore.search(r.get("headline", "")):
            continue
        day = eu_date(date.fromtimestamp(r["datetime"]).isoformat())
        out.append({"id": f"news:{r.get('id') or r.get('url')}",
                    "lines": [f"News, {day} ({r.get('source')}): {r.get('headline')}", f"  {r.get('url')}"]})
    return out


def early_warning_emails() -> None:
    """Early signs that a big holder may sell, for stocks she chose (2026-11-09: a holding
    whose parent company owns most of its shares). A block sale itself is secret until the evening it is done and lands
    before the market opens, so nothing can warn of the sale; what can be known earlier is that
    it is becoming likely: a registration to sell (SEC) or press reports of sale talks, a buyer
    or a spin-off (Finnhub headlines matching her `news_terms`). Her list, in data/ (which stocks
    she holds is personal): {ticker: {since, note, news_terms, seen}}. One email per stock, marked
    seen only after it went out; one stock or source failing never stops the rest."""
    if not WATCH_FILE.exists():
        return
    watch = json.loads(WATCH_FILE.read_text())
    changed = False
    for ticker, w in watch.items():
        found = []
        for source in (_early_filings, _early_news):
            try:
                found += [x for x in source(ticker, w) if x["id"] not in w.get("seen", [])]
            except Exception as e:
                print(f"early warning {ticker} {source.__name__} skipped: {e}")
        if not found:
            continue
        lines = [f"An early sign for {ticker}, one you asked to be told about.", ""]
        if w.get("note"):
            lines += [f"Your note: {w['note']}", ""]
        for x in found:
            lines += x["lines"] + [""]
        lines.append("Nothing has been sold yet because of this. Compare it with your note before deciding.")
        if send_email_with_retry(f"{ticker}: an early sign you are watching for", "\n".join(lines)):
            w.setdefault("seen", []).extend(x["id"] for x in found)
            changed = True
    if changed:
        WATCH_FILE.write_text(json.dumps(watch, indent=2, ensure_ascii=False))


def run() -> bool:
    """The whole check. Returns False only when the email could not be sent, so the caller
    tries the day again."""
    holdings = main.load_holdings()
    before = copy.deepcopy(holdings)
    weekend = prices.is_weekend()

    # The exchange rate is only needed for the Finnhub fallback, so it is fetched on first
    # use rather than up front. It used to be fetched first and abort the whole check on
    # failure — which, with holdings priced from Lang & Schwarz in EUR, would throw away a
    # check that did not need it. A failure now marks only the holdings that did.
    # The failure is remembered too: each attempt already retries for about a minute, and
    # paying that again for every remaining holding would stretch one outage into many.
    rate_cache = {}

    def get_rate() -> float:
        if "error" in rate_cache:
            raise rate_cache["error"]
        if "rate" not in rate_cache:
            try:
                rate_cache["rate"] = fetch_rate_with_retry()
            except prices.PriceError as e:
                rate_cache["error"] = prices.PriceError(f"could not fetch USD/EUR rate: {e}")
                raise rate_cache["error"]
        return rate_cache["rate"]

    breakouts = []
    stop_hits = []
    errors = []

    for holding in holdings:
        # No live tick is trusted at weekends — the same rule as the web refresh
        # (prices.is_weekend()) — so the stops are checked against Friday's close.
        if weekend:
            # Friday's final L&S price, from its daily history (main.apply_ls_tc_last_close):
            # the last daytime refresh can be well off it after a moving Friday evening.
            main.apply_ls_tc_last_close(holding)
        else:
            try:
                price_holding(holding, get_rate)
            except prices.PriceError as e:
                # Manual-price holdings (e.g. an EU-listed ordinary share vs. its US
                # ADR) commonly have no live feed at all — that's not an error, just
                # keep the price frozen. A real ticker failing to fetch still counts.
                if not holding.get("manual_price"):
                    errors.append({"ticker": holding["ticker"], "error": str(e)})
                continue
        result = main.evaluate_trailing(holding, holding["current_price"])
        if result["stop_hit"]:
            stop_hits.append(result)
        elif result["triggered"]:
            breakouts.append(result)
        elif result.get("proven") and result.get("proven_new_stop"):
            # Her rule (2026-12-09): a new stock up 25% has proven itself. Listed with the
            # trailing updates, since the action is the same: move the stop at the broker.
            breakouts.append(result)

    # Write back only what this run changed, onto the file as it is now — the web app may
    # have saved a sale or an edit while the fetches ran. See main.replay_refresh_changes.
    holdings = main.replay_refresh_changes(before, holdings, main.load_holdings())
    main.save_holdings(holdings)
    main.record_portfolio_snapshot(holdings)  # daily portfolio-value point for the chart
    main.record_holdings_snapshot(holdings)  # daily per-holding value point for the weekly table

    # The watch list used to refresh only when the button was pressed, so its trailing returns
    # could be a week old and its recorded price series had week-long gaps (2026-10-02: #ai read
    # as still falling after two good weeks). Refreshing it here keeps both at most a day old,
    # and a complete series lets the candidate Check use recorded prices instead of Alpha
    # Vantage. Weekends have no new prices. Quiet on failure: the watch list never costs the
    # stop check its email, and tomorrow's run tries again.
    if not weekend:
        try:
            watch = main.refresh_all_watchlist()
            if watch["errors"]:
                print(f"watch list: {len(watch['errors'])} ticker(s) failed: {watch['errors']}")
        except Exception as e:
            print(f"watch list refresh skipped: {e}")

    # A dividend reminder must never cost the stop check its email, so any failure here
    # (no FX rate, Alpha Vantage down) just skips it until tomorrow.
    try:
        dividends_due = dividend_reminders()
    except Exception as e:
        print(f"dividend reminder skipped: {e}")
        dividends_due = []

    # Its own email, and like the dividend reminder it must never cost the stop check its run.
    try:
        checkpoint_emails()
    except Exception as e:
        print(f"checkpoint reminder skipped: {e}")

    # Same rule: its own email, never at the stop check's expense.
    try:
        early_warning_emails()
    except Exception as e:
        print(f"early warning skipped: {e}")

    # The Monday email (weekly_check.py): same rule, never at the stop check's expense.
    try:
        weekly_email(holdings)
    except Exception as e:
        print(f"weekly check skipped: {e}")

    try:
        export_reminder_email()
    except Exception as e:
        print(f"export reminder skipped: {e}")

    if not breakouts and not stop_hits and not errors and not dividends_due:
        print(f"{date.today()}: nothing to report.")
        return True

    lines = [f"Daily trailing-stop check — {date.today()}", ""]
    if stop_hits:
        lines.append(f"{len(stop_hits)} holding(s) at or below stop loss:")
        lines += [f"  - {format_stop_hit(r)}" for r in stop_hits]
        lines.append("")
    if breakouts:
        lines.append(f"{len(breakouts)} holding(s) hit a new trailing high:")
        lines += [f"  - {format_breakout(r)}" for r in breakouts]
        lines.append("")
    if errors:
        lines.append(f"{len(errors)} ticker(s) failed to fetch:")
        lines += [f"  - {format_error(r)}" for r in errors]
        lines.append("")
    if dividends_due:
        lines.append("Allowance to update:")
        lines += [f"  - {line}" for line in format_dividends(dividends_due)]

    body = "\n".join(lines)
    if stop_hits or breakouts or errors:
        subject = (
            f"Trading tool: {len(stop_hits)} stop hit(s), "
            f"{len(breakouts)} update(s), {len(errors)} error(s)"
        ) + (", allowance to update" if dividends_due else "")
    else:
        subject = f"Trading tool: dividend paid, update your {dividends_due[0]['broker']} allowance"
    sent = send_email_with_retry(subject, body)
    print(body)
    if dividends_due and sent:
        # Marked only once the email went out, so a failed send reminds again tomorrow.
        done = set(json.loads(REMINDED_FILE.read_text())) if REMINDED_FILE.exists() else set()
        REMINDED_FILE.write_text(json.dumps(sorted(done | {r["key"] for r in dividends_due}), indent=2))
    return sent


STATE_FILE = Path(__file__).parent / "data" / "daily_check_state.json"
RUN_FROM_HOUR = 8


def online() -> bool:
    """Can the email actually go out? Checked against the mail server itself, since the
    email is the part that has to arrive."""
    try:
        socket.create_connection(("smtp.gmail.com", 587), timeout=10).close()
        return True
    except OSError:
        return False


def run_once_a_day() -> None:
    """launchd starts this every 30 minutes; the check itself runs once a day, from 08:00,
    the first time the Mac is online (2026-10-28).

    It used to be a single 08:00 start. With the laptop closed, macOS runs a missed start
    once, at the next wake — and that is usually a "dark wake", a few seconds with the lid
    shut and no Wi-Fi. So the day's only try failed on no internet, and when she really
    opened the Mac later nothing ran again: no email from 23.10 to 27.10, including two stop
    losses and a decision question. Now a day counts as done only once the email went out,
    and a start without internet stops quietly and leaves the day open."""
    today = date.today().isoformat()
    if datetime.now().hour < RUN_FROM_HOUR:
        return
    state = json.loads(STATE_FILE.read_text()) if STATE_FILE.exists() else {}
    if state.get("last_done") == today:
        return
    if not online():
        print(f"{datetime.now():%Y-%m-%d %H:%M}: no internet, trying again in 30 minutes.")
        return
    if run():
        STATE_FILE.write_text(json.dumps({"last_done": today}, indent=2))


if __name__ == "__main__":
    run_once_a_day()
