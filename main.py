import copy
import json
import shutil
import tempfile
import time
import uuid
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Literal, Optional

from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import alpha_vantage
import breadth
import base64
import cash
import cash_flow
import screens
import concentration
import consensus_store
import dividends
import fundamentals
import insiders
import ls_tc
import momentum
import opportunities_b
import tax
import prices
import risk
import sectors
import synthesis
import thin_listing
import zacks_import
from alpha_vantage import AlphaVantageError
from prices import PriceError

DATA_FILE = Path(__file__).parent / "data" / "holdings.json"
SALES_HISTORY_FILE = Path(__file__).parent / "data" / "sales_history.json"
PORTFOLIO_HISTORY_FILE = Path(__file__).parent / "data" / "portfolio_history.json"
HOLDINGS_HISTORY_FILE = Path(__file__).parent / "data" / "holdings_history.json"
WATCHLIST_FILE = Path(__file__).parent / "data" / "watchlist.json"
WATCHLIST_HISTORY_FILE = Path(__file__).parent / "data" / "watchlist_history.json"
# Her rule (2026-11-07): a company counts as AI only if more than half its sales are AI. That is a
# reading of each company's own reports, kept by hand per ticker with a note and a date; no free
# source answers it. In data/ because which companies she looks at is personal.
AI_BUSINESS_FILE = Path(__file__).parent / "data" / "ai_business.json"
WATCH_ARCHIVE_FILE = Path(__file__).parent / "data" / "watchlist_archive.json"
TAX_SETTINGS_FILE = Path(__file__).parent / "data" / "tax_settings.json"
# Her sizing rules (2026-10-11). The amounts are personal and this repository is public, so
# they live only in data/ — with no file the rules panel simply says so.
SIZING_RULES_FILE = Path(__file__).parent / "data" / "sizing_rules.json"
CASH_FILE = Path(__file__).parent / "data" / "cash.json"
STATIC_DIR = Path(__file__).parent / "static"
DOWNLOADS_DIR = Path.home() / "Downloads"

app = FastAPI(title="Trading Tool")

ExitPlan = Literal["sell_all", "sell_gains_only", "hold"]
EXIT_PLAN_LABELS = {
    "sell_all": "Sell all",
    "sell_gains_only": "Sell gains only",
    "hold": "Hold / reassess",
}
CAPITAL_GAINS_TAX_RATE = 0.26375


def load_holdings() -> list[dict]:
    # data/ is untracked (real positions stay off git), so a fresh clone starts empty rather
    # than crashing. See data/holdings.example.json for the shape.
    if not DATA_FILE.exists():
        return []
    holdings = json.loads(DATA_FILE.read_text())
    migrated = False
    for h in holdings:
        if "current_price" not in h:
            h["current_price"] = h["reference_high"]
            migrated = True
        if "exit_plan" not in h:
            h["exit_plan"] = "hold"
            migrated = True
        if "previous_price" not in h:
            h["previous_price"] = h["current_price"]
            migrated = True
        if "consensus" not in h:
            h["consensus"] = None
            h["consensus_avg"] = None
            h["previous_consensus_avg"] = None
            migrated = True
        if "day_open_price" in h:
            del h["day_open_price"]
            del h["day_open_date"]
            migrated = True
        if "day_change_pct" not in h:
            h["day_change_pct"] = None
            migrated = True
        if "manual_price" not in h:
            h["manual_price"] = False
            migrated = True
        if "lots" not in h:
            # Multi-lot migration: the old single cost basis becomes one lot.
            h["lots"] = [{
                "shares": h["shares"],
                "cost_basis": h["cost_basis"],
                "purchase_date": h["purchase_date"],
            }]
            migrated = True
        if "broker" not in h:
            # Every holding before 2026-10 was bought on Trade Republic.
            h["broker"] = "Trade Republic"
            migrated = True
    for h in holdings:
        recompute_aggregates(h)  # keep derived shares/cost_basis/purchase_date in sync with lots
    if migrated:
        save_holdings(holdings)
    return holdings


def recompute_aggregates(holding: dict) -> None:
    """Derive the position-level shares / weighted-average cost_basis / earliest
    purchase_date from the lots, so all existing code and UI keep reading those
    fields unchanged. Lots are the source of truth."""
    lots = holding.get("lots") or []
    total_shares = sum(lot["shares"] for lot in lots)
    holding["shares"] = total_shares
    if total_shares > 0:
        # A lot delivered in without its purchase cost (cost_basis None) makes the whole
        # position's cost unknown — an average over the known lots would be a made-up number.
        if any(lot.get("cost_basis") is None for lot in lots):
            holding["cost_basis"] = None
        else:
            holding["cost_basis"] = sum(lot["shares"] * lot["cost_basis"] for lot in lots) / total_shares
        holding["purchase_date"] = min(lot["purchase_date"] for lot in lots)


# Old holdings: long-held positions she does not trade (her own words: "my security", to be
# touched last), held at a different broker. They sit in their own group with their own
# percentages, carry no stop, and are kept out of everything that measures her active
# decisions — the value chart, the cash-flow markers, the stop alerts, the 5% sizing rule —
# because adding them would otherwise read as a jump in performance and halve every active
# position's share overnight. They are still priced daily and still recorded per ticker, so
# they can join the move-together view later.
def is_old(holding: dict) -> bool:
    return holding.get("group") == "old"


def active_only(holdings: list) -> list:
    return [h for h in holdings if not is_old(h)]


def save_holdings(holdings: list[dict]) -> None:
    DATA_FILE.write_text(json.dumps(holdings, indent=2))


def load_sales_history() -> list[dict]:
    if not SALES_HISTORY_FILE.exists():
        return []
    return json.loads(SALES_HISTORY_FILE.read_text())


def save_sales_history(entries: list[dict]) -> None:
    SALES_HISTORY_FILE.write_text(json.dumps(entries, indent=2))


def load_portfolio_history() -> list[dict]:
    if not PORTFOLIO_HISTORY_FILE.exists():
        return []
    return json.loads(PORTFOLIO_HISTORY_FILE.read_text())


def save_portfolio_history(points: list[dict]) -> None:
    points.sort(key=lambda p: p["date"])
    PORTFOLIO_HISTORY_FILE.write_text(json.dumps(points, indent=2))


def record_portfolio_snapshot(holdings: list[dict]) -> None:
    """Upsert today's total portfolio value (shares × current_price, summed) into the
    history — one point per day, overwriting an earlier same-day refresh. Active holdings
    only: the chart measures her active decisions, and old holdings joining it would read
    as a gain on the day they were added."""
    total = sum(h["shares"] * h["current_price"] for h in active_only(holdings))
    if total <= 0:
        return
    today = date.today().isoformat()
    points = [p for p in load_portfolio_history() if p["date"] != today]
    points.append({"date": today, "value": total})
    save_portfolio_history(points)


# A bulk refresh reads the whole list, spends 30-60 seconds on the network (one fetch per
# ticker plus a 1s pause between them, for Finnhub's rate limit), and only then writes the
# list back. Anything the user did during that window was written to the file and then
# overwritten by the snapshot the refresh had been holding since before they did it —
# FastAPI runs these sync handlers in a threadpool, so the requests really do overlap.
#
# Real incident (21.09.2026): SNDK was removed from the watch list mid-refresh. The delete
# archived it and saved the list without it; the refresh then saved its own older copy,
# which still had SNDK — with a freshly fetched price. It came back, the user removed it
# again, and the archive ended up with two records of one decision, the first carrying the
# stale 13.09 price and the second today's. The duplicate was the visible symptom; the
# same race silently discards a note written during a refresh, and on holdings it would
# undo a sale.
#
# So a bulk refresh no longer writes what it read. It re-reads the file at the end and
# replays only the fields it actually changed. Diffing rather than listing those fields by
# name is deliberate: apply_quote, apply_ls_tc_price and update_consensus between them
# touch anchors, prices and consensus keys, and a hand-maintained list would rot the next
# time one of them learns a new field.
def replay_refresh_changes(before: list[dict], after: list[dict], fresh: list[dict]) -> list[dict]:
    """Apply what a refresh changed onto the current file contents, keyed by id.

    A record the refresh never saw (added meanwhile) is left alone; one that has since been
    deleted or sold stays gone rather than being resurrected by the snapshot."""
    old_by_id = {r["id"]: r for r in before}
    new_by_id = {r["id"]: r for r in after}
    for record in fresh:
        old = old_by_id.get(record["id"])
        new = new_by_id.get(record["id"])
        if old is None or new is None:
            continue
        for key in set(old) | set(new):
            if old.get(key) == new.get(key):
                continue
            if key in new:
                record[key] = new[key]
            else:
                record.pop(key, None)
    return fresh


def load_holdings_history() -> list[dict]:
    if not HOLDINGS_HISTORY_FILE.exists():
        return []
    return json.loads(HOLDINGS_HISTORY_FILE.read_text())


def save_holdings_history(points: list[dict]) -> None:
    points.sort(key=lambda p: (p["date"], p["ticker"]))
    HOLDINGS_HISTORY_FILE.write_text(json.dumps(points, indent=2))


def record_holdings_snapshot(holdings: list[dict]) -> None:
    """Upsert today's per-holding value (shares × current_price) into the history —
    one point per ticker per day, overwriting an earlier same-day refresh. Feeds the
    weekly-by-stock table; started 2026-08-15, so history builds up going forward only."""
    today = date.today().isoformat()
    points = [p for p in load_holdings_history() if p["date"] != today]
    for h in holdings:
        value = h["shares"] * h["current_price"]
        if value <= 0:
            continue
        points.append({"date": today, "ticker": h["ticker"], "value": value})
    save_holdings_history(points)
    record_stop_snapshot(holdings)


STOP_HISTORY_FILE = Path(__file__).parent / "data" / "stop_history.json"


def record_stop_snapshot(holdings: list) -> None:
    """Today's stop loss and the high it trails, per active holding, one point per day
    (2026-11-24). Nothing recorded how a stop moved before this, so the Stop loss tab shows
    its history from this day on. Called from record_holdings_snapshot(), so it runs
    wherever that does (refresh-all and the 08:00 check)."""
    today = date.today().isoformat()
    points = json.loads(STOP_HISTORY_FILE.read_text()) if STOP_HISTORY_FILE.exists() else []
    points = [p for p in points if p["date"] != today]
    for h in active_only(holdings):
        if h.get("stop_price"):
            points.append({"date": today, "ticker": h["ticker"], "stop_price": h["stop_price"],
                           "reference_high": h.get("reference_high")})
    STOP_HISTORY_FILE.write_text(json.dumps(points, indent=1))


@app.get("/api/stop-history")
def get_stop_history():
    return json.loads(STOP_HISTORY_FILE.read_text()) if STOP_HISTORY_FILE.exists() else []


def load_watchlist_history() -> list[dict]:
    if not WATCHLIST_HISTORY_FILE.exists():
        return []
    return json.loads(WATCHLIST_HISTORY_FILE.read_text())


def record_watchlist_snapshot(items: list[dict]) -> None:
    """One price point per watch-list ticker per day, mirroring record_holdings_snapshot().

    Finnhub's free tier serves no price history at all (`stock/candle` and `stock/tick` both
    403 — live-tested 2026-09-05), so comparing a candidate against holdings has meant an
    Alpha Vantage call against a 25/day cap. Every refresh already fetches a price, so
    recording it builds the same series for nothing, and the comparison stops needing Alpha
    Vantage once enough days accumulate — the same trick holdings_history already uses."""
    today = date.today().isoformat()
    points = [p for p in load_watchlist_history() if p["date"] != today]
    for it in items:
        price = it.get("current_price")
        if not price:
            continue
        points.append({"date": today, "ticker": it["ticker"], "price": price})
    points.sort(key=lambda p: (p["date"], p["ticker"]))
    WATCHLIST_HISTORY_FILE.write_text(json.dumps(points, indent=2))


class HoldingIn(BaseModel):
    ticker: str
    shares: float
    # None = purchase cost unknown (an old holding delivered in without it).
    cost_basis: Optional[float] = None
    purchase_date: str
    # Required for active holdings; old holdings carry no stop.
    stop_price: Optional[float] = None
    reference_high: Optional[float] = None
    trailing_pct: Optional[float] = None
    current_price: Optional[float] = None
    exit_plan: ExitPlan = "hold"
    isin: Optional[str] = None
    broker: Optional[str] = None
    group: Optional[Literal["active", "old"]] = None
    # Free text for a cost the bank doesn't have, e.g. her own memory of what she paid —
    # shown labelled as hers, never used in arithmetic.
    cost_note: Optional[str] = None


class ThesisIn(BaseModel):
    why: Optional[str] = None
    source_url: Optional[str] = None


class HoldingUpdate(BaseModel):
    ticker: Optional[str] = None
    shares: Optional[float] = None
    cost_basis: Optional[float] = None
    purchase_date: Optional[str] = None
    stop_price: Optional[float] = None
    reference_high: Optional[float] = None
    current_price: Optional[float] = None
    exit_plan: Optional[ExitPlan] = None
    manual_price: Optional[bool] = None
    isin: Optional[str] = None
    broker: Optional[str] = None
    cost_note: Optional[str] = None
    stop_from_buy: Optional[bool] = None


class LotIn(BaseModel):
    shares: float
    cost_basis: float
    purchase_date: str


class LotUpdate(BaseModel):
    shares: float
    cost_basis: float
    purchase_date: str


class ConfirmRequest(BaseModel):
    new_reference_high: float
    new_stop_price: float


class SellRequest(BaseModel):
    shares_sold: float
    total_sum: float
    sell_date: str
    sell_time: Optional[str] = None
    override_price_check: bool = False
    # From the sale's own Tax screen, to check this record against the bank's.
    broker_gain: Optional[float] = None
    tax_paid: Optional[float] = None


TRIGGER_THRESHOLD = 0.10
# A recorded sale price this many times off the holding's last known price is
# almost certainly a mistyped total (the comma/period trap that bit INTC and STX),
# not a real trade — no stock moves an order of magnitude between refresh and sale.
SALE_PRICE_SANITY_FACTOR = 10
# A fetched price this many times off the holding's stored price almost always
# means the ticker resolves to a different instrument than the user actually holds
# (e.g. LNVGY = a US ADR bundling 20 Trade-Republic ordinary shares). Rather than
# clobber the user's price, refresh flags it so they can switch to a manual price.
PRICE_MISMATCH_FACTOR = 10


def now_stamp() -> str:
    """Local time, the same clock as a sale's typed sell time, so the two compare directly."""
    return datetime.now().isoformat(timespec="seconds")


def find_holding(holdings: list[dict], holding_id: str) -> dict:
    for h in holdings:
        if h["id"] == holding_id:
            return h
    raise HTTPException(status_code=404, detail="Holding not found")


@app.get("/api/holdings")
def list_holdings():
    holdings = load_holdings()
    universe = opportunities_b.load_universe()
    for h in holdings:
        h.update(consensus_store.overlay_consensus(h["ticker"]))
        h.update(zacks_import.overlay_growth(h["ticker"]))
        h["company"] = company_of(h["ticker"], universe)
    return holdings


def company_of(ticker: str, universe: dict) -> str:
    """The company behind a ticker, with any share-class suffix removed, so two classes of
    one company (GOOGL and GOOG) can be shown as the single position they are. Uses the
    same suffix rule as Opportunities B's share-class dedupe; a ticker outside the S&P 500
    file is its own company."""
    entry = universe.get(ticker.upper())
    if not entry:
        return ticker.upper()
    return opportunities_b.SHARE_CLASS_SUFFIX.sub("", entry["company"]).strip()


@app.post("/api/holdings")
def create_holding(holding: HoldingIn):
    holdings = load_holdings()
    old = holding.group == "old"
    if old:
        # No stop, no trailing high: these are not traded on a stop.
        reference_high = None
        trailing_pct = None
        if holding.current_price is None:
            raise HTTPException(status_code=422, detail="An old holding needs a current price to start from.")
    else:
        if holding.stop_price is None or holding.cost_basis is None:
            raise HTTPException(status_code=422, detail="A stop loss and a buy-in price are required.")
        reference_high = holding.reference_high if holding.reference_high is not None else holding.cost_basis
        if holding.trailing_pct is not None:
            trailing_pct = holding.trailing_pct
        else:
            trailing_pct = (reference_high - holding.stop_price) / reference_high

    new_holding = {
        "id": str(uuid.uuid4()),
        "ticker": holding.ticker.upper(),
        "lots": [{
            "shares": holding.shares,
            "cost_basis": holding.cost_basis,
            "purchase_date": holding.purchase_date,
            "recorded_at": now_stamp(),
        }],
        "stop_price": holding.stop_price,
        "reference_high": reference_high,
        "trailing_pct": trailing_pct,
        "current_price": holding.current_price if holding.current_price is not None else reference_high,
        "previous_price": holding.current_price if holding.current_price is not None else reference_high,
        "exit_plan": holding.exit_plan,
        "consensus": None,
        "consensus_avg": None,
        "previous_consensus_avg": None,
        "day_change_pct": None,
        "manual_price": False,
        "isin": holding.isin.strip().upper() if holding.isin else None,
        "broker": (holding.broker or "Trade Republic").strip(),
    }
    if old:
        new_holding["group"] = "old"
        new_holding["stop_price"] = None
    else:
        # Her rule (2026-12-09, risk.PROVEN_GAIN): a new stock's stop loss stays at its buy
        # price minus 15% until it is up 25%. Buying more later keeps whatever stop it has.
        new_holding["stop_from_buy"] = True
    if holding.cost_note:
        new_holding["cost_note"] = holding.cost_note.strip()
    # An ETF is taxed as a fund (30% of a gain tax-free, its own loss pot), so the sale and
    # the "if I sold this now" figures need to know. Read from how L&S lists the ISIN.
    if new_holding["isin"] and ls_tc.is_etf(new_holding["isin"]):
        new_holding["kind"] = "fund"
    recompute_aggregates(new_holding)
    holdings.append(new_holding)
    save_holdings(holdings)
    return new_holding


@app.post("/api/holdings/{holding_id}/lots")
def add_lot(holding_id: str, lot: LotIn):
    holdings = load_holdings()
    holding = find_holding(holdings, holding_id)
    if lot.shares <= 0 or lot.cost_basis < 0:
        raise HTTPException(status_code=422, detail="Shares must be > 0 and cost basis >= 0.")
    holding.setdefault("lots", []).append({
        "shares": lot.shares,
        "cost_basis": lot.cost_basis,
        "purchase_date": lot.purchase_date,
        "recorded_at": now_stamp(),
    })
    recompute_aggregates(holding)
    save_holdings(holdings)
    return holding


@app.put("/api/holdings/{holding_id}/lots/{lot_index}")
def update_lot(holding_id: str, lot_index: int, lot: LotUpdate):
    holdings = load_holdings()
    holding = find_holding(holdings, holding_id)
    lots = holding.get("lots") or []
    if lot_index < 0 or lot_index >= len(lots):
        raise HTTPException(status_code=404, detail="Lot not found")
    if lot.shares <= 0 or lot.cost_basis < 0:
        raise HTTPException(status_code=422, detail="Shares must be > 0 and cost basis >= 0.")
    # Spread first: correcting a lot must not lose when it was recorded (cash.py reads that).
    lots[lot_index] = {**lots[lot_index], "shares": lot.shares, "cost_basis": lot.cost_basis, "purchase_date": lot.purchase_date}
    recompute_aggregates(holding)
    save_holdings(holdings)
    return holding


@app.delete("/api/holdings/{holding_id}/lots/{lot_index}")
def delete_lot(holding_id: str, lot_index: int):
    holdings = load_holdings()
    holding = find_holding(holdings, holding_id)
    lots = holding.get("lots") or []
    if lot_index < 0 or lot_index >= len(lots):
        raise HTTPException(status_code=404, detail="Lot not found")
    if len(lots) == 1:
        raise HTTPException(status_code=422, detail="Can't remove the last lot — sell the holding instead.")
    lots.pop(lot_index)
    recompute_aggregates(holding)
    save_holdings(holdings)
    return holding


@app.put("/api/holdings/{holding_id}")
def update_holding(holding_id: str, update: HoldingUpdate):
    holdings = load_holdings()
    holding = find_holding(holdings, holding_id)
    changes = update.model_dump(exclude_unset=True)

    # shares/cost_basis/purchase_date are derived from lots. For a single-lot holding
    # we forward an edit of them onto that one lot (keeps the plain Edit form working);
    # for a multi-lot holding they're ignored here — the per-lot editor handles those.
    lot_fields = {k: changes.pop(k) for k in ("shares", "cost_basis", "purchase_date") if k in changes}
    lots = holding.get("lots") or []
    if lot_fields and len(lots) == 1:
        lots[0].update(lot_fields)

    if "isin" in changes and changes["isin"]:
        changes["isin"] = changes["isin"].strip().upper()
        # An ISIN added later can turn out to be an ETF, which is taxed as a fund.
        if ls_tc.is_etf(changes["isin"]):
            changes["kind"] = "fund"
        else:
            holding.pop("kind", None)

    for key, value in changes.items():
        holding[key] = value

    if "current_price" in changes:
        # A manual price edit invalidates the refresh anchor (apply_quote) — otherwise
        # a same-day refresh right after this edit would ignore it and roll forward
        # from the stale pre-edit anchor instead. See apply_quote in main.py.
        holding.pop("price_anchor", None)
        holding.pop("anchor_fx_rate", None)
        holding.pop("anchor_previous_close_usd", None)

    recompute_aggregates(holding)
    if holding.get("stop_price") is not None and holding.get("reference_high"):
        holding["trailing_pct"] = (holding["reference_high"] - holding["stop_price"]) / holding["reference_high"]
    save_holdings(holdings)
    return holding


@app.get("/api/holdings/{holding_id}/sale-tax")
def sale_tax_preview(holding_id: str, shares: Optional[float] = None, total: Optional[float] = None):
    """What a sale would cost in tax and leave to reinvest, before selling. Defaults to the
    whole position at the current price; the Sell modal passes what was typed. The tax is
    what this sale *adds* at the holding's bank (tax.tax_on_next_gain(): that bank's losses
    and allowance, dividends included), and the proceeds after tax are what a replacement
    has to be bought with. Came from deciding whether to keep MU (2026-10-01)."""
    h = find_holding(load_holdings(), holding_id)
    shares = h["shares"] if shares is None else shares
    if shares <= 0 or shares > h["shares"] + 1e-9:
        raise HTTPException(status_code=422, detail="Shares must be between 0 and what you hold.")
    total = shares * h["current_price"] if total is None else total
    # FIFO, as the sell endpoint does: the oldest lots are the ones a sale uses up.
    remaining, cost = shares, 0.0
    for lot in sorted(h.get("lots") or [], key=lambda lot: lot["purchase_date"]):
        if remaining <= 1e-9:
            break
        if lot.get("cost_basis") is None:
            return {"cost_unknown": True}
        take = min(lot["shares"], remaining)
        cost += take * lot["cost_basis"]
        remaining -= take
    gain = total - cost
    broker = h.get("broker") or tax.DEFAULT_BROKER
    t = tax.tax_on_next_gain(
        load_sales_history(), str(date.today().year), gain, broker=broker,
        settings=tax_settings_with_dividends(broker, cached_only=True), kind=h.get("kind"),
    )
    return {
        "broker": broker,
        "shares": shares,
        "proceeds": total,
        "cost": cost,
        "gain": gain,
        "tax": t["extra_tax"],
        "left": total - t["extra_tax"],
        "losses_at_bank": t["offset_available"],
        "allowance_at_bank": t["allowance"],
    }


@app.post("/api/holdings/{holding_id}/sell")
def sell_holding(holding_id: str, sell: SellRequest):
    holdings = load_holdings()
    holding = find_holding(holdings, holding_id)

    if sell.shares_sold <= 0 or sell.shares_sold > holding["shares"] + 1e-9:
        raise HTTPException(
            status_code=422,
            detail="Shares sold must be greater than 0 and cannot exceed the holding's shares.",
        )

    if any(lot.get("cost_basis") is None for lot in holding.get("lots") or []):
        # The realised gain can't be computed without a purchase cost, and the bank taxes
        # such a sale on a substitute basis (30% of proceeds) that this tool doesn't model
        # yet. Refuse rather than record a gain that is made up.
        raise HTTPException(
            status_code=422,
            detail="This holding's purchase price is unknown, so the sale can't be recorded here yet.",
        )

    sale_price = sell.total_sum / sell.shares_sold

    ref_price = holding.get("current_price")
    if not sell.override_price_check and ref_price and (
        sale_price > ref_price * SALE_PRICE_SANITY_FACTOR
        or sale_price < ref_price / SALE_PRICE_SANITY_FACTOR
    ):
        # Confirmable, not a hard block — the frontend turns this into a "record anyway?"
        # prompt and resubmits with override_price_check=True. Raw numbers only; the
        # frontend formats them (EU) into the message.
        raise HTTPException(
            status_code=422,
            detail={
                "code": "price_sanity",
                "ticker": holding["ticker"],
                "sale_price": sale_price,
                "ref_price": ref_price,
                "factor": SALE_PRICE_SANITY_FACTOR,
            },
        )

    # FIFO: consume the oldest lots first (German capital-gains basis). total_spend is
    # the actual cost of the specific shares sold, so realized gain matches the broker.
    lots = sorted(holding.get("lots") or [], key=lambda lot: lot["purchase_date"])
    remaining = sell.shares_sold
    total_spend = 0.0
    lots_sold = []
    kept = []
    for lot in lots:
        if remaining <= 1e-9:
            kept.append(lot)
            continue
        take = min(lot["shares"], remaining)
        total_spend += take * lot["cost_basis"]
        sold_lot = {"shares": take, "cost_basis": lot["cost_basis"], "purchase_date": lot["purchase_date"]}
        if lot.get("recorded_at"):
            sold_lot["recorded_at"] = lot["recorded_at"]
        lots_sold.append(sold_lot)
        remaining -= take
        leftover = lot["shares"] - take
        if leftover > 1e-9:
            kept.append({**lot, "shares": leftover})
    holding["lots"] = kept

    realized_gain = sell.total_sum - total_spend
    estimated_tax = max(0, realized_gain) * CAPITAL_GAINS_TAX_RATE
    effective_cost = total_spend / sell.shares_sold if sell.shares_sold else 0
    remaining_shares = sum(lot["shares"] for lot in kept)
    sell_datetime = f"{sell.sell_date}T{sell.sell_time}" if sell.sell_time else sell.sell_date

    entry = {
        "id": str(uuid.uuid4()),
        "ticker": holding["ticker"],
        "shares_sold": sell.shares_sold,
        "sale_price": sale_price,
        "total_sum": sell.total_sum,
        "cost_basis": effective_cost,  # FIFO-effective avg of the shares actually sold
        "total_spend": total_spend,
        "realized_gain": realized_gain,
        "estimated_tax": estimated_tax,
        "sell_datetime": sell_datetime,
        "purchase_date": lots_sold[0]["purchase_date"] if lots_sold else holding["purchase_date"],
        "lots_sold": lots_sold,  # per-lot FIFO breakdown
        "remaining_shares": remaining_shares,
        # Each bank nets its own losses at source, so the tax summary needs to know where.
        "broker": holding.get("broker") or tax.DEFAULT_BROKER,
    }
    if holding.get("kind"):
        entry["kind"] = holding["kind"]  # "fund": taxed as an ETF (tax.EQUITY_FUND_EXEMPTION)
    if sell.broker_gain is not None:
        entry["broker_gain"] = sell.broker_gain
    if sell.tax_paid is not None:
        entry["tax_paid"] = sell.tax_paid

    entries = load_sales_history()
    entries.append(entry)
    save_sales_history(entries)

    if remaining_shares <= 1e-9:
        holdings = [h for h in holdings if h["id"] != holding_id]
    else:
        recompute_aggregates(holding)

    save_holdings(holdings)
    return entry


@app.get("/api/sales-history")
def list_sales_history():
    return sorted(load_sales_history(), key=lambda e: e["sell_datetime"], reverse=True)


@app.delete("/api/sales-history/{entry_id}")
def delete_sales_entry(entry_id: str):
    entries = load_sales_history()
    entries = [e for e in entries if e["id"] != entry_id]
    save_sales_history(entries)
    return {"ok": True}


class WatchlistIn(BaseModel):
    ticker: str
    source_url: str = ""
    why: str = ""


class WatchlistMetaIn(BaseModel):
    """Every field optional so one endpoint serves each inline edit independently —
    omitting a field leaves it untouched rather than blanking it."""
    source_url: Optional[str] = None
    why: Optional[str] = None
    # Pre-buy checklist answers, kept beside the thesis they were written with.
    tradeoff: Optional[str] = None
    drawdown: Optional[str] = None


def clean_source_url(url: str) -> str:
    """Only http(s) links are stored. The value is rendered as a clickable link in the UI,
    so a `javascript:` or `data:` URL would execute when clicked — reject anything else
    rather than trusting the scheme."""
    url = (url or "").strip()
    if not url:
        return ""
    if not url.lower().startswith(("http://", "https://")):
        raise HTTPException(
            status_code=422,
            detail="The source link must start with http:// or https://",
        )
    return url


def load_watchlist() -> list[dict]:
    if not WATCHLIST_FILE.exists():
        return []
    items = json.loads(WATCHLIST_FILE.read_text())
    migrated = False
    for it in items:
        if "why" not in it or "tag" in it:
            # One free-text field, not a tag plus a note. A separate tag only pays off if
            # its wording stays consistent, and the user maintains it by hand across
            # sources that vary — so the split was dropped and anything already written
            # (including the older `note`) folds into `why`.
            parts = [
                (it.pop("tag", "") or "").strip(),
                (it.pop("note", "") or "").strip(),
                (it.get("why") or "").strip(),
            ]
            it["why"] = " — ".join(dict.fromkeys(p for p in parts if p))
            it.setdefault("source_url", "")
            # Items added before the entry snapshot existed have no honest value to
            # backfill — reconstructing it would cost API budget for a guess.
            it.setdefault("price_at_add", None)
            it.setdefault("score_at_add", None)
            it.setdefault("consensus_at_add", None)
            migrated = True
        it.pop("momentum", None)
    if migrated:
        save_watchlist(items)
    return items


def save_watchlist(items: list[dict]) -> None:
    WATCHLIST_FILE.write_text(json.dumps(items, indent=2))


WATCH_ARCHIVE_OUTCOMES = ("rejected", "bought", "mistake")


def load_watch_archive() -> list[dict]:
    if not WATCH_ARCHIVE_FILE.exists():
        return []
    return json.loads(WATCH_ARCHIVE_FILE.read_text())


def save_watch_archive(entries: list[dict]) -> None:
    WATCH_ARCHIVE_FILE.write_text(json.dumps(entries, indent=2))


# The archive keeps two prices and nothing else numeric, so the pair has to be right — it is
# the whole answer to "was I right to pass on this". Taking the stored current_price was wrong
# for a ticker that had not been refreshed since it was added: SNDK sat on the list for eight
# days without a refresh, so its stored price was still the price at add, and the archive
# reported the change while watched as 0,0% when it was really +11,8%. A frozen number is only
# worth freezing at the moment it is taken, so take it here.
#
# One quote plus the FX rate; a failure falls back to the stored price and says so rather than
# blocking the removal — the note is the point of the record, and losing it to a network blip
# would be the worse trade. Skipped on weekends for the same reason every other price fetch is:
# no exchange is open, so there is nothing real to fetch (prices.is_weekend()).
def _price_for_archive(item: dict) -> tuple:
    """(price, stale) — a live EUR price, or the stored one flagged as not taken just now."""
    if prices.is_weekend():
        return item.get("current_price"), True
    try:
        rate = prices.fetch_usd_to_eur_rate()
        return prices.fetch_quote_shape(item["ticker"])["close"] * rate, False
    except PriceError:
        return item.get("current_price"), True


def archive_watch_item(item: dict, outcome: str) -> dict:
    """Keep what you worked out, drop what goes stale.

    Deliberately not the whole row. The trailing returns, the Opportunities B score and
    the consensus are all "as of the last refresh" and will read as current a year from
    now when they are not — the same fault as FET's four-year-old consensus. What is kept
    is either fixed in time (when it was added, what you wrote, the link) or a pair of
    numbers that only mean anything *because* they are frozen: the price when it went on
    the list and the price when it came off. Those two are what let the archive answer
    "was I right to pass on this", which is the only reason to keep a rejected ticker."""
    if outcome not in WATCH_ARCHIVE_OUTCOMES:
        raise HTTPException(
            status_code=422,
            detail=f"Outcome must be one of {', '.join(WATCH_ARCHIVE_OUTCOMES)}.",
        )
    price_at_remove, stale = _price_for_archive(item)
    entry = {
        "id": str(uuid.uuid4()),
        "ticker": item["ticker"],
        "added_date": item.get("added_date"),
        "removed_date": date.today().isoformat(),
        "outcome": outcome,
        "why": item.get("why") or "",
        "source_url": item.get("source_url") or "",
        "price_at_add": item.get("price_at_add"),
        "price_at_remove": price_at_remove,
    }
    # Only written when the pair cannot be trusted, so the ordinary entry stays clean and the
    # UI can mark the exception rather than hedging every row.
    if stale:
        entry["price_at_remove_stale"] = item.get("last_refreshed") or True
    entries = load_watch_archive()
    entries.append(entry)
    save_watch_archive(entries)
    return entry


def find_watch_item(items: list[dict], item_id: str) -> dict:
    for it in items:
        if it["id"] == item_id:
            return it
    raise HTTPException(status_code=404, detail="Watchlist item not found")


def fetch_watch_data(ticker: str, rate: float) -> dict:
    """Best-effort enrichment for one watchlist ticker: current price, 1W/3M trailing
    returns, the Opportunities-B composite score, and analyst consensus. Price is the
    only piece that must succeed (raises PriceError, since an unpriceable ticker is
    almost certainly a typo) — the rest degrade to None rather than blocking add/refresh,
    same spirit as synthesis.py's _safe()."""
    shape = prices.fetch_quote_shape(ticker)
    data = {
        "current_price": shape["close"] * rate,
        # Today's move sits alongside 1W and 3M as the same kind of number, rather than as
        # a separate "momentum" concept — one consistent trio of trailing returns.
        "move_1d": shape.get("day_move_pct"),
        "move_1w": None,
        "move_3m": None,
        "score": None,
        "consensus": None,
        "last_refreshed": datetime.now(timezone.utc).isoformat(),
    }
    try:
        metrics = prices.fetch_metrics(ticker)
        returns = prices.returns_from_metrics(metrics)
        data["move_1w"], data["move_3m"] = returns["move_1w"], returns["move_3m"]
        # 12-month return and distance from the 52-week high come from the same call, and
        # are what lets a #tag group be staged (strong for a year but unwinding now, or
        # only just starting) without any extra requests.
        data["move_12m"] = metrics.get("52WeekPriceReturnDaily")
        data["off_high"] = momentum.pct_from_52w_high(
            shape["close"], metrics.get("52WeekHigh"), metrics.get("52WeekLow")
        )
        # Profit growth and the change in what people pay per unit of profit, for the
        # panel under the table. Free: fundamentals.analyze() derives both from this same
        # metrics dict, and the earnings history it also accepts is only needed for the
        # beats count, which the Opp B score already covers. Same trick as the momentum
        # column — a second reading of a call we were making anyway.
        # The most recent quarter, from the same metrics dict. It is the link between the
        # other two profit figures: the 12-month one is a rear-view average that still
        # carries the weak quarters, so a company that has already turned reads as falling.
        # ONTO (2026-09-11) was -33,9% over four quarters and +74,9% in the latest one, which
        # is why its "expected +63% this year" looked like a contradiction and was not.
        data["profit_latest_quarter_pct"] = metrics.get("epsGrowthQuarterlyYoy")
        f = fundamentals.analyze(metrics)
        if not f.get("error"):
            data["profit_1y_pct"] = f.get("eps_growth_pct")
            data["profit_low_base"] = bool(f.get("eps_base_distorted"))
            # Withheld when profit rebounded off a near-zero base: this figure is derived
            # by dividing by that growth, so a +744% year makes the arithmetic produce a
            # large negative number that is not a real statement about the price.
            data["pay_per_profit_pct"] = None if f.get("eps_base_distorted") else f.get("multiple_change_pct")
    except PriceError:
        pass
    try:
        data["score"] = opportunities_b.score_ticker(ticker)
    except PriceError:
        pass
    try:
        data["consensus"] = consensus_store.refresh(ticker)
    except PriceError:
        pass
    return data


@app.get("/api/watchlist")
def list_watchlist():
    items = load_watchlist()
    # Her AI-or-not reading (more than half of sales from AI, data centres included), read
    # by hand per ticker, same file as Opportunities B's AI column.
    ai = json.loads(AI_BUSINESS_FILE.read_text()) if AI_BUSINESS_FILE.exists() else {}
    for it in items:
        it.update(consensus_store.overlay_consensus(it["ticker"]))
        # Forward estimates come from a hand-exported Zacks Growth CSV rather than from
        # the per-ticker refresh, so they are overlaid at read time like the consensus —
        # a newly imported export shows up immediately, without re-refreshing every row.
        it.update(zacks_import.overlay_growth(it["ticker"]))
        it["ai_business"] = ai.get(it["ticker"])
    return items


# Fewer shared days than this and a correlation is mostly noise — the bar the rules panel
# needs before it says "joins your bloc", since that line reads as "against your rule".
MIN_RULE_DAYS = 20
RULE_LINK_WINDOW = 90        # trading days, the same window as "Move together"
RULE_LINK_MIN_WEIGHT = 0.01  # holdings under 1% of active money are left out
LEANS_BAR = 0.35             # "leans towards" starts here, "moves with" at the 0,5 bar
LINK_SHOW_MIN_PCT = 25       # name a link only when what it links to is this much of active money


def linked_weight_pct(tickers: set, active: list, active_total: float) -> float:
    """Share of active money in the holdings a candidate moves with directly. Deliberately
    not widened to Move together's groups: on 02.12.2026 its biggest group was a long chain
    covering most of the money, whose weakest pair didn't move together at all, so widening
    made a link with one small holding (APH) count as most of the portfolio."""
    if not active_total:
        return 0.0
    return sum(h["shares"] * h["current_price"] for h in active
               if h["ticker"] in tickers) / active_total * 100


def rule_links(candidate: dict, holding_closes: dict) -> dict:
    """Raw daily-return correlation of a candidate's closes with each holding's L&S closes,
    over the last RULE_LINK_WINDOW shared weekdays. Raw, like the groups in Move together
    and the 0,5 bar they use: a market adjustment needs a market series in EUR, and even
    then it pushed two calm stocks together simply for both falling less than the market
    (CAH and LLY 0,20 → 0,41). {"days": n, "pairs": [...]} sorted closest first, or {}."""
    dates = sorted(candidate)[-(RULE_LINK_WINDOW + 1):]
    pairs, days = [], 0
    for other, closes in holding_closes.items():
        shared = [d for d in dates if d in closes]
        if len(shared) <= MIN_RULE_DAYS:
            continue
        a = [candidate[shared[k]] / candidate[shared[k - 1]] - 1 for k in range(1, len(shared))]
        b = [closes[shared[k]] / closes[shared[k - 1]] - 1 for k in range(1, len(shared))]
        corr = concentration._correlation(a, b)
        if corr is None:
            continue
        pairs.append({"ticker": other, "correlation": corr})
        days = max(days, len(a))
    pairs.sort(key=lambda p: -p["correlation"])
    return {"days": days, "pairs": pairs} if pairs else {}


CLIMB_DAYS = 63  # about 3 months of trading days


def climb_reading(closes: dict, growth: dict) -> dict:
    """How far the price climbed over the last ~3 months (L&S closes, EUR), next to next
    year's expected profit growth (her Zacks Growth export). Her rules review, 13.12.2026:
    the four buys that had climbed 80%+ in the 3 months before (LQDA, STX, HPE, INTC) all
    fell within a month and were sold at a loss, so she set a line at 70% (`max_rise_3m_pct`
    in sizing_rules.json). The growth beside it is her idea, "how much of the estimate was
    already done": shown, not a rule yet, since stored estimates only start on 26.10.2026
    and the past losers can't be tested. Whole percent in both fields. {} when too short."""
    days = sorted(closes)
    if len(days) <= CLIMB_DAYS:
        return {}
    out = {"rise_3m_pct": (closes[days[-1]] / closes[days[-1 - CLIMB_DAYS]] - 1) * 100}
    if (growth.get("this_fy_est") or 0) > 0 and growth.get("growth_next_year_pct") is not None:
        out["growth_next_pct"] = growth["growth_next_year_pct"]
        out["growth_as_of"] = growth.get("growth_as_of")
    return out


def worst_fall_reading(closes: dict) -> dict:
    """The deepest fall from a high to a later low over the last ~3 months of L&S closes,
    whole percent (negative). Her ask (13.12.2026): the rules line read the same amount, stop
    loss and loss on every row, since every new stock gets the same 15% stop. What differs is
    how hard each one swings, and this says it against that 15%: bought at that high, her stop
    loss (counted from the buy price) would have sold it. Closes only: a day's low can go
    deeper, so a stop can fire on a fall that reads a little under the line here."""
    days = sorted(closes)
    if len(days) <= CLIMB_DAYS:
        return {}
    peak, worst = 0.0, 0.0
    for d in days[-1 - CLIMB_DAYS:]:
        peak = max(peak, closes[d])
        worst = min(worst, closes[d] / peak - 1)
    return {"worst_fall_3m_pct": worst * 100}


# Her idea (13.12.2026): mark the falls her sector doesn't explain. Against the market it
# marks nearly every row (a single stock always swings more than 500 together: 20 of 21 fell
# more than the S&P's −9%), so it is against the stock's own sector fund, with a margin: 10
# points deeper than the sector's own worst fall over the same days.
SECTOR_FALL_GAP = 10


def sector_fall_reading(ticker: str, cache: dict) -> dict:
    """The worst fall of the ticker's sector fund (sectors.SECTOR_FUND_ISIN, L&S EUR closes)
    over the same ~3 months. `cache` holds one reading per sector for the call. {} when the
    sector is unknown or has no fund."""
    try:
        sector = sectors.ticker_sector(ticker)
    except Exception:
        return {}
    isin = sectors.SECTOR_FUND_ISIN.get(sector)
    if not isin:
        return {}
    if sector not in cache:
        try:
            cache[sector] = worst_fall_reading(ls_tc.daily_closes(isin)).get("worst_fall_3m_pct")
        except Exception:
            cache[sector] = None
    if cache[sector] is None:
        return {}
    return {"sector": sector, "sector_fall_3m_pct": cache[sector]}


@app.get("/api/watchlist/rules")
def watchlist_against_rules():
    """Each watch-list ticker measured against her own sizing rules: the most her rules allow
    for it, and whether it would join the big bloc she has said no more money goes into.

    The amount is the smaller of the target size and what keeps a stop-out at her maximum
    loss (stop width from her own width-by-volatility rule), never under her minimum. Free:
    the volatility level comes from cached closes of any age, the bloc check from the watch
    list's own recorded prices or today's cache — nothing is fetched. A ticker with neither
    says so, and the Check button spends the calls."""
    if not SIZING_RULES_FILE.exists():
        return {"error": "No sizing rules saved yet."}
    rules = json.loads(SIZING_RULES_FILE.read_text())
    holdings = load_holdings()
    active = active_only(holdings)
    active_total = sum(h["shares"] * h["current_price"] for h in active)
    # Her target is a share of "my money": holdings plus uninvested cash. Without the cash
    # the amount shrinks right after a sale, exactly when she is deciding where it goes.
    try:
        cash_eur = max(0.0, cash_now().get("amount") or 0.0)
    except Exception:
        cash_eur = 0.0
    money_total = active_total + cash_eur
    history, sales = load_holdings_history(), load_sales_history()

    base = concentration.analyze(active, history, sales, closes=holdings_closes(active))
    bloc = base["groups"][0] if not base.get("error") and base.get("groups") else None
    # Each holding's own L&S closes, for the "moves with" line. A leftover fraction (VLO's
    # after a stop sold the whole shares) is not something she owns in any sense that matters.
    holding_closes = {
        h["ticker"]: ls_closes_for(h["ticker"])
        for h in active
        if h.get("isin") and active_total
        and h["shares"] * h["current_price"] / active_total >= RULE_LINK_MIN_WEIGHT
    }


    rows = []
    sector_falls = {}  # one fund read per sector, not per row
    for it in load_watchlist():
        ticker = it["ticker"]
        row = {"ticker": ticker}
        ls_closes = ls_closes_for(ticker, it.get("current_price"))
        vol = risk.level_from_cache(ticker, closes_by_date=ls_closes) if len(ls_closes) >= 40 else None
        vol = vol or risk.level_from_cache(ticker)
        if vol:
            width = vol["width"]
            by_target = money_total * rules["target_pct"] / 100
            by_risk = rules["max_stop_loss_eur"] / (width / 100)
            amount = max(rules["min_eur"], min(by_target, by_risk))
            row.update({
                **vol,
                "amount": amount,
                "limited_by": "minimum" if amount == rules["min_eur"]
                else "risk" if by_risk < by_target else "target",
                "stop_loss_eur": amount * width / 100,
                "pct_of_portfolio": amount / money_total * 100 if money_total else None,
            })
        # Run even with no bloc: "does it move with something I own?" still has an answer
        # when her holdings move independently of each other. Gating it on a bloc made every
        # row read "not enough data" the day the last bloc dissolved (19.11.2026).
        # Closes against closes (2026-11-26, rule_links()): comparing a candidate's L&S closes
        # with the holdings' *recorded values* lined up mismatched days, since a value is
        # recorded at 08:00 from the previous evening's close. CAH read 0,84 with BLCO and APH
        # "on its own", when on closes CAH is ~0,2 with anything and APH 0,61 with NVDA.
        candidate = ls_closes or alpha_vantage.cached_closes(ticker)
        best = rule_links(candidate, holding_closes)
        if (best.get("days") or 0) >= MIN_RULE_DAYS:
            top = best["pairs"][0]
            row["bloc_closest"] = top
            row["bloc_days"] = best["days"]
            linked = {p["ticker"] for p in best["pairs"]
                      if p["correlation"] >= concentration.CORRELATION_THRESHOLD}
            row["bloc"] = (
                "joins" if bloc and linked & set(bloc["tickers"])
                else "moves_with" if top["correlation"] >= concentration.CORRELATION_THRESHOLD
                else "leans" if top["correlation"] >= LEANS_BAR
                else "own"
            )
            # Her call (02.12.2026): moving with APH, a small holding, "adds no value and only
            # confusion". So a link is named only when what it links to — the holdings it moves
            # with directly — is at least LINK_SHOW_MIN_PCT of active money.
            if row["bloc"] in ("joins", "moves_with", "leans"):
                bar = LEANS_BAR if row["bloc"] == "leans" else concentration.CORRELATION_THRESHOLD
                near = [p["ticker"] for p in best["pairs"] if p["correlation"] >= bar]
                row["bloc_with"] = near
                row["bloc_weight_pct"] = linked_weight_pct(set(near), active, active_total)
                if row["bloc_weight_pct"] < LINK_SHOW_MIN_PCT:
                    row["bloc"] = "small"
        elif best:
            row["bloc"] = "too_few_days"
            row["bloc_days"] = best["days"]
        row.update(climb_reading(ls_closes, zacks_import.overlay_growth(ticker)))
        row.update(worst_fall_reading(ls_closes))
        if "worst_fall_3m_pct" in row:
            row.update(sector_fall_reading(ticker, sector_falls))
        rows.append(row)
    # The winners' rule: no automatic cap, but a holding past the review line is named.
    review = [
        {"ticker": h["ticker"], "pct": h["shares"] * h["current_price"] / active_total * 100}
        for h in active
        if active_total and h["shares"] * h["current_price"] / active_total * 100 >= rules.get("review_pct", 100)
    ]
    review.sort(key=lambda r: -r["pct"])
    return {"rules": rules, "active_total": active_total, "cash": cash_eur, "money_total": money_total,
            "bloc": bloc, "rows": rows, "review": review, "min_days": MIN_RULE_DAYS,
            "sector_fall_gap": SECTOR_FALL_GAP}


@app.post("/api/watchlist")
def add_watchlist_item(item: WatchlistIn):
    items = load_watchlist()
    ticker = item.ticker.strip().upper()
    if not ticker:
        raise HTTPException(status_code=422, detail="Ticker is required.")
    if any(it["ticker"] == ticker for it in items):
        raise HTTPException(status_code=422, detail=f"{ticker} is already on your watch list.")
    try:
        rate = prices.fetch_usd_to_eur_rate()
        data = fetch_watch_data(ticker, rate)
    except PriceError as e:
        raise HTTPException(status_code=502, detail=f"Could not find a price for '{ticker}' — check the symbol. ({e})")

    # Entry snapshot: what this looked like the moment it went on the list. Captured
    # automatically because the alternative is reconstructing it later from Alpha Vantage
    # history — which is approximate, costs API budget, and is impossible once a ticker
    # leaves the list. Lets every row answer "how has this done since I added it".
    new_item = {
        "id": str(uuid.uuid4()),
        "ticker": ticker,
        "added_date": date.today().isoformat(),
        "source_url": clean_source_url(item.source_url),
        "why": item.why.strip(),
        "price_at_add": data.get("current_price"),
        "score_at_add": (data.get("score") or {}).get("composite"),
        "consensus_at_add": (data.get("consensus") or {}).get("average"),
        **data,
    }
    items.append(new_item)
    save_watchlist(items)
    return new_item


@app.delete("/api/watchlist/{item_id}")
def delete_watchlist_item(item_id: str, outcome: str):
    """Removing a ticker archives it rather than erasing it.

    The row stops being useful long before the thinking does. NWS is the case that
    prompted this: the ticker is not worth watching (profits halved while the price
    held), but "Opportunities B scored it 0,785 while profits fell 50%" is a lesson
    about the score, and a plain delete would have taken it with the row.

    `outcome` separates the three things a removal can mean — rejected after looking,
    bought, or added by mistake — because in a year the first two are indistinguishable
    from the archive alone, and they are opposites.

    It is **required, with no default**. It briefly defaulted to "rejected", and on the
    very first real use that recorded TSM as rejected on the day it was bought: a stale
    tab was still running the JS from before the Bought button passed the parameter, so
    the call arrived without it and the default answered confidently and wrongly. A
    missing outcome is a caller bug, and the archive exists to be trusted a year later —
    better a 422 now than a false record then."""
    items = load_watchlist()
    item = next((it for it in items if it["id"] == item_id), None)
    if item is None:
        raise HTTPException(status_code=404, detail="Watchlist item not found")
    if outcome not in WATCH_ARCHIVE_OUTCOMES:
        raise HTTPException(
            status_code=422,
            detail=f"Outcome must be one of {', '.join(WATCH_ARCHIVE_OUTCOMES)}.",
        )
    # "Mistake" means the ticker was added by accident, so there is no decision to keep
    # and archiving it would only make the real records harder to read. It deletes.
    if outcome != "mistake":
        archive_watch_item(item, outcome)
    save_watchlist([it for it in items if it["id"] != item_id])
    return {"ok": True}


@app.get("/api/watchlist/archive")
def get_watchlist_archive():
    return load_watch_archive()


@app.delete("/api/watchlist/archive/{entry_id}")
def delete_watch_archive_entry(entry_id: str):
    """A real delete, for a mistake filed by mistake. The archive is meant to be kept,
    so this is the only way out of it and it is deliberately separate from removing a
    ticker from the list."""
    entries = load_watch_archive()
    remaining = [e for e in entries if e["id"] != entry_id]
    if len(remaining) == len(entries):
        raise HTTPException(status_code=404, detail="Archive entry not found")
    save_watch_archive(remaining)
    return {"ok": True}


@app.put("/api/watchlist/{item_id}/meta")
def update_watchlist_meta(item_id: str, body: WatchlistMetaIn):
    items = load_watchlist()
    watch_item = find_watch_item(items, item_id)
    if body.source_url is not None:
        watch_item["source_url"] = clean_source_url(body.source_url)
    if body.why is not None:
        watch_item["why"] = body.why.strip()
    if body.tradeoff is not None:
        watch_item["tradeoff"] = body.tradeoff.strip()
    if body.drawdown is not None:
        watch_item["drawdown"] = body.drawdown.strip()
    save_watchlist(items)
    return watch_item


@app.post("/api/watchlist/{item_id}/risk-viewed")
def mark_watch_risk_viewed(item_id: str):
    """Stamps the day the pre-buy Risk modal was opened, so the Bought flow can ask whether
    it was looked at first. A nudge towards a habit, never a block on buying."""
    items = load_watchlist()
    watch_item = find_watch_item(items, item_id)
    watch_item["risk_viewed_at"] = date.today().isoformat()
    save_watchlist(items)
    return watch_item


@app.post("/api/watchlist/{item_id}/refresh")
def refresh_watchlist_item(item_id: str):
    items = load_watchlist()
    watch_item = find_watch_item(items, item_id)
    try:
        rate = prices.fetch_usd_to_eur_rate()
        watch_item.update(fetch_watch_data(watch_item["ticker"], rate))
    except PriceError as e:
        raise HTTPException(status_code=502, detail=str(e))
    save_watchlist(items)
    return watch_item


@app.post("/api/watchlist/refresh-all")
def refresh_all_watchlist():
    items = load_watchlist()
    before = copy.deepcopy(items)
    try:
        rate = prices.fetch_usd_to_eur_rate()
    except PriceError as e:
        raise HTTPException(status_code=502, detail=str(e))

    errors = []
    for i, it in enumerate(items):
        try:
            it.update(fetch_watch_data(it["ticker"], rate))
        except PriceError as e:
            errors.append({"ticker": it["ticker"], "error": str(e)})
        if i < len(items) - 1:
            time.sleep(1)

    # Replay onto the file as it is now, not as it was a minute ago — see
    # replay_refresh_changes. A ticker removed during this loop stays removed.
    items = replay_refresh_changes(before, items, load_watchlist())
    save_watchlist(items)
    record_watchlist_snapshot(items)  # builds a free price series for candidate comparisons
    return {"items": items, "errors": errors}


def evaluate_trailing(holding: dict, current_price: float) -> dict:
    if is_old(holding) or holding.get("stop_price") is None:
        # No stop to evaluate — an old holding is never flagged, and the frontend draws no
        # status line for it. Same keys the daily check reads, so it needs no special case.
        return {
            "id": holding["id"],
            "ticker": holding["ticker"],
            "old": True,
            "stop_hit": False,
            "triggered": False,
            "new_price": current_price,
            "day_change_pct": holding.get("day_change_pct"),
        }
    reference_high = holding["reference_high"]
    stop_price = holding["stop_price"]

    stop_hit = current_price <= stop_price
    total_gain = (stop_price - holding["cost_basis"]) * holding["shares"]
    # What selling would actually add to this year's tax, not the gain taxed on its own.
    # Realised losses already sit in the Verlustverrechnungstopf and offset it — quoting the
    # standalone 26,375% against a gain the year's losses already cover is an argument not to
    # sell that isn't true, whenever the year's banked losses cover the gain.
    estimated_tax = tax.tax_on_next_gain(
        load_sales_history(), str(date.today().year), total_gain,
        broker=holding.get("broker") or tax.DEFAULT_BROKER,
        # Cached only: this runs per holding on every refresh and must not spend Alpha Vantage calls.
        settings=tax_settings_with_dividends(holding.get("broker") or tax.DEFAULT_BROKER, cached_only=True),
        kind=holding.get("kind"),
    )["extra_tax"]

    pct_move = (current_price - reference_high) / reference_high
    triggered = pct_move >= TRIGGER_THRESHOLD
    pct_above_stop = (current_price - stop_price) / stop_price

    # A new stock's stop stays at buy price − 15% (risk.PROVEN_GAIN): no trailing suggestion
    # until it is up 25% from her average buy price. Then one offer to trail at its swings width.
    from_buy = bool(holding.get("stop_from_buy"))
    cost = holding.get("cost_basis")
    proven = bool(from_buy and cost and current_price >= cost * (1 + risk.PROVEN_GAIN))
    if from_buy:
        triggered = False
    proven_width = proven_new_stop = proven_level = None
    if proven:
        vol = None
        try:
            closes = ls_closes_for(holding["ticker"])
            vol = risk.level_from_cache(holding["ticker"], closes_by_date=closes) if len(closes) >= 40 else None
        except Exception:
            vol = None
        vol = vol or risk.level_from_cache(holding["ticker"])
        if vol:
            proven_level = vol["level"]
            proven_width = vol["level_width"]
            # Never lower than today's stop: proving itself can only raise the floor.
            proven_new_stop = max(stop_price, current_price * (1 - proven_width / 100))

    growth = zacks_import.overlay_growth(holding["ticker"])
    result = {
        "id": holding["id"],
        "ticker": holding["ticker"],
        "stop_hit": stop_hit,
        "total_gain": total_gain,
        "estimated_tax": estimated_tax,
        "exit_plan": holding["exit_plan"],
        "exit_plan_label": EXIT_PLAN_LABELS[holding["exit_plan"]],
        "triggered": triggered,
        "old_high": reference_high,
        "new_price": current_price,
        "pct_move": pct_move,
        "pct_above_stop": pct_above_stop,
        "day_change_pct": holding.get("day_change_pct"),
        "current_stop": stop_price,
        "suggested_new_stop": None,
        "reset_new_stop": current_price * (1 - holding["trailing_pct"]),
        "analyst_consensus": None,
        # The stop message is about the next few percent; this is about the next year.
        # Put here rather than left to the frontend because the flag is rendered straight
        # from this result after a refresh, before the holdings list is necessarily reloaded.
        # None when the ticker is not in a Zacks Growth export yet — the line is dropped
        # rather than shown empty, since a stop status should stay short.
        "growth_next_year_pct": growth.get("growth_next_year_pct"),
        "this_fy_est": growth.get("this_fy_est"),
        "next_fy_est": growth.get("next_fy_est"),
        "growth_as_of": growth.get("growth_as_of"),
        "stop_from_buy": from_buy,
        "gain_pct": (current_price / cost - 1) if cost else None,
        "proven": proven,
        "proven_level": proven_level,
        "proven_width": proven_width,
        "proven_new_stop": proven_new_stop,
    }
    if triggered:
        result["suggested_new_stop"] = current_price * (1 - holding["trailing_pct"])
    result["analyst_consensus"] = holding.get("consensus")
    return result


def update_price(holding: dict, new_price: float) -> None:
    if new_price != holding["current_price"]:
        holding["previous_price"] = holding["current_price"]
    holding["current_price"] = new_price


LS_BEHIND_AFTER = timedelta(hours=1)


def ls_price_is_behind(holding: dict, as_of: datetime) -> bool:
    """True when L&S stopped quoting this stock while the US went on trading it. Funds and US
    listings that barely trade are left on L&S: the US has no better price for them."""
    if holding.get("kind") == "fund" or thin_listing.is_thin(holding["ticker"]):
        return False
    return prices.last_us_trading_moment() - as_of > LS_BEHIND_AFTER


def apply_us_price(holding: dict) -> bool:
    """The US price converted to EUR, as it is, for a stock whose L&S feed has stopped. An
    exception to rolling forward (apply_quote): that needs a stored price that was right at a
    known moment, and it does nothing while the US is closed, which is when the 08:00 stop
    check runs. The absolute price can be off by a few tenths of a percent, a dead feed by
    any amount."""
    try:
        quote = prices.fetch_quote(holding["ticker"], prices.fetch_usd_to_eur_rate())
    except PriceError:
        return False
    if holding.get("manual_price") or is_price_mismatch(holding, quote["price"]):
        return False
    holding["day_change_pct"] = quote["day_change_pct"]
    update_price(holding, quote["price"])
    return True


def apply_ls_tc_price(holding: dict) -> bool:
    """If this holding has an ISIN, price it directly from Lang & Schwarz
    (ls-tc.de) — the actual EUR price Trade Republic trades against — instead
    of the Finnhub-based anchor/roll-forward approximation in apply_quote.
    Both current_price and day_change_pct come from ls-tc.de itself, so no
    anchor bookkeeping is needed (it's already the real price, not something
    to correct). If L&S stopped quoting this stock, the US price is used instead
    (2026-12-23: CECO's feed stood still for a day, so a fall through its stop would
    have gone unseen). Returns True if applied; False (no ISIN, or the fetch failed)
    means the caller should fall back to the existing Finnhub-based path. See
    ls_tc.py and CLAUDE.md."""
    isin = holding.get("isin")
    if not isin:
        return False
    try:
        quote = ls_tc.fetch_price(isin)
    except ls_tc.LsTcError:
        return False
    if ls_price_is_behind(holding, quote["as_of"]):
        if not apply_us_price(holding):
            return False
    else:
        holding["day_change_pct"] = quote["day_change_pct"]
        update_price(holding, quote["price"])
    for k in ("price_anchor", "anchor_fx_rate", "anchor_previous_close_usd"):
        holding.pop(k, None)
    return True


def apply_ls_tc_last_close(holding: dict) -> bool:
    """At weekends: set the price to Friday's final Lang & Schwarz price, from L&S's daily
    history, and Today % to Friday's own move. Her question (2026-12-05): the tool read
    ~0,9% above Trade Republic on a Saturday, because it kept the last refresh of Friday
    *daytime* while TR showed Friday's last price, after NVDA/PLTR/WDC fell further in the
    evening. The weekend guard stays for the live tick (L&S quotes then with a stale
    previous-day reference); a close from the history series is a real price.
    Only the close of the last weekday counts: on a holiday Friday there is none, and the
    stored price is left alone. Returns True if applied."""
    isin = holding.get("isin")
    if not isin:
        return False
    closes = ls_tc.daily_closes(isin)
    if len(closes) < 2:
        return False
    today = date.today()
    last_weekday = (today - timedelta(days=max(1, today.weekday() - 4))).isoformat()  # Sat → Fri, Sun → Fri
    days = sorted(closes)
    if days[-1] != last_weekday:
        return False
    price, before = closes[days[-1]], closes[days[-2]]
    holding["day_change_pct"] = price / before - 1 if before else None
    update_price(holding, price)
    for k in ("price_anchor", "anchor_fx_rate", "anchor_previous_close_usd"):
        holding.pop(k, None)
    return True


def update_consensus(holding: dict, entry: dict) -> None:
    """entry is a consensus_store entry (already has "average" computed) — the single
    shared fetch, not an independent one, so this holding's number matches whatever
    Opportunities/Watchlist/Analyze show for the same ticker. See consensus_store.py."""
    new_avg = entry["average"]
    old_avg = holding.get("consensus_avg")
    if old_avg is None or new_avg != old_avg:
        holding["previous_consensus_avg"] = old_avg if old_avg is not None else new_avg
    holding["consensus"] = entry
    holding["consensus_avg"] = new_avg


def is_price_mismatch(holding: dict, fetched_price: float) -> bool:
    ref = holding.get("current_price")
    if not ref or not fetched_price:
        return False
    return fetched_price > ref * PRICE_MISMATCH_FACTOR or fetched_price < ref / PRICE_MISMATCH_FACTOR


def apply_quote(holding: dict, quote: dict, current_fx_rate: float) -> None:
    """Roll the price forward from a fixed EUR anchor (our believed price as of
    Finnhub's own previous close) by today's relative move (day_change_pct) and
    by how much the USD/EUR rate moved since that anchor was set — instead of
    overwriting with Finnhub's raw converted price. Finnhub's absolute number
    never matches Trade Republic's exactly (different venue for the underlying
    quote, different FX conversion), so replacing the stored price outright
    re-imports that gap on every refresh. Rolling forward relatively keeps it
    anchored to whatever true TR price it was last set to (manually, on a Sell,
    etc.) — see CLAUDE.md.

    The anchor — not the mutable current_price — is what day_change_pct gets
    applied to, and only advances when Finnhub's previous_close_usd itself
    changes (a new trading day). day_change_pct is always "vs. yesterday's
    close", not "vs. your last refresh", so applying it on top of an
    already-rolled-forward current_price would double-count the same move on a
    second same-day refresh.

    Two different situations both leave a holding with no anchor, and they need
    different bootstrap math. A genuine new trading day (anchor_previous_close_usd
    is present but stale) means current_price is our last TR-verified value as of
    a prior close — a valid "0%" baseline, so today's full move applies to it as-is.
    A manual price edit (main.py's PUT handler) or a brand-new holding instead
    leaves current_price representing "right now" — it already includes whatever
    move has happened today, so naively treating it as the baseline and applying
    day_change_pct on top would double-count that already-realized move (real
    incident 2026-08-11: every holding edited that morning showed a fresh,
    same-direction-as-the-day's-move error on its very next refresh). For that
    case the anchor is backed out by dividing by (1 + day_change_pct) instead, so
    this refresh reproduces the price you just entered instead of jumping.

    While the US market is closed, Finnhub is frozen on the last close, so
    day_change_pct is a fully-realized move already reflected in reality (and
    likely already in a TR-verified anchor) — applying it would double-count
    that move. Skip the roll entirely in that case; still record day_change_pct
    since the Today % badge shows it regardless, but leave the anchor alone too
    so the first refresh after the market opens bootstraps cleanly."""
    holding["day_change_pct"] = quote["day_change_pct"]

    if prices.us_market_open():
        day_change_pct = quote["day_change_pct"] or 0.0
        previous_close_usd = quote.get("previous_close_usd")

        if "anchor_previous_close_usd" not in holding:
            # No anchor at all: either a brand-new holding, or one whose anchor was
            # just cleared by a manual price edit this session. current_price means
            # "right now", not "prior close" — back out the equivalent close-basis
            # anchor so this call reproduces current_price instead of double-
            # counting today's already-realized move.
            holding["price_anchor"] = holding["current_price"] / (1 + day_change_pct)
            holding["anchor_fx_rate"] = current_fx_rate
            holding["anchor_previous_close_usd"] = previous_close_usd
        elif holding["anchor_previous_close_usd"] != previous_close_usd:
            # Genuine new trading day — current_price is our last TR-verified value
            # as of a prior close, a valid 0%-baseline. Roll it by today's full move.
            holding["price_anchor"] = holding["current_price"]
            holding["anchor_fx_rate"] = current_fx_rate
            holding["anchor_previous_close_usd"] = previous_close_usd

        fx_ratio = current_fx_rate / holding["anchor_fx_rate"]
        new_price = holding["price_anchor"] * (1 + day_change_pct) * fx_ratio
        update_price(holding, new_price)

    try:
        update_consensus(holding, consensus_store.refresh(holding["ticker"]))
    except PriceError:
        pass


@app.post("/api/holdings/{holding_id}/refresh")
def refresh_holding_price(holding_id: str, override_price_check: bool = False):
    holdings = load_holdings()
    holding = find_holding(holdings, holding_id)

    if prices.is_weekend():
        # No exchange is open, so no live tick is trusted (see prices.is_weekend()). Friday's
        # final L&S price is, so take that (apply_ls_tc_last_close); without an ISIN the
        # price stays as it was. Consensus still refreshes, it isn't tied to market hours.
        apply_ls_tc_last_close(holding)
        try:
            update_consensus(holding, consensus_store.refresh(holding["ticker"]))
            save_holdings(holdings)
        except PriceError:
            pass
        return evaluate_trailing(holding, holding["current_price"])

    if apply_ls_tc_price(holding):
        try:
            update_consensus(holding, consensus_store.refresh(holding["ticker"]))
        except PriceError:
            pass
        save_holdings(holdings)
        return evaluate_trailing(holding, holding["current_price"])

    try:
        rate = prices.fetch_usd_to_eur_rate()
    except PriceError as e:
        raise HTTPException(status_code=502, detail=str(e))

    if holding.get("manual_price"):
        # The absolute Finnhub price is the wrong instrument/ratio for these, so it's
        # never usable as-is — but the ticker's own day_change_pct still is (see
        # apply_quote). If even that fails to fetch, just keep the price frozen.
        try:
            quote = prices.fetch_quote(holding["ticker"], rate)
        except PriceError:
            return {**evaluate_trailing(holding, holding["current_price"]), "skipped_manual": True}
        apply_quote(holding, quote, rate)
        save_holdings(holdings)
        return evaluate_trailing(holding, holding["current_price"])

    try:
        quote = prices.fetch_quote(holding["ticker"], rate)
    except PriceError as e:
        raise HTTPException(status_code=502, detail=str(e))

    if not override_price_check and is_price_mismatch(holding, quote["price"]):
        # Don't clobber the user's price — hand the mismatch to the frontend so
        # it can offer "keep my price (manual)" vs "use the fetched price".
        return {
            "id": holding["id"],
            "ticker": holding["ticker"],
            "price_mismatch": {
                "fetched": quote["price"],
                "current": holding["current_price"],
                "factor": PRICE_MISMATCH_FACTOR,
            },
        }

    apply_quote(holding, quote, rate)
    save_holdings(holdings)
    return evaluate_trailing(holding, holding["current_price"])


@app.post("/api/holdings/refresh-all")
def refresh_all_prices():
    holdings = load_holdings()
    before = copy.deepcopy(holdings)
    weekend = prices.is_weekend()
    rate = None
    if not weekend:
        try:
            rate = prices.fetch_usd_to_eur_rate()
        except PriceError as e:
            raise HTTPException(status_code=502, detail=str(e))

    results = []
    for holding in holdings:
        if weekend:
            # No live tick is trusted at weekends; Friday's final L&S price is
            # (apply_ls_tc_last_close). Consensus still refreshes. See prices.is_weekend().
            apply_ls_tc_last_close(holding)
            try:
                update_consensus(holding, consensus_store.refresh(holding["ticker"]))
            except PriceError:
                pass
            results.append(evaluate_trailing(holding, holding["current_price"]))
            continue
        if apply_ls_tc_price(holding):
            try:
                update_consensus(holding, consensus_store.refresh(holding["ticker"]))
            except PriceError:
                pass
            results.append(evaluate_trailing(holding, holding["current_price"]))
            continue
        if holding.get("manual_price"):
            # See refresh_holding_price: the absolute fetched price is never usable
            # for these, but day_change_pct still is. Keep the price frozen if even
            # that fails to fetch.
            try:
                quote = prices.fetch_quote(holding["ticker"], rate)
            except PriceError:
                results.append({**evaluate_trailing(holding, holding["current_price"]), "skipped_manual": True})
                continue
            apply_quote(holding, quote, rate)
            results.append(evaluate_trailing(holding, holding["current_price"]))
            continue
        try:
            quote = prices.fetch_quote(holding["ticker"], rate)
        except PriceError as e:
            results.append({"id": holding["id"], "ticker": holding["ticker"], "error": str(e)})
            continue
        # Bulk can't prompt, so a mismatch just protects the stored price and is
        # flagged for the user to resolve on a single Refresh of that holding.
        if is_price_mismatch(holding, quote["price"]):
            results.append({
                "id": holding["id"],
                "ticker": holding["ticker"],
                "price_mismatch": {
                    "fetched": quote["price"],
                    "current": holding["current_price"],
                    "factor": PRICE_MISMATCH_FACTOR,
                },
            })
            continue
        apply_quote(holding, quote, rate)
        results.append(evaluate_trailing(holding, holding["current_price"]))

    # Replay onto the file as it is now — a sale or a lot edit made during this loop must
    # not be undone by the snapshot taken before it. See replay_refresh_changes.
    holdings = replay_refresh_changes(before, holdings, load_holdings())
    save_holdings(holdings)
    record_portfolio_snapshot(holdings)  # one portfolio-value point per day
    record_holdings_snapshot(holdings)  # one per-holding value point per day
    return results


@app.post("/api/holdings/{holding_id}/confirm")
def confirm_trailing_stop(holding_id: str, req: ConfirmRequest):
    holdings = load_holdings()
    holding = find_holding(holdings, holding_id)
    holding["reference_high"] = req.new_reference_high
    holding["stop_price"] = req.new_stop_price
    save_holdings(holdings)
    return holding


@app.post("/api/holdings/{holding_id}/proven")
def confirm_proven(holding_id: str, req: ConfirmRequest):
    """A new stock is up 25% (risk.PROVEN_GAIN) and she moved its stop at the broker: from
    here it trails like any proven holding, at the width the request's stop implies."""
    holdings = load_holdings()
    holding = find_holding(holdings, holding_id)
    if req.new_stop_price >= req.new_reference_high:
        raise HTTPException(status_code=422, detail="The stop loss must be below the price.")
    holding["reference_high"] = req.new_reference_high
    holding["stop_price"] = req.new_stop_price
    holding["trailing_pct"] = (req.new_reference_high - req.new_stop_price) / req.new_reference_high
    holding.pop("stop_from_buy", None)
    holding["proven_on"] = date.today().isoformat()
    save_holdings(holdings)
    return holding


@app.get("/api/zacks")
def get_zacks_ranks():
    data = zacks_import.load_ranks()
    for ticker, entry in data["ranks"].items():
        entry.update(consensus_store.overlay_consensus(ticker))
    return data


@app.post("/api/zacks/import")
def import_zacks(path: Optional[str] = None, default_rank: Optional[int] = None):
    if path:
        csv_path = Path(path)
    else:
        candidates = sorted(
            DOWNLOADS_DIR.glob("*.csv"),
            key=lambda p: p.stat().st_mtime,
            reverse=True,
        )
        candidates = [p for p in candidates if "zacks" in p.name.lower() or "rank" in p.name.lower()]
        if not candidates:
            raise HTTPException(
                status_code=404,
                detail="No Zacks-looking CSV found in Downloads (expected a filename containing 'zacks' or 'rank')",
            )
        csv_path = candidates[0]

    if not csv_path.exists():
        raise HTTPException(status_code=404, detail=f"File not found: {csv_path}")

    try:
        return zacks_import.import_csv(csv_path, default_rank=default_rank)
    except ValueError as e:
        raise HTTPException(status_code=422, detail=str(e))


@app.post("/api/zacks/upload")
async def upload_zacks(file: UploadFile = File(...), default_rank: Optional[int] = None):
    with tempfile.TemporaryDirectory() as tmpdir:
        tmp_path = Path(tmpdir) / file.filename
        with open(tmp_path, "wb") as f:
            shutil.copyfileobj(file.file, f)
        try:
            return zacks_import.import_csv(tmp_path, default_rank=default_rank)
        except ValueError as e:
            raise HTTPException(status_code=422, detail=str(e))


@app.post("/api/zacks/refresh-consensus")
def refresh_zacks_consensus():
    data = zacks_import.load_ranks()
    tickers = list(data["ranks"].keys())
    updated = 0
    errors = []

    for i, ticker in enumerate(tickers):
        try:
            entry = consensus_store.refresh(ticker)
            data["ranks"][ticker]["consensus"] = entry
            data["ranks"][ticker]["consensus_avg"] = entry["average"]
            updated += 1
        except PriceError as e:
            errors.append({"ticker": ticker, "error": str(e)})
        if i < len(tickers) - 1:
            time.sleep(1)

    zacks_import.save_ranks(data)
    return {"updated": updated, "total": len(tickers), "errors": errors}


@app.post("/api/zacks/{ticker}/analyze")
def analyze_ticker(ticker: str):
    try:
        return synthesis.synthesize(ticker.upper())
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/api/zacks/compare")
def compare_tickers(a: str, b: str):
    # Two independent single-ticker syntheses, neither aware of the other —
    # deliberate, see docs/plans/synthesized-stock-analysis.md.
    try:
        return {"a": synthesis.synthesize(a.upper()), "b": synthesis.synthesize(b.upper())}
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/prices/{ticker}/history")
def price_history(ticker: str, days: int = 30):
    ticker = ticker.upper()
    try:
        bars, currency = thin_listing.daily_bars(ticker, days=days)
        rate = prices.fetch_usd_to_eur_rate() if currency == "USD" else 1
    except (PriceError, AlphaVantageError) as e:
        raise HTTPException(status_code=502, detail=str(e))

    if not bars:
        raise HTTPException(status_code=404, detail=f"No price history for '{ticker}'")

    eur_prices = [{"date": p["date"], "close": p["close"] * rate} for p in bars]
    change_pct = (eur_prices[-1]["close"] - eur_prices[0]["close"]) / eur_prices[0]["close"] * 100

    return {"ticker": ticker, "prices": eur_prices, "change_pct": change_pct}


@app.get("/api/prices/{ticker}/long-history")
def long_price_history(ticker: str, cached_only: bool = False):
    """Weekly closes for the whole history, in USD (EUR, one year, for a thin US listing). cached_only answers without spending an
    Alpha Vantage call, so Analyze can show the chart for free when it was already fetched."""
    ticker = ticker.upper()
    # A US listing that barely trades: L&S's last year instead, one close per week, in EUR.
    thin = thin_listing.eur_bars(ticker)
    if thin:
        by_week = {date.fromisoformat(b["date"]).isocalendar()[:2]: b for b in thin}
        return {"ticker": ticker, "cached": True, "currency": "EUR", "prices": list(by_week.values())}
    try:
        weekly = alpha_vantage.fetch_weekly_prices(ticker, cached_only=cached_only)
    except AlphaVantageError as e:
        raise HTTPException(status_code=502, detail=str(e))
    if weekly is None:
        return {"ticker": ticker, "cached": False}
    return {"ticker": ticker, "cached": True, "currency": "USD", "prices": weekly}


@app.get("/api/opportunities-b")
def get_opportunities_b():
    """The stored shortlist, with her AI-or-not reading per ticker overlaid (see AI_BUSINESS_FILE)."""
    data = opportunities_b.load_opportunities_b()
    ai = json.loads(AI_BUSINESS_FILE.read_text()) if AI_BUSINESS_FILE.exists() else {}
    for row in data.get("list") or []:
        row["ai_business"] = ai.get(row.get("ticker"))
    return data


@app.post("/api/opportunities-b/refresh")
def refresh_opportunities_b():
    # Long-running (~10 min): one recommendation call per S&P 500 name, then
    # earnings for the shortlist. Synchronous, like the Zacks consensus refresh.
    try:
        return opportunities_b.build()
    except PriceError as e:
        raise HTTPException(status_code=502, detail=str(e))


@app.get("/api/sales-summary")
def get_sales_summary(year: Optional[str] = None):
    """What is actually owed for the year, losses netted off — see tax.py. The per-sale
    figure each row carries is the gain taxed on its own, which is not how German
    capital-gains tax works and showed tax owed in a year that was a net loss."""
    sales = load_sales_history()
    this_year = str(date.today().year)
    target = year or (tax.years(sales) or [this_year])[0]
    brokers = [h.get("broker") or tax.DEFAULT_BROKER for h in load_holdings()]
    # Dividends are this year's; a past year's summary uses the figures as entered.
    settings = tax_settings_with_dividends() if target == this_year else load_tax_settings()
    return tax.by_bank(sales, target, settings, brokers)


def load_tax_settings() -> dict:
    """Per-bank figures only the bank knows: allowance left and, where the tool's own records
    don't cover it, the share-loss pot. See tax.bank_summary()."""
    if not TAX_SETTINGS_FILE.exists():
        return {}
    return json.loads(TAX_SETTINGS_FILE.read_text())


def tax_settings_with_dividends(only_broker: Optional[str] = None, cached_only: bool = False) -> dict:
    """The stored settings, with each bank's dividends since its allowance was read attached,
    so the allowance a sale would meet is the one actually left. Only banks with an allowance
    are looked at: elsewhere a dividend cannot change the tax on a sale. See dividends.py."""
    settings = load_tax_settings()
    holdings = load_holdings()
    rate = None
    for broker, entry in settings.items():
        if only_broker and broker != only_broker:
            continue
        if not entry.get("allowance_left") or not any((h.get("broker") or tax.DEFAULT_BROKER) == broker for h in holdings):
            continue
        if rate is None:
            try:
                rate = prices.fetch_usd_to_eur_rate()
            except PriceError:
                return settings  # figures as entered; the summary still renders
        entry["dividends"] = dividends.for_bank(holdings, broker, entry.get("as_of"), rate, cached_only=cached_only)
    return settings


class BankTaxIn(BaseModel):
    allowance_left: Optional[float] = None
    # Positive number: the losses the bank holds. None = compute from this tool's records.
    share_loss_pot: Optional[float] = None
    # The bank's "other" loss pot, which can also offset share profits. None = not entered.
    other_loss_pot: Optional[float] = None
    as_of: Optional[str] = None


@app.get("/api/tax-settings")
def get_tax_settings():
    return load_tax_settings()


@app.put("/api/tax-settings/{broker}")
def put_tax_settings(broker: str, body: BankTaxIn):
    if (body.allowance_left is not None and not 0 <= body.allowance_left <= tax.ANNUAL_ALLOWANCE_EUR) or (
        body.share_loss_pot is not None and body.share_loss_pot < 0
    ) or (body.other_loss_pot is not None and body.other_loss_pot < 0):
        raise HTTPException(status_code=422, detail="Allowance must be 0–1.000 and the loss pot a positive amount.")
    settings = load_tax_settings()
    # The date dates the allowance too: dividends paid after it are taken off (dividends.py).
    # A figure read today counts from this moment, not from midnight. Otherwise today's earlier
    # sales look newer than the figure and get added on top of it (tax.bank_summary()).
    as_of = body.as_of or now_stamp()
    if as_of == date.today().isoformat():
        as_of = now_stamp()
    entry = {"allowance_left": body.allowance_left or 0.0, "as_of": as_of}
    if body.share_loss_pot is not None:
        entry["share_loss_pot"] = body.share_loss_pot
    if body.other_loss_pot:
        entry["other_loss_pot"] = body.other_loss_pot
    settings[broker] = entry
    TAX_SETTINGS_FILE.write_text(json.dumps(settings, indent=2))
    return settings


MAX_SCREEN_BYTES = 5 * 1024 * 1024


def _taken_dates(raw: Optional[str], images: dict) -> dict:
    """The day each screenshot was taken, sent by the browser from the file's date. Only plain
    dates no later than today are kept; anything else is ignored rather than refused."""
    try:
        sent = json.loads(raw) if raw else {}
    except ValueError:
        return {}
    out = {}
    for slot, day in (sent.items() if isinstance(sent, dict) else []):
        try:
            if slot in images and date.fromisoformat(day) <= date.today():
                out[slot] = day
        except (TypeError, ValueError):
            continue
    return out


@app.post("/api/screens/read")
def read_screens(
    sale: Optional[UploadFile] = File(None),
    sale_tax: Optional[UploadFile] = File(None),
    buy: Optional[UploadFile] = File(None),
    cash: Optional[UploadFile] = File(None),
    tax_overview: Optional[UploadFile] = File(None),
    taken: Optional[str] = Form(None),
):
    """Reads the dropped screens into numbers for the form. Saves nothing and keeps no image."""
    files = {"sale": sale, "sale_tax": sale_tax, "buy": buy, "cash": cash, "tax_overview": tax_overview}
    images = {}
    for slot, upload in files.items():
        if upload is None:
            continue
        if upload.content_type != "image/jpeg":
            raise HTTPException(status_code=422, detail="Screens must reach the server as JPEG images.")
        data = upload.file.read()
        if len(data) > MAX_SCREEN_BYTES:
            raise HTTPException(status_code=422, detail="That image is too large.")
        images[slot] = ("image/jpeg", base64.standard_b64encode(data).decode("ascii"))
    if not images:
        raise HTTPException(status_code=422, detail="Add at least one screen.")
    try:
        return screens.read(images, date.today().isoformat(), taken=_taken_dates(taken, images))
    except screens.ReadFailed as e:
        raise HTTPException(status_code=502, detail=str(e))


class CashIn(BaseModel):
    amount: float


def cash_now() -> dict:
    entry = json.loads(CASH_FILE.read_text()) if CASH_FILE.exists() else None
    return cash.current(entry, active_only(load_holdings()), load_sales_history())


@app.get("/api/cash")
def get_cash():
    return cash_now()


@app.put("/api/cash")
def put_cash(body: CashIn):
    if body.amount < 0:
        raise HTTPException(status_code=422, detail="The amount can't be negative.")
    CASH_FILE.write_text(json.dumps({"amount": body.amount, "as_of": now_stamp()}, indent=2))
    return cash_now()


@app.get("/api/portfolio-history")
def get_portfolio_history():
    """History points, with the days money moved in or out marked. A deposit raises the
    recorded value without a price moving, so the chart would otherwise show a step the user
    caused and read it as a gain — the same fault concentration.py guards with
    `_changed_dates()`. Overlaid at read time rather than stored, so it stays correct when a
    lot or a sale is corrected afterwards."""
    return cash_flow.overlay(load_portfolio_history(), active_only(load_holdings()), load_sales_history())


@app.get("/api/holdings-history")
def get_holdings_history():
    return load_holdings_history()


@app.put("/api/holdings/{holding_id}/thesis")
def update_holding_thesis(holding_id: str, body: ThesisIn):
    """Why this position is held, and what would show it wrong. Separate from exit_plan,
    which says what to do at the stop — this says why it is owned at all, and it is the
    thing that cannot be reconstructed from the numbers a year later."""
    holdings = load_holdings()
    holding = next((h for h in holdings if h["id"] == holding_id), None)
    if holding is None:
        raise HTTPException(status_code=404, detail="Holding not found.")
    if body.why is not None:
        holding["why"] = body.why.strip()
    if body.source_url is not None:
        holding["source_url"] = clean_source_url(body.source_url)
    save_holdings(holdings)
    return holding


@app.get("/api/breadth")
def get_breadth():
    """How many stocks are participating. Third-party public CSV, cached once a day."""
    try:
        return breadth.summary()
    except breadth.BreadthError as e:
        raise HTTPException(status_code=502, detail=str(e))


FIRST_REAL_DAY = "2026-08-04"  # 03.08 was the tool being set up: its +9% next day is holdings being entered
FRESH_START = "2026-12-01"  # her current mix: judged from here, not by the stocks she sold


@app.get("/api/market/compare")
def market_compare():
    """Her active holdings against an S&P 500 fund (the Monday email's MARKET_ISIN, EUR closes
    from Lang & Schwarz) over the last month, 3 months and since the start (2026-12-01, her
    request: "see how my holdings are doing compared with the US market"). Holdings use the
    cash-adjusted return (cash_flow.total_return_pct), so money paid in or taken out is not
    counted as a gain or a loss. Cash and old holdings are left out, like the value chart."""
    import weekly_check

    points = [p for p in load_portfolio_history() if p.get("date", "") >= FIRST_REAL_DAY]
    if len(points) < 2:
        return {"error": "Not enough recorded days yet."}
    holdings, sales = active_only(load_holdings()), load_sales_history()
    closes = ls_tc.daily_closes(weekly_check.MARKET_ISIN)
    if not closes:
        return {"error": "The S&P 500 fund's prices are unavailable right now."}
    end = points[-1]["date"]
    # Today's point carries today's price, so the fund needs today's price too, not
    # yesterday's close: two series from different moments of the day don't line up.
    fund_end = None
    if end == date.today().isoformat():
        try:
            fund_end = ls_tc.fetch_price(weekly_check.MARKET_ISIN)["price"]
        except Exception:
            fund_end = None
    if fund_end is None:
        last = weekly_check._close_on(closes, end)
        fund_end = last[1] if last else None
    if fund_end is None:
        return {"error": "The S&P 500 fund's prices are unavailable right now."}

    rows = []
    # Her fresh start (2026-12-01): the gap since 04.08 came mostly from stocks she has since
    # sold, so this row measures the mix she holds now. Its base is the last point before the
    # day, so the day's own move counts.
    before_fresh = [p for p in points if p["date"] < FRESH_START]
    if before_fresh:
        fresh_label = "Since " + ".".join(reversed(FRESH_START.split("-")))
        rows_spec = [(fresh_label, points[points.index(before_fresh[-1]):])]
    else:
        rows_spec = []
    for label, days in (("Last month", 30), ("Last 3 months", 91), (None, None)):
        if days is None:
            rows_spec.append((label, points))
        else:
            cutoff = (date.fromisoformat(end) - timedelta(days=days)).isoformat()
            before = [p for p in points if p["date"] <= cutoff]
            if before:
                rows_spec.append((label, points[points.index(before[-1]):]))
    for label, window in rows_spec:
        start = window[0]["date"]
        fund_start = weekly_check._close_on(closes, start)
        mine = cash_flow.total_return_pct(window, holdings, sales)
        if fund_start is None or mine is None:
            continue
        rows.append({"label": label, "start": start, "mine_pct": mine,
                     "market_pct": (fund_end / fund_start[1] - 1) * 100})
    return {"rows": rows, "as_of": end}


@app.get("/api/breadth/position/{ticker}")
def get_breadth_position(ticker: str, cached_only: bool = False):
    """Which side of the market figure this one stock is on. Shares alpha_vantage's per-day
    cache with the overlap check, so asking for both costs one call, not two."""
    if cached_only and not alpha_vantage.prices_cached_today(ticker.upper()) and not thin_listing.eur_bars(ticker):
        return {"cached": False}
    try:
        return breadth.stock_position(ticker)
    except AlphaVantageError as e:
        raise HTTPException(status_code=502, detail=str(e))


@app.get("/api/risk/stops/{ticker}")
def get_stop_history(ticker: str, cached_only: bool = False):
    """How often trailing stops of 10/15/20/25% would have fired recently. cached_only lets
    the pre-buy modal show it on open without spending an Alpha Vantage call."""
    try:
        return risk.stop_history(ticker.upper(), cached_only=cached_only)
    except AlphaVantageError as e:
        raise HTTPException(status_code=502, detail=str(e))


_isin_misses = {}  # ticker -> day a lookup found nothing, so a page load doesn't search again


def ls_closes_for(ticker: str, expected_eur: Optional[float] = None) -> dict:
    """Lang & Schwarz daily EUR closes for any ticker (ls_tc.daily_closes), or {}. The ISIN
    comes from a holding, else the lookup cache, else one lookup (free: Finnhub + L&S search).
    Replaced the watch list's Check button for most tickers (2026-11-24): Alpha Vantage's
    25 calls a day ran out before the button could fill the rules line.

    A looked-up ISIN is checked again against `expected_eur` (the watch item's price): the
    lookup's own price check is one moment, and AGL (agilon health) once matched Agilysys,
    whose price happened to sit within 6% that day. Holdings' ISINs are hers, so not checked."""
    ticker = ticker.strip().upper()
    isin = next((h.get("isin") for h in load_holdings() if h.get("ticker") == ticker and h.get("isin")), None)
    looked_up = not isin
    if not isin and ls_tc.LOOKUP_CACHE_FILE.exists():
        isin = (json.loads(ls_tc.LOOKUP_CACHE_FILE.read_text()).get(ticker) or {}).get("isin")
    if not isin and _isin_misses.get(ticker) != date.today().isoformat():
        try:
            isin = isin_lookup(ticker).get("isin")
        except Exception:
            isin = None
        if not isin:
            _isin_misses[ticker] = date.today().isoformat()
    closes = ls_tc.daily_closes(isin) if isin else {}
    if closes and looked_up and expected_eur:
        last = closes[max(closes)]
        if abs(last / expected_eur - 1) > 0.15:  # a day's move plus FX, far short of a wrong company
            return {}
    return closes


def holdings_closes(holdings: list) -> dict:
    """L&S closes for each holding with an ISIN, for concentration.analyze(). A holding L&S
    can't price is left out and named there as excluded."""
    out = {}
    for h in holdings:
        if h.get("isin"):
            try:
                out[h["ticker"]] = ls_tc.daily_closes(h["isin"])
            except Exception:
                pass
    return out


@app.get("/api/isin-lookup/{ticker}")
def isin_lookup(ticker: str):
    """The ISIN for a ticker, found on Lang & Schwarz and confirmed by price (see
    ls_tc.find_isin), so a purchase recorded from the trade screens is priced from L&S
    without her typing it. `isin: None` when nothing matched; the Add form then warns."""
    ticker = ticker.strip().upper()
    try:
        profile = prices._finnhub_get("stock/profile2", {"symbol": ticker}) or {}
        company = profile.get("name")
        if not company and opportunities_b.UNIVERSE_FILE.exists():
            universe = json.loads(opportunities_b.UNIVERSE_FILE.read_text()).get("constituents", {})
            company = (universe.get(ticker) or {}).get("company")
        if not company:
            return {"isin": None, "reason": "company name not found"}
        expected = prices.fetch_quote_shape(ticker)["close"] * prices.fetch_usd_to_eur_rate()
        found = ls_tc.find_isin(ticker, company, expected)
    except PriceError as e:
        return {"isin": None, "reason": str(e)}
    return found or {"isin": None, "reason": "no Lang & Schwarz share matched the price"}


@app.get("/api/risk/stop-default/{ticker}")
def get_stop_default(ticker: str):
    """The Add form's default stop: the volatility level and the width the user set for it
    (risk.STOP_BY_LEVEL). One Alpha Vantage call per new ticker per day."""
    try:
        return risk.stop_default(ticker.upper())
    except AlphaVantageError as e:
        raise HTTPException(status_code=502, detail=str(e))


@app.get("/api/insiders/{ticker}")
def get_insiders(ticker: str):
    """What insiders bought and sold over 12 months, from SEC Form 4 — see insiders.py. The
    first look at a ticker reads every filing (up to ~20 s); after that it is cached."""
    try:
        return insiders.summary(ticker)
    except insiders.InsiderError as e:
        raise HTTPException(status_code=502, detail=str(e))


@app.get("/api/concentration/compare/{ticker}")
def compare_concentration(ticker: str, cached_only: bool = False):
    """Does a candidate move with what's already held? Costs one Alpha Vantage call the
    first time a ticker is checked on a given day, so it's triggered on demand, not on load.
    cached_only returns {"cached": False} instead of spending it, so the Risk modal can show
    a Check that already ran today."""
    active = active_only(load_holdings())
    ticker = ticker.strip().upper()
    watched = next((w for w in load_watchlist() if w.get("ticker") == ticker), {})
    try:
        candidate_closes = ls_closes_for(ticker, watched.get("current_price"))
    except Exception:
        candidate_closes = {}
    try:
        return concentration.compare_candidate(
            ticker, active, load_holdings_history(), load_sales_history(),
            watchlist_history=load_watchlist_history(), cached_only=cached_only,
            closes=holdings_closes(active), candidate_closes=candidate_closes,
        )
    except AlphaVantageError as e:
        raise HTTPException(status_code=502, detail=str(e))


@app.get("/api/concentration")
def get_concentration():
    """Which holdings move together. Reads only stored history and cached closes, so it costs
    no API calls. The active holdings set the groups, weights and worst days; the old ones are
    read against them (concentration._old_holdings) so every % still means active money."""
    holdings = load_holdings()
    old = [h for h in holdings if is_old(h)]
    universe = opportunities_b.load_universe() if old else []
    return concentration.analyze(
        active_only(holdings), load_holdings_history(), load_sales_history(),
        old=old,
        company_of={h["ticker"]: company_of(h["ticker"], universe) for h in old},
        cached_closes={h["ticker"]: alpha_vantage.cached_closes(h["ticker"]) for h in old},
        closes=holdings_closes(holdings),
    )


@app.post("/api/portfolio-history/seed")
def seed_portfolio_history():
    """Reconstruct an APPROXIMATE backward curve: value current holdings using each
    ticker's daily price history (Alpha Vantage), so there's a line to look at before
    the daily recorded points accumulate. Approximate because it applies *today's*
    share counts and FX rate to past prices (ignores past buys/sells). Fills only dates
    not already recorded, so real snapshots always win."""
    holdings = active_only(load_holdings())  # the chart is active holdings only
    try:
        rate = prices.fetch_usd_to_eur_rate()
    except PriceError as e:
        raise HTTPException(status_code=502, detail=str(e))

    # non-manual holdings contribute a historical series; manual ones a flat value.
    series = {}  # ticker -> {date: close_eur}
    flat_value = 0.0
    non_manual = 0
    for h in holdings:
        if h.get("manual_price"):
            flat_value += h["shares"] * h["current_price"]
            continue
        non_manual += 1
        try:
            hist = alpha_vantage.fetch_daily_prices(h["ticker"], days=90)
        except AlphaVantageError:
            continue
        series[h["ticker"]] = {p["date"]: p["close"] * rate for p in hist}

    # Require *every* non-manual holding — a partial fetch would sum only some
    # positions and draw a misleadingly-low curve. Better to seed nothing.
    if len(series) < non_manual:
        raise HTTPException(
            status_code=502,
            detail=f"Only got history for {len(series)} of {non_manual} holdings "
                   f"(Alpha Vantage daily cap?) — try again tomorrow so the curve isn't understated.",
        )

    # only dates where every fetched ticker has a price (avoids gaps/jumps)
    common_dates = set.intersection(*[set(d) for d in series.values()])
    shares = {h["ticker"]: h["shares"] for h in holdings}
    reconstructed = []
    for d in sorted(common_dates):
        value = flat_value + sum(series[t][d] * shares[t] for t in series)
        reconstructed.append({"date": d, "value": value, "approx": True})

    existing = {p["date"] for p in load_portfolio_history()}
    points = load_portfolio_history() + [p for p in reconstructed if p["date"] not in existing]
    save_portfolio_history(points)
    return {"seeded": len([p for p in reconstructed if p["date"] not in existing]), "total_points": len(points)}


@app.get("/api/sectors")
def get_sectors():
    return sectors.load_sector_strength()


@app.post("/api/sectors/refresh")
def refresh_sectors():
    # ~2.5 min: 11 sector-ETF history pulls, throttled for Alpha Vantage's 5/min.
    return sectors.build_sector_strength()


class RevalidatingStaticFiles(StaticFiles):
    """Serve static files with `no-cache`, so the browser revalidates every load.

    Without it Chrome caches app.js heuristically and silently keeps serving an old copy
    after an edit — which on 2026-09-05 had the user reporting a bug that had already been
    fixed twice, since her browser was still running the previous script. `no-cache` is not
    `no-store`: the file is still cached, but its ETag is checked each time, so an unchanged
    file costs a 304 and nothing more. This is a local single-user tool, so that trade is
    free; it would be the wrong default on a public site."""

    def file_response(self, *args, **kwargs):
        response = super().file_response(*args, **kwargs)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/static", RevalidatingStaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
def index():
    return FileResponse(STATIC_DIR / "index.html")
