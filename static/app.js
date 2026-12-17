const API = "/api/holdings";

async function fetchHoldings() {
  const res = await fetch(API);
  return res.json();
}

// Hover tooltips for the ⓘ header icons. The tooltip is position:fixed (so the
// table's overflow container can't clip it); we place it under the icon and clamp
// it inside the viewport on each hover.
function initInfoTooltips() {
  for (const info of document.querySelectorAll(".info")) {
    const tip = info.querySelector(".tooltip");
    if (!tip || info.dataset.tipInit) continue;
    info.dataset.tipInit = "1";
    const show = () => {
      tip.style.display = "block";
      const r = info.getBoundingClientRect();
      const tw = tip.offsetWidth;
      let left = Math.min(r.left, window.innerWidth - tw - 8);
      tip.style.left = Math.max(8, left) + "px";
      tip.style.top = r.bottom + 6 + "px";
    };
    const hide = () => (tip.style.display = "none");
    info.addEventListener("mouseenter", show);
    info.addEventListener("mouseleave", hide);
    info.addEventListener("focus", show);
    info.addEventListener("blur", hide);
  }
}

const euFormat = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const euPctFormat = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

function fmt(n) {
  return euFormat.format(Number(n));
}

function fmtPct(n) {
  return euPctFormat.format(n * 100) + "%";
}

// For figures that are round by definition — a statutory allowance, not a computed amount.
// "1.000,00 EUR" reads as something that was worked out; "1.000 EUR" reads as the rule it is.
const euIntFormat = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 0 });
const euDec1 = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 });

const euSharesFormat = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 8 });
function fmtShares(n) {
  return euSharesFormat.format(Number(n));
}

// Pre-fill a numeric text input in EU form (comma decimal, no grouping) so what
// the user sees round-trips cleanly through parseEuNumber on save.
function toEuInput(n) {
  return n == null || n === "" ? "" : String(n).replace(".", ",");
}

const EXIT_PLAN_LABELS = {
  hold: "Hold / reassess",
  sell_gains_only: "Sell gains only",
  sell_all: "Sell all",
};

function dayChangeClass(pct) {
  if (pct == null) return "";
  if (pct > 0) return "price-up";
  if (pct < 0) return "price-down";
  return "";
}

function fmtDayChangePct(pct) {
  return pct == null ? "—" : fmtPct(pct);
}

function consensusLabel(avg) {
  if (avg == null) return "No data";
  if (avg <= 1.5) return "Strong Buy";
  if (avg <= 2.5) return "Buy";
  if (avg <= 3.5) return "Hold";
  if (avg <= 4.5) return "Sell";
  return "Strong Sell";
}

let lastHoldings = [];
let zacksRanks = {};
let weeklyTableWeeksShown = 10;

// A blank consensus has two very different causes, and the dash alone conflates them:
// nobody ever covered this ticker, or the analysts who did stopped years ago. The second
// case is the dangerous one — FET's "3,75" was dated 2022 and read as a current verdict on
// a stock that had since risen 209% — so the backend withholds the number and the cell
// says so on hover rather than looking like an ordinary uncovered name.
function staleConsensusTitle(h) {
  const period = (h.consensus || {}).period;
  return h.consensus_stale
    ? ` title="Analyst coverage stopped ${period || "years ago"} — too old to show as current."`
    : "";
}

function zacksCell(h) {
  const entry = zacksRanks[h.ticker];
  const rankPart =
    entry == null ? "—" : entry.rank === 1 ? `<span class="zacks-rank-1">1</span>` : String(entry.rank);
  const avgPart = h.consensus_avg != null ? h.consensus_avg.toFixed(2) : h.consensus_stale ? "stale" : "—";
  return `${rankPart} / <span${staleConsensusTitle(h)}>${avgPart}</span>`;
}

async function loadZacksStatus() {
  const res = await fetch("/api/zacks");
  const data = await res.json();
  zacksRanks = data.ranks || {};
  const statusEl = document.getElementById("zacks-status");
  if (data.last_imported_at) {
    const d = new Date(data.last_imported_at);
    const dateStr = d.toLocaleDateString("de-DE");
    const timeStr = d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    statusEl.textContent = `Zacks: ${Object.keys(zacksRanks).length} tickers, last import ${dateStr} ${timeStr} (${data.last_source_file})`;
  } else {
    statusEl.textContent = "Zacks: no data imported yet";
  }
  renderOpportunities();
}

let oppSortField = "ticker";
let oppSortDir = 1;

function oppSortBy(field) {
  if (oppSortField === field) {
    oppSortDir *= -1;
  } else {
    oppSortField = field;
    oppSortDir = 1;
  }
  renderOpportunities();
}

function oppFmt(v) {
  return v == null ? "—" : fmt(v);
}

function oppFmtPctRaw(v) {
  return v == null ? "—" : euPctFormat.format(v) + "%";
}

// EU date from a plain ISO day string. Split rather than new Date(...) on purpose: an
// ISO date parses as UTC midnight, and every timezone conversion in this file has been a
// bug at some point (see isoWeekStart, and the since-added figure). No timezone is
// involved in "which day is this", so none should be introduced.
function fmtDate(iso) {
  if (!iso) return "—";
  const [y, m, d] = String(iso).slice(0, 10).split("-");
  return y && m && d ? `${d}.${m}.${y}` : "—";
}

function coloredPct(v) {
  if (v == null) return "—";
  const cls = v > 0 ? "price-up" : v < 0 ? "price-down" : "";
  return `<span class="${cls}">${oppFmtPctRaw(v)}</span>`;
}

function renderOpportunities() {
  const rows = Object.entries(zacksRanks)
    .filter(([, entry]) => entry.rank === 1)
    .map(([ticker, entry]) => ({ ticker, ...entry }));

  rows.sort((a, b) => {
    let av = a[oppSortField];
    let bv = b[oppSortField];
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    if (typeof av === "string") {
      av = av.toLowerCase();
      bv = bv.toLowerCase();
    }
    if (av < bv) return -1 * oppSortDir;
    if (av > bv) return 1 * oppSortDir;
    return 0;
  });

  for (const field of ["ticker", "company", "price", "price_move_1w", "price_move_4w", "eps_est_change_4w", "consensus_avg"]) {
    const el = document.getElementById(`opp-arrow-${field}`);
    if (!el) continue;
    el.textContent = field === oppSortField ? (oppSortDir === 1 ? "▲" : "▼") : "";
  }

  const body = document.getElementById("opportunities-body");
  const emptyMsg = document.getElementById("opp-empty-msg");
  body.innerHTML = "";
  emptyMsg.style.display = rows.length === 0 ? "block" : "none";

  for (const r of rows) {
    const tr = document.createElement("tr");
    const consensusText = r.consensus_avg != null ? `${r.consensus_avg.toFixed(2)} (${consensusLabel(r.consensus_avg)})` : "—";
    tr.innerHTML = `
      <td><span class="ticker-name" onclick="showConsensusByTicker('${r.ticker}')">${r.ticker}</span></td>
      <td>${r.company || "—"}</td>
      <td>${r.industry || "—"}</td>
      <td>${oppFmt(r.price)}</td>
      <td class="${r.price_move_1w > 0 ? "price-up" : r.price_move_1w < 0 ? "price-down" : ""}">${oppFmtPctRaw(r.price_move_1w)}</td>
      <td class="${r.price_move_4w > 0 ? "price-up" : r.price_move_4w < 0 ? "price-down" : ""}">${oppFmtPctRaw(r.price_move_4w)}</td>
      <td>${oppFmtPctRaw(r.eps_est_change_4w)}</td>
      <td>${r.vgm_score || "—"}</td>
      <td>${consensusText}</td>
      <td><button class="secondary" onclick="analyzeTicker('${r.ticker}')">Analyze</button></td>
    `;
    body.appendChild(tr);
  }
}

async function refreshOppConsensus() {
  const btn = document.getElementById("opp-consensus-btn");
  btn.disabled = true;
  btn.textContent = "Refreshing consensus… this takes a few minutes";
  try {
    const res = await fetch("/api/zacks/refresh-consensus", { method: "POST" });
    const result = await res.json();
    await loadZacksStatus();
    alert(`Consensus updated for ${result.updated} of ${result.total} tickers (${result.errors.length} failed to fetch).`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh consensus (~4 min)";
  }
}

async function uploadZacksFile(file) {
  if (!file) return;
  const btn = document.getElementById("zacks-import-btn");
  btn.disabled = true;
  btn.textContent = "Importing…";
  try {
    const formData = new FormData();
    formData.append("file", file);
    const res = await fetch("/api/zacks/upload", { method: "POST", body: formData });
    if (!res.ok) {
      const err = await res.json();
      alert(err.detail || "Failed to import Zacks CSV.");
      return;
    }
    const result = await res.json();
    await loadZacksStatus();
    await render();
    alert(
      `Imported ${result.imported_count} tickers from ${result.source_file}.\n` +
        `${result.added_count} new, ${result.removed_count} dropped off the list. ` +
        `Consensus data is kept for tickers that stayed.`
    );
  } finally {
    btn.disabled = false;
    btn.textContent = "Import Zacks CSV";
    document.getElementById("zacks-file-input").value = "";
  }
}

function buildPriceChartSVG(priceHistory, changePct) {
  const closes = priceHistory.map((p) => p.close);
  const min = Math.min(...closes);
  const max = Math.max(...closes);
  const range = max - min || 1;
  const w = 400;
  const h = 100;
  const stepX = closes.length > 1 ? w / (closes.length - 1) : 0;
  const points = closes.map((c, i) => {
    const x = i * stepX;
    const y = h - ((c - min) / range) * h;
    return [x, y];
  });
  const isUp = changePct >= 0;
  const color = isUp ? "var(--green)" : "var(--rust)";
  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"} ${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L ${w} ${h} L 0 ${h} Z`;

  return `
    <svg viewBox="0 0 ${w} ${h}" class="price-chart-svg" preserveAspectRatio="none">
      <path d="${areaPath}" fill="${color}" opacity="0.15" stroke="none"></path>
      <path d="${linePath}" fill="none" stroke="${color}" stroke-width="2"></path>
    </svg>
  `;
}

async function loadPriceChart(containerId, ticker) {
  const container = document.getElementById(containerId);
  try {
    const res = await fetch(`/api/prices/${ticker}/history?days=30`);
    if (!res.ok) {
      const err = await res.json();
      container.innerHTML = `<p class="empty">${err.detail || "Chart unavailable."}</p>`;
      return;
    }
    const result = await res.json();
    const latest = result.prices[result.prices.length - 1].close;
    const changeClass = result.change_pct >= 0 ? "price-up" : "price-down";
    container.innerHTML = `
      <div class="price-chart-header">
        <strong>${fmt(latest)}</strong>
        <span class="${changeClass}">${result.change_pct >= 0 ? "+" : ""}${oppFmtPctRaw(result.change_pct)}</span>
        <span class="subtitle">past ${result.prices.length} trading days</span>
      </div>
      ${buildPriceChartSVG(result.prices, result.change_pct)}
    `;
  } catch (e) {
    container.innerHTML = `<p class="empty">Chart unavailable: ${e}</p>`;
  }
}

// The market's breadth figure is no longer shown (2026-12-01, her call: "just knowing how the
// market is doing I get from scanning the web headlines"; The market tab now compares her
// stocks with an S&P 500 fund instead). It is still loaded because the pre-buy Check uses it
// as the denominator when placing one stock above or below its 50-day average.
let lastBreadth = null;

async function loadBreadth() {
  try {
    const res = await fetch("/api/breadth");
    if (res.ok) lastBreadth = await res.json();
  } catch (e) {
    // the pre-buy Check simply leaves out the market share when this is missing
  }
}

async function loadMarketCompare() {
  const container = document.getElementById("market-compare");
  if (!container) return;
  try {
    const res = await fetch("/api/market/compare");
    const c = await res.json();
    if (!res.ok || c.error) throw new Error(c.error || c.detail || "unavailable");
    const day = (iso) => iso.split("-").reverse().join(".");
    // "-0,0%" on a near-flat day reads like a fault; show it as 0,0%.
    const pct = (v) => fmtPct(Math.abs(v) < 0.05 ? 0 : v / 100);
    const rows = c.rows
      .map(
        (r) => `<tr><td>${r.label || `Since ${day(r.start)}`}</td>
          <td>${pct(r.mine_pct)}</td>
          <td>${pct(r.market_pct)}</td></tr>`
      )
      .join("");
    container.innerHTML = `
      <table class="mini-table">
        <thead><tr><th></th><th>Your stocks</th><th>S&amp;P 500 fund</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="subtitle">Since 01.12.2026 measures the stocks you hold now; the longer rows include the ones you have sold. Your active holdings only (no cash, no old holdings). Money you put in or took out is left out, so this is how the stocks themselves did. The fund is iShares Core S&amp;P 500, in euros.</p>`;
  } catch (e) {
    container.innerHTML = `<p class="empty">Comparison unavailable: ${e.message || e}</p>`;
  }
}

async function loadConcentration() {
  const container = document.getElementById("concentration");
  if (!container) return;
  try {
    const res = await fetch("/api/concentration");
    renderConcentration(await res.json());
  } catch (e) {
    container.innerHTML = `<p class="empty">Unavailable: ${e}</p>`;
  }
}

let lastConcentration = null;

function renderConcentration(c) {
  lastConcentration = c;
  const container = document.getElementById("concentration");
  if (!c || c.error) {
    container.innerHTML = `<p class="empty">${c && c.error ? c.error : "No data yet."}</p>`;
    return;
  }
  const parts = [];

  // Every member of a group moves with every other one (concentration._group, since
  // 02.12.2026), so the old "this is a chain" warning can no longer apply and is gone.
  for (const g of c.groups) {
    parts.push(`
      <div class="tensions">
        <strong>${g.tickers.join(" · ")} — ${fmtPct(g.weight_pct / 100)} of the portfolio</strong>
        <p>Each of these moves with each of the others (weakest pair ${fmt(
          g.min_correlation
        )}). A piece of news that moves one is likely to move the rest, so they behave more like one position of ${fmtPct(
          g.weight_pct / 100
        )} than ${g.tickers.length} separate ones.</p>
      </div>`);
  }

  const dd = c.down_days;
  const old = c.old;
  const ddRow = (label, r) =>
    `<tr><td>${label}</td><td>${coloredPct(r.avg_return_pct)}</td><td class="subtitle">fell on ${r.fell_on} of ${r.of_days}</td></tr>`;
  if (dd) {
    // Old holdings sit in the same table, on the same days: the question for them ("is my
    // security a cushion?") is the same question asked of everything else here.
    const oldRows = old
      ? [
          old.down_days
            ? `<tr class="mini-table-divider"><td colspan="3"><strong>Old holdings</strong> — together ${coloredPct(
                old.down_days.avg_return_pct
              )}, fell on ${old.down_days.fell_on} of ${old.down_days.of_days}</td></tr>`
            : "",
          ...old.companies.filter((o) => o.down_days).map((o) => ddRow(escapeHtml(companyShort(o.company)), o.down_days)),
        ].join("")
      : "";
    const w = dd.worst_day;
    const what = dd.bloc ? "bloc" : "portfolio";
    const worstLine = w
      ? `<p>Worst ${what} day so far: <strong>${fmtDate(w.date)}</strong>, ${what} ${coloredPct(w.reference_pct)}${
          old && old.worst_day_pct != null ? `, old holdings ${coloredPct(old.worst_day_pct)}` : ""
        }. When a big fall comes, it will show here.</p>`
      : "";
    parts.push(`
      <p><strong>On the ${dd.days_used} days ${
        dd.bloc ? `your biggest bloc (${dd.bloc.join(" · ")}) fell most` : "your portfolio fell most"
      }</strong> (it averaged ${fmtPct(
      dd.reference_avg_pct / 100
    )} on those days) — day-to-day independence matters least exactly when things fall together, so this is the harder test:</p>
      <table class="mini-table"><tbody>${dd.holdings.map((r) => ddRow(r.ticker, r)).join("")}${oldRows}</tbody></table>
      ${worstLine}`);
  }

  if (c.independent.length) {
    parts.push(
      // "Not in a group", not "moving on their own": since groups need every pair to agree,
      // a holding outside one can still move with a single other holding (WDC with APH).
      `<p><strong>Not in a group:</strong> ${c.independent
        .map((s) => `${s.ticker} (${fmtPct(s.weight_pct / 100)})`)
        .join(" · ")}</p>`
    );
    // A holding that missed the bar by a hundredth or two is not really on its own, and
    // saying so matters more than the tidiness of the list it is in: two names at 0,48 are
    // closer to one bet than to two.
    const near = c.independent.filter((s) => s.closest);
    const shown = new Set();
    const grouped = new Set(c.groups.flatMap((g) => g.tickers));
    for (const s of near) {
      const key = [s.ticker, s.closest].sort().join("-");
      if (shown.has(key)) continue;
      shown.add(key);
      // Above the line with a group member, but not with all of them, so it stays outside.
      if (s.closest_correlation >= c.threshold && grouped.has(s.closest)) {
        parts.push(
          `<p class="subtitle">${s.ticker} moves with ${s.closest} (${fmt(
            s.closest_correlation
          )}), but not with the rest of its group, so it is not counted in it.</p>`
        );
        continue;
      }
      parts.push(
        `<p class="subtitle">${s.ticker} and ${s.closest} nearly move together (${fmt(
          s.closest_correlation
        )}, just under the ${fmt(c.threshold)} line) — closer to one position of ${fmtPct(
          s.closest_weight_pct / 100
        )} than to two separate ones.</p>`
      );
    }
  }
  if (old && old.companies.length) {
    // Same bar as the groups above: an old company "moves with" a holding only if it clears
    // the line the active holdings had to clear, and "nearly" within the same NEAR_MISS.
    // Grouped by verdict, so three companies on their own read as one sentence, not three.
    // "Moves against" is said only of the largest bloc: leaning away from a 4% holding is a
    // fact, leaning away from the AI bloc is what makes a cushion.
    const bloc = new Set((c.groups[0] && c.groups[0].tickers) || []);
    const list = (names) => (names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]);
    const own = [];
    const linked = [];
    for (const o of old.companies) {
      const top = o.closest;
      const name = `<strong>${escapeHtml(companyShort(o.company))}</strong>`;
      if (top && top.correlation >= c.threshold) linked.push(`${name} moves with ${top.ticker} (${fmt(top.correlation)})`);
      else if (top && top.correlation >= c.threshold - 0.1) linked.push(`${name} nearly moves with ${top.ticker} (${fmt(top.correlation)})`);
      else own.push(name);
      const against = o.against.filter((p) => bloc.has(p.ticker));
      if (against.length)
        linked.push(`${name} tends to move against ${against.map((p) => `${p.ticker} (${fmt(p.correlation)})`).join(" · ")}`);
    }
    const sentences = [];
    if (own.length) sentences.push(`${list(own)} ${own.length > 1 ? "move on their own" : "moves on its own"}`);
    sentences.push(...linked);
    parts.push(`<p><strong>Old holdings:</strong> ${sentences.join(" · ")}.</p>`);
  }
  const notYet = [
    ...c.excluded.map((e) => `${e.ticker} — ${e.reason}`),
    ...((old && old.excluded) || []).map((e) => `${escapeHtml(companyShort(e.company))} — ${e.reason}`),
  ];
  const fromCloses = c.source === "closes";
  if (notYet.length) {
    parts.push(
      fromCloses
        ? `<p class="subtitle">Not included: ${notYet.join(" · ")}.</p>`
        : `<p class="subtitle">Not included yet: ${notYet.join(" · ")}. They join on their own once enough days are recorded. Days when you bought or sold are skipped, because the recorded value changes then without the price moving.</p>`
    );
  }
  parts.push(
    `<p class="subtitle">Based on ${c.returns} ${fromCloses ? "trading days of closing prices" : "days of recorded values"} (${fmtDate(c.from_date)} to ${fmtDate(
      c.to_date
    )}).${
      c.window_trimmed
        ? ` Only the last ${c.window_days} days count, so older behaviour drops off and this describes now.`
        : ""
    } That is a short run, so treat single pairs as tentative; a group is more trustworthy when several holdings agree.${
      old && old.used_cached_prices
        ? " Old holdings have been recorded only since 01.10, so earlier days use cached US prices in dollars — a little currency movement is mixed in."
        : ""
    }</p>`
  );
  container.innerHTML = parts.join("");
}

async function loadPortfolioChart() {
  const container = document.getElementById("portfolio-chart");
  if (!container) return;
  try {
    const res = await fetch("/api/portfolio-history");
    renderPortfolioChart(await res.json());
  } catch (e) {
    container.innerHTML = `<p class="empty">Chart unavailable: ${e}</p>`;
  }
}

function renderPortfolioChart(points) {
  const container = document.getElementById("portfolio-chart");
  if (!points || points.length === 0) {
    container.innerHTML = `<p class="empty">No history yet. Click "Load past ~3 months" for an approximate line — and it records a real point each day you refresh.</p>`;
    return;
  }
  if (points.length === 1) {
    container.innerHTML = `<p class="empty">One point so far: ${fmt(points[0].value)} on ${points[0].date}. The line grows each day you refresh — or "Load past ~3 months" to seed an approximate history now.</p>`;
    return;
  }
  const values = points.map((p) => p.value);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const range = max - min || 1;
  const w = 600;
  const h = 140;
  const stepX = w / (points.length - 1);
  const coords = values.map((v, i) => [i * stepX, h - ((v - min) / range) * h]);
  const first = values[0];
  const last = values[values.length - 1];
  // (last - first) / first counts every deposit as a gain. Chain the daily moves with each
  // day's money movement removed instead — on this portfolio the difference was 10,8% shown
  // against 5,9% earned, so nearly half the "gain" was cash the user paid in.
  let growth = 1;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1].value;
    if (!prev || !points[i].value) continue;
    growth *= (points[i].value - (points[i].cash_flow || 0)) / prev;
  }
  const changePct = (growth - 1) * 100;
  const up = changePct >= 0;
  const color = up ? "var(--green)" : "var(--rust)";
  const linePath = coords.map((p, i) => `${i === 0 ? "M" : "L"} ${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L ${w} ${h} L 0 ${h} Z`;
  const anyApprox = points.some((p) => p.approx);

  // Days money moved get a marker on the line. The step is real in euros but is not
  // performance, and the line cannot tell the difference on its own.
  const moves = points
    .map((p, i) => ({ ...p, i }))
    .filter((p) => p.cash_flow != null);
  // A dashed vertical line only: the svg is drawn with preserveAspectRatio="none", so x and
  // y scale differently and any round or angled marker comes out squashed. A vertical line
  // is the one shape that survives that, and the table underneath carries the direction.
  const marks = moves
    .map((p) => {
      const x = (p.i * stepX).toFixed(1);
      return `<line x1="${x}" y1="0" x2="${x}" y2="${h}" stroke="var(--text)" stroke-width="1" stroke-dasharray="3 3" opacity="0.4"></line>`;
    })
    .join("");

  // "sold X · bought Y", not the net. The net is what distorts the line, but naming it
  // "sold 2.088" on a day EUR 4.588 of FIX was sold and EUR 2.500 of TSM bought would be a
  // wrong number against a real record. What she did is the gross pair; what the chart got
  // wrong is the difference between them.
  const moveList = moves.length
    ? `<p class="subtitle"><strong>Money you moved</strong> — what you bought and sold on those days:</p>
       <table class="mini-table"><tbody>${moves
         .map((p) => {
           const did = [];
           if (p.cash_sold >= 1) did.push(`sold ${fmt(p.cash_sold)} EUR`);
           if (p.cash_bought >= 1) did.push(`bought ${fmt(p.cash_bought)} EUR`);
           return `<tr><td>${fmtDate(p.date)}</td><td>${did.join(" · ")}</td><td class="subtitle">${
             p.real_change_pct == null
               ? ""
               : `that day was really ${coloredPct(p.real_change_pct)}`
           }</td></tr>`;
         })
         .join("")}</tbody></table>`
    : "";

  // Running cash-adjusted growth from the first point to each one, so hovering reads the
  // same kind of number as the headline rather than a raw value difference.
  const cumulative = [0];
  let running = 1;
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1].value;
    if (prev && points[i].value) {
      running *= (points[i].value - (points[i].cash_flow || 0)) / prev;
    }
    cumulative.push((running - 1) * 100);
  }

  // One bar per day, on a zero line: the line above shows where the money got to, this shows
  // how it got there. Same cash-adjusted numbers as the hover, so a day money moved is not a
  // fake spike. Scaled to the largest single day, since a fixed scale would flatten a quiet
  // stretch into nothing and clip a shock.
  const daily = cumulative.map((c, i) => (i === 0 ? null : c - cumulative[i - 1]));
  const sizes = daily.filter((d) => d != null).map(Math.abs).sort((a, b) => a - b);
  const biggest = sizes.length ? sizes[sizes.length - 1] : 0;
  // Scaled to the 90th percentile, not the maximum. The first recorded day here is +9,0%,
  // which is the tool being set up rather than a market move, and scaling to it squashed
  // every ordinary day into a stub. Anything above the line still draws full height, so the
  // outlier is visibly the biggest — it just stops deciding how the rest are drawn.
  const scale = Math.max(sizes[Math.floor(sizes.length * 0.9)] || 0, 0.5);
  const barH = 34;
  const mid = barH / 2;
  const barW = Math.max(1.5, stepX * 0.55);
  const bars = daily
    .map((d, i) => {
      if (d == null) return "";
      const height = Math.max(1, Math.min(1, Math.abs(d) / scale) * (mid - 2));
      const y = d >= 0 ? mid - height : mid;
      return `<rect x="${(i * stepX - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(
        1
      )}" height="${height.toFixed(1)}" fill="${d >= 0 ? "var(--green)" : "var(--rust)"}" opacity="0.8"></rect>`;
    })
    .join("");

  container.innerHTML = `
    <div class="price-chart-header">
      <strong>${fmt(last)} EUR</strong>
      <span class="${up ? "price-up" : "price-down"}">${changePct >= 0 ? "+" : ""}${euPctFormat.format(changePct)}%</span>
      <span class="subtitle">${points[0].date} → ${points[points.length - 1].date}${anyApprox ? " · early points are approximate" : ""}</span>
    </div>
    <p class="chart-readout subtitle" id="portfolio-readout">&nbsp;</p>
    <svg viewBox="0 0 ${w} ${h}" class="price-chart-svg" preserveAspectRatio="none">
      <path d="${areaPath}" fill="${color}" opacity="0.15" stroke="none"></path>
      <path d="${linePath}" fill="none" stroke="${color}" stroke-width="2"></path>
      ${marks}
      <line id="portfolio-cursor" x1="0" y1="0" x2="0" y2="${h}" stroke="var(--text)" stroke-width="1" opacity="0"></line>
    </svg>
    <svg viewBox="0 0 ${w} ${barH}" class="price-chart-bars" preserveAspectRatio="none">
      <line x1="0" y1="${mid}" x2="${w}" y2="${mid}" stroke="var(--border)" stroke-width="1"></line>
      ${bars}
      <line id="portfolio-cursor-bars" x1="0" y1="0" x2="0" y2="${barH}" stroke="var(--text)" stroke-width="1" opacity="0"></line>
    </svg>
    <p class="subtitle">Each bar is one day, biggest ${fmtPct(biggest / 100)}.</p>
    <p class="subtitle">The percentage is what your stocks earned. Buying or selling changes the total without any price moving, so those days do not count towards it.</p>
    ${moveList}`;

  // Hover readout. The svg is stretched with preserveAspectRatio="none", so the cursor is
  // mapped through the element's real pixel width rather than the viewBox — reading x from
  // the viewBox would drift wider the further right you moved.
  const readout = container.querySelector("#portfolio-readout");
  const cursors = [
    container.querySelector("#portfolio-cursor"),
    container.querySelector("#portfolio-cursor-bars"),
  ].filter(Boolean);
  const idle = "&nbsp;";

  // Both charts drive the same readout and both guide lines, so the line and the bars stay
  // pinned to the same day whichever one the cursor is over.
  for (const svg of container.querySelectorAll(".price-chart-svg, .price-chart-bars")) {
    svg.addEventListener("mousemove", (ev) => {
      const box = svg.getBoundingClientRect();
      if (!box.width) return;
      const share = (ev.clientX - box.left) / box.width;
      const i = Math.max(0, Math.min(points.length - 1, Math.round(share * (points.length - 1))));
      const p = points[i];
      const day = daily[i];
      const moved =
        p.cash_flow != null
          ? ` · <span class="price-down">you ${p.cash_flow > 0 ? "bought" : "sold"} that day</span>`
          : "";
      readout.innerHTML = `${fmtDate(p.date)} · <strong>${fmt(p.value)} EUR</strong> · ${coloredPct(
        cumulative[i]
      )} since ${fmtDate(points[0].date)}${day == null ? "" : ` · ${coloredPct(day)} that day`}${moved}`;
      for (const c of cursors) {
        c.setAttribute("x1", (i * stepX).toFixed(1));
        c.setAttribute("x2", (i * stepX).toFixed(1));
        c.setAttribute("opacity", "0.5");
      }
    });

    svg.addEventListener("mouseleave", () => {
      readout.innerHTML = idle;
      for (const c of cursors) c.setAttribute("opacity", "0");
    });
  }
}

function isoWeekStart(dateStr) {
  const d = new Date(dateStr + "T00:00:00");
  const day = (d.getDay() + 6) % 7; // Mon=0 .. Sun=6
  d.setDate(d.getDate() - day);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

function aggregateWeekly(points) {
  // Keeps the latest-dated point within each week (Mon-start) as that week's value.
  const byWeek = new Map();
  for (const p of points) {
    const week = isoWeekStart(p.date);
    const existing = byWeek.get(week);
    if (!existing || p.date > existing.date) byWeek.set(week, p);
  }
  return byWeek;
}

async function loadWeeklyTable() {
  const container = document.getElementById("weekly-table-container");
  if (!container) return;
  try {
    const [totalRes, perStockRes, salesRes] = await Promise.all([
      fetch("/api/portfolio-history"),
      fetch("/api/holdings-history"),
      fetch("/api/sales-history"),
    ]);
    renderWeeklyTable(await totalRes.json(), await perStockRes.json(), await salesRes.json());
  } catch (e) {
    container.innerHTML = `<p class="empty">Weekly table unavailable: ${e}</p>`;
  }
}

function weeklyChangeClass(current, previous) {
  if (!current || !previous) return "";
  if (current.value > previous.value) return "price-up";
  if (current.value < previous.value) return "price-down";
  return "";
}

function weekRangeLabel(weekStartStr) {
  const start = new Date(weekStartStr + "T00:00:00");
  const end = new Date(start);
  end.setDate(end.getDate() + 6);
  const opts = { day: "2-digit", month: "2-digit" };
  return `${start.toLocaleDateString("de-DE", opts)} – ${end.toLocaleDateString("de-DE", opts)}`;
}

// A stock's weekly value also moves when shares are bought or sold, and a month later nobody
// remembers that the big red week was a sale (WDC, 05.10.2026: a third sold, and the cell read
// as a crash). So each week with a trade carries a marker, details on hover, and loses its
// green/red, which would be reporting the trade as a price move. Built from records the tool
// already keeps: current lots and `lots_sold` (purchases, summed per day so a lot that was
// later partly sold still counts in full), and the sales themselves.
function tradesByTickerWeek(holdings, sales) {
  const out = {};
  const entry = (ticker, week) => {
    out[ticker] = out[ticker] || {};
    return (out[ticker][week] = out[ticker][week] || { bought: {}, sold: [] });
  };
  const addBuy = (ticker, lot) => {
    const date = (lot.purchase_date || "").slice(0, 10);
    if (!date) return;
    const bought = entry(ticker, isoWeekStart(date)).bought;
    const day = (bought[date] = bought[date] || { shares: 0, eur: 0 });
    day.shares += lot.shares || 0;
    day.eur += (lot.shares || 0) * (lot.cost_basis || 0);
  };
  for (const h of holdings || []) for (const lot of h.lots || []) addBuy(h.ticker, lot);
  for (const s of sales || []) {
    for (const lot of s.lots_sold || []) addBuy(s.ticker, lot);
    const date = (s.sell_datetime || s.sell_date || "").slice(0, 10);
    if (date) entry(s.ticker, isoWeekStart(date)).sold.push({ date, shares: s.shares_sold, eur: s.total_sum });
  }
  return out;
}

function tradeMarker(t) {
  if (!t) return "";
  const lines = [];
  for (const s of t.sold) {
    lines.push(`Sold ${fmt(s.shares)} shares for ${fmt(s.eur)} EUR on ${fmtDate(s.date)}.`);
  }
  for (const [date, b] of Object.entries(t.bought).sort()) {
    lines.push(`Bought ${fmt(b.shares)} shares for ${fmt(b.eur)} EUR on ${fmtDate(date)}.`);
  }
  if (!lines.length) return "";
  lines.push("The change in this week's value is partly the trade, not the price.");
  const label = [t.sold.length ? "↓ sold" : "", Object.keys(t.bought).length ? "+ bought" : ""].filter(Boolean).join(" ");
  return ` <span class="trade-mark" title="${escapeHtml(lines.join("\n"))}">${label}</span>`;
}

function renderWeeklyTable(totalPoints, perStockPoints, sales) {
  const container = document.getElementById("weekly-table-container");
  if (!totalPoints || totalPoints.length === 0) {
    container.innerHTML = `<p class="empty">No history yet — builds up as you refresh each day.</p>`;
    return;
  }

  const totalByWeek = aggregateWeekly(totalPoints);
  const tickers = [...new Set(activeHoldings().map((h) => h.ticker))];
  const perTickerByWeek = {};
  for (const t of tickers) {
    perTickerByWeek[t] = aggregateWeekly(perStockPoints.filter((p) => p.ticker === t));
  }

  const trades = tradesByTickerWeek(activeHoldings(), sales);

  const allWeeks = [...totalByWeek.keys()].sort().reverse();
  const weeks = allWeeks.slice(0, weeklyTableWeeksShown);

  let html = `<div class="table-scroll"><table class="weekly-table"><thead><tr><th>Week (Mon–Sun)</th><th>Total</th>`;
  for (const t of tickers) html += `<th>${t}</th>`;
  html += `</tr></thead><tbody>`;

  for (let i = 0; i < weeks.length; i++) {
    const w = weeks[i];
    const isLatest = i === 0;
    const prevWeek = allWeeks[i + 1];
    const totalP = totalByWeek.get(w);
    const totalClass = isLatest ? weeklyChangeClass(totalP, prevWeek && totalByWeek.get(prevWeek)) : "";
    html += `<tr><td>${weekRangeLabel(w)}</td><td class="${totalClass}"><strong>${totalP ? fmt(totalP.value) : "–"}</strong></td>`;
    for (const t of tickers) {
      const p = perTickerByWeek[t].get(w);
      const marker = p ? tradeMarker((trades[t] || {})[w]) : "";
      const cellClass = isLatest && !marker ? weeklyChangeClass(p, prevWeek && perTickerByWeek[t].get(prevWeek)) : "";
      html += `<td class="${cellClass}">${p ? fmt(p.value) : "–"}${marker}</td>`;
    }
    html += `</tr>`;
  }

  html += `</tbody></table></div>`;
  if (allWeeks.length > weeklyTableWeeksShown) {
    html += `<button class="secondary" onclick="showMoreWeeklyRows()">Show more weeks</button>`;
  }
  html += `<p class="subtitle">Per-stock history started 2026-08-15 — older weeks fill in with "–" until enough days accumulate.</p>`;
  container.innerHTML = html;
}

function showMoreWeeklyRows() {
  weeklyTableWeeksShown += 10;
  loadWeeklyTable();
}

async function seedPortfolioHistory() {
  if (!confirm("Estimate your portfolio's value over the past ~3 months from each holding's price history? It uses ~10 of your 25 daily Alpha Vantage calls and is approximate (based on your current holdings, ignoring past buys/sells).")) return;
  const btn = document.getElementById("seed-portfolio-btn");
  btn.disabled = true;
  btn.textContent = "Loading…";
  try {
    const res = await fetch("/api/portfolio-history/seed", { method: "POST" });
    if (!res.ok) {
      alert((await res.json()).detail || "Failed to load history.");
      return;
    }
    const data = await res.json();
    await loadPortfolioChart();
    await loadConcentration();
    await loadBreadth();
    await loadMarketCompare();
    alert(`Added ${data.seeded} approximate past points.`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Load past ~3 months (approx)";
  }
}

function renderConsensusModal(ticker, consensus, noDataHint) {
  const modal = document.getElementById("consensus-modal");
  const body = document.getElementById("consensus-modal-body");
  document.getElementById("consensus-modal-title").textContent = ticker;

  const consensusSection = consensus
    ? `
      <p class="total-line">Average rating: <strong>${fmt(consensus.average)}</strong> (${consensusLabel(consensus.average)})</p>
      <p class="subtitle">On a scale from 1 (strong buy) to 5 (strong sell). Ratings as of ${fmtDate(consensus.period)}.</p>
      <table class="consensus-table">
        <tr><td>Strong buy</td><td>${consensus.strong_buy}</td></tr>
        <tr><td>Buy</td><td>${consensus.buy}</td></tr>
        <tr><td>Hold</td><td>${consensus.hold}</td></tr>
        <tr><td>Sell</td><td>${consensus.sell}</td></tr>
        <tr><td>Strong sell</td><td>${consensus.strong_sell}</td></tr>
      </table>
    `
    : `<p class="empty">${noDataHint}</p>`;

  body.innerHTML = `
    <div id="price-chart-container"><p class="empty">Loading chart…</p></div>
    ${consensusSection}
    <p><button onclick="closeConsensusModal(); analyzeTicker('${escapeHtml(ticker)}')">Full analysis</button>
    <span class="subtitle">signals, insiders and a written summary; takes a few seconds</span></p>
  `;
  modal.style.display = "flex";
  loadPriceChart("price-chart-container", ticker);
}

function showConsensus(id) {
  const h = lastHoldings.find((x) => x.id === id);
  renderConsensusModal(
    h ? h.ticker : "",
    h ? h.consensus : null,
    "No analyst consensus data yet — click Refresh all prices first."
  );
}

// Since purchase: today's price against the buy-in. No colour: Today % is the table's only
// green/red figure (see the colour rule in CLAUDE.md), and the Total cell already colours the gain.
function sincePurchaseText(h) {
  return h.since_purchase_pct == null ? "—" : `${h.since_purchase_pct > 0 ? "+" : ""}${fmtPct(h.since_purchase_pct)}`;
}

function showConsensusByTicker(ticker) {
  const entry = zacksRanks[ticker];
  renderConsensusModal(
    ticker,
    entry ? entry.consensus : null,
    "No analyst consensus data yet — click Refresh consensus above first."
  );
}

function closeConsensusModal() {
  document.getElementById("consensus-modal").style.display = "none";
}

// Total cell colored by unrealized gain/loss (current value vs. what you paid).
function gainClass(h) {
  const cost = h.shares * h.cost_basis;
  return h.total > cost ? "price-up" : h.total < cost ? "price-down" : "";
}

function showUnrealized(id) {
  const h = lastHoldings.find((x) => x.id === id);
  if (!h) return;
  const invested = h.shares * h.cost_basis;
  const gain = h.total - invested;
  const pct = invested ? (gain / invested) * 100 : 0;
  const cls = gain >= 0 ? "price-up" : "price-down";
  document.getElementById("unrealized-title").textContent = `${h.ticker} — unrealized ${gain >= 0 ? "gain" : "loss"}`;
  document.getElementById("unrealized-body").innerHTML = `
    <table class="consensus-table">
      <tr><td>Avg buy-in</td><td>${fmt(h.cost_basis)} EUR</td></tr>
      <tr><td>Invested (${fmtShares(h.shares)} shares)</td><td>${fmt(invested)} EUR</td></tr>
      <tr><td>Current value</td><td>${fmt(h.total)} EUR</td></tr>
      <tr><td>Unrealized ${gain >= 0 ? "gain" : "loss"}</td><td class="${cls}"><strong>${fmt(gain)} EUR (${pct >= 0 ? "+" : ""}${euPctFormat.format(pct)}%)</strong></td></tr>
    </table>
    <p class="subtitle">Based on the current price ${fmt(h.current_price)} from the last refresh${h.manual_price ? " (manual)" : ""}.</p>
    <div id="unrealized-tax" class="subtitle">Working out the tax…</div>`;
  document.getElementById("unrealized-modal").style.display = "flex";
  fetch(`/api/holdings/${id}/sale-tax`)
    .then((r) => (r.ok ? r.json() : null))
    .then((r) => {
      const slot = document.getElementById("unrealized-tax");
      if (slot) slot.outerHTML = saleTaxBlock(r, "If you sold it all now");
    })
    .catch(() => {
      const slot = document.getElementById("unrealized-tax");
      if (slot) slot.textContent = "";
    });
}

// What a sale would add in tax at that bank and leave to reinvest. The proceeds after tax,
// not the sale value, are what a replacement has to be bought with. The reason line says
// what came off first, so a tax of zero or a small one is never a mystery.
function saleTaxBlock(r, heading) {
  if (!r || r.cost_unknown) return "";
  const bank = escapeHtml(r.broker);
  let reason;
  if (r.gain <= 0) {
    reason = `A loss: no tax, and ${fmt(Math.abs(r.gain))} EUR goes into ${bank}'s loss pot${
      r.tax < 0 ? `, which also takes ${fmt(Math.abs(r.tax))} EUR off this year's tax there` : ""
    }.`;
  } else if (r.tax <= 0.005) {
    reason = r.losses_at_bank >= r.gain
      ? `No tax: the ${fmt(r.gain)} EUR profit is covered by the ${fmt(r.losses_at_bank)} EUR of losses already at ${bank}.`
      : `No tax: the profit fits within what ${bank} still has in losses and allowance.`;
  } else {
    const off = [];
    if (r.losses_at_bank > 0) off.push(`${fmt(r.losses_at_bank)} EUR of losses already at ${bank}`);
    if (r.allowance_at_bank > 0) off.push(`the ${fmt(r.allowance_at_bank)} EUR allowance left there`);
    reason = `On ${fmt(r.gain)} EUR profit${off.length ? `, after ${off.join(" and ")} come off` : `; ${bank} has no losses or allowance to set against it`}.`;
  }
  return `<table class="consensus-table">
      <tr><td colspan="2"><strong>${heading}</strong></td></tr>
      <tr><td>Tax ${bank} would take</td><td>${fmt(Math.max(0, r.tax))} EUR</td></tr>
      <tr><td>Left to reinvest</td><td><strong>${fmt(r.left)} EUR</strong></td></tr>
    </table>
    <p class="subtitle">${reason} At 26,375%, no church tax.</p>`;
}

function closeUnrealizedModal() {
  document.getElementById("unrealized-modal").style.display = "none";
}

function fmtScore(s) {
  return s || "—";
}

function escapeHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Escape first (the analysis is model output injected via innerHTML), then render
// **bold** lead-ins. Paragraph breaks are kept by .analysis-text's white-space: pre-wrap.
function renderAnalysisText(s) {
  return escapeHtml(s || "").replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

// Both years, always as a pair, wherever candidates are compared. Either number alone
// misleads: VLO reads "-24% next year" on its own, which sounds like a company in trouble,
// when the truth is +288% this year *then* -24% — a fall back from a spike, not a decline.
// Same reasoning as the two columns in price-vs-profits: the pairing is the meaning.
function expectedGrowthPair(m) {
  const t = m.growth_this_year_pct;
  const n = m.growth_next_year_pct;
  if (t == null && n == null) return "—";
  const part = (v, label) =>
    v == null ? `<span class="subtitle">${label} —</span>` : `${coloredPct(v)} <span class="subtitle">${label}</span>`;
  return `${part(t, "this year")} · ${part(n, "next year")}`;
}

function renderSignalsTable(m) {
  if (!m) return "";
  const cons = m.consensus;
  const consLine = cons
    ? `${cons.strong_buy} SB · ${cons.buy} B · ${cons.hold} H · ${cons.sell} S · ${cons.strong_sell} SS <span class="subtitle">(${consensusLabel(cons.average)})</span>`
    : "—";
  const surprises =
    m.recent_surprises && m.recent_surprises.length
      ? m.recent_surprises.map((s) => coloredPct(s.surprise_percent)).join(" · ")
      : "—";
  const projGrowth =
    m.earnings_growth_1y != null
      ? `${oppFmtPctRaw(m.earnings_growth_1y)} <span class="subtitle">(forecast)</span>`
      : "—";
  return `
    <table class="consensus-table signals-table">
      <tr><td>Zacks Rank</td><td>${m.zacks_rank ?? "—"}</td></tr>
      <tr><td>Price 1W / 4W</td><td>${coloredPct(m.price_move_1w)} / ${coloredPct(m.price_move_4w)}</td></tr>
      <tr><td>EPS est. revision (4W)</td><td>${coloredPct(m.eps_est_change_4w)}</td></tr>
      <tr><td>Proj. 1-yr earnings growth</td><td>${projGrowth}</td></tr>
      <tr><td>VGM (V / G / M)</td><td>${fmtScore(m.vgm_score)} <span class="subtitle">(${fmtScore(m.value_score)} / ${fmtScore(m.growth_score)} / ${fmtScore(m.momentum_score)})</span></td></tr>
      <tr><td>Consensus</td><td>${consLine}</td></tr>
      <tr><td>Recent EPS surprises</td><td>${surprises}</td></tr>
      <tr><td>Next earnings</td><td>${m.next_earnings || "—"}</td></tr>
      <tr><td>Expected profit growth</td><td>${expectedGrowthPair(m)}</td></tr>
    </table>
  `;
}

function renderContradictions(list) {
  if (!list || list.length === 0) {
    return `<p class="subtitle">No major contradictions among these signals.</p>`;
  }
  return `
    <div class="tensions">
      <strong>⚠ Tensions to note</strong>
      <ul>${list.map((c) => `<li>${c}</li>`).join("")}</ul>
    </div>
  `;
}

function renderOppBScore(s) {
  if (!s) {
    return `<div class="oppb-score"><strong>Opportunities B score: —</strong> <span class="subtitle">not enough analyst coverage to score</span></div>`;
  }
  const driftSym = s.drift > 0 ? "▲ improving" : s.drift < 0 ? "▼ cooling" : "flat";
  const beats = s.beats != null ? `${s.beats}/${s.beats_total}` : "—";
  return `
    <div class="oppb-score">
      <strong>Opportunities B score: ${Math.round(s.composite * 100)}</strong>
      <span class="subtitle">conviction ${s.conviction.toFixed(2)} · beats ${beats} · drift ${driftSym}</span>
    </div>`;
}

// Takes the stock's own 3-month move so it can answer the comparison rather than pose it.
// It asked "is the stock swimming with or against its sector's tide?" while holding both
// numbers needed to say — the same fault as the pre-buy bloc line.
const SECTOR_GAP_PCT = 10;

function renderSectorContext(sc, stock3m) {
  if (!sc) return "";
  if (sc.rank == null) {
    return `<div class="sector-context"><strong>Sector:</strong> ${sc.sector} <span class="subtitle">— sector strength not computed yet (Refresh sectors in Opportunities B)</span></div>`;
  }
  const cls = sc.standing === "leading" ? "price-up" : sc.standing === "lagging" ? "price-down" : "";
  const sector3m = sc.ret_3m != null ? sc.ret_3m * 100 : null;

  let verdict = "";
  if (typeof stock3m === "number" && sector3m != null) {
    const gap = stock3m - sector3m;
    verdict =
      Math.abs(gap) < SECTOR_GAP_PCT
        ? ` The stock moved ${fmtPct(stock3m / 100)} over the same 3 months, roughly in line with its sector — what happened here happened across the sector.`
        : gap < 0
        ? ` The stock moved ${fmtPct(stock3m / 100)} over the same 3 months, far worse than its sector — so this is specific to the company rather than the sector.`
        : ` The stock moved ${fmtPct(stock3m / 100)} over the same 3 months, well ahead of its sector — so this is specific to the company rather than the sector.`;
  }

  return `
    <div class="sector-context">
      <strong>Sector:</strong> ${sc.sector} — <span class="${cls}">#${sc.rank} of ${sc.total} by 3-month momentum (${sc.standing})</span>
      <span class="subtitle">sector 3M ${fmtPct(sc.ret_3m)} · 1M ${fmtPct(sc.ret_1m)}.${verdict}</span>
    </div>`;
}
// A stock's typical daily move over the last month, 3 months and 5 months, side by side, so
// "is it swinging more lately?" is visible — the single yearly figure blends all of it. The
// trend clause only appears when the gap is large enough to mean something.
const MOVE_WINDOW_LABELS = { "1m": "the last month", "3m": "3 months", "5m": "5 months" };

function typicalMovesText(moves) {
  if (!moves || !moves.length) return "";
  const parts = moves.map((m) => `${fmtPct(m.pct / 100)} over ${MOVE_WINDOW_LABELS[m.window] || m.window}`);
  const recent = moves.find((m) => m.window === "1m");
  const longest = moves[moves.length - 1];
  let trend = "";
  if (recent && longest && recent !== longest) {
    const ratio = recent.pct / longest.pct;
    if (ratio >= 1.3) trend = " It has been swinging more lately.";
    else if (ratio <= 0.75) trend = " It has been calmer lately.";
  }
  return `On a typical day it moves ${parts.join(" · ")}.${trend}`;
}

function fmtUsd(n) {
  const digits = n >= 100 ? 0 : 2;
  return "$" + new Intl.NumberFormat("de-DE", { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n);
}

// Most history is in dollars; a stock whose US listing barely trades is read from Lang &
// Schwarz in euros (thin_listing.py), and the response says which.
function fmtMoney(n, currency) {
  return currency === "EUR" ? `${fmtUsd(n).slice(1)} €` : fmtUsd(n);
}

function fmtSignedPct(pct) {
  return `${pct >= 0 ? "+" : ""}${fmtPct(pct / 100)}`;
}

// Two separate facts, because they answer different questions: where the price went, and how
// bumpy the way there was. The yearly figure that sets the level is on hover only: "50,3% a
// year" on a stock that ended 3% up reads as a change in price, which it is not.
function renderRisk(v, ticker) {
  if (!v || v.error) {
    return `<div class="risk-badge"><strong>Volatility: —</strong> <span class="subtitle">${v && v.error ? v.error : "not enough price history"}</span></div>`;
  }
  const cls = v.label === "Low" ? "price-up" : v.label === "Very high" || v.label === "High" ? "price-down" : "";
  const hover = `The level comes from a yearly figure for how big the daily moves are, up or down: ${fmtPct(v.annualized_pct / 100)}. Under 20% Low, under 35% Moderate, under 55% High, above that Very high. It is not a change in price. Looks backward only, not a prediction.`;
  const s = v.swings;
  const vsOthers = {
    less: "which is less than most stocks in this tool",
    average: "which is average for the stocks in this tool",
    more: "which is more than most stocks in this tool",
  }[s.ordinary_vs_others];
  const bigDays = s.big_days
    ? `On ${s.big_days} of ${s.days} days it moved more than ${s.big_day_pct}%, and the biggest day was ${fmtSignedPct(s.biggest_pct)}.`
    : `It never moved more than ${s.big_day_pct}% in ${s.days} days. The biggest day was ${fmtSignedPct(s.biggest_pct)}.`;
  return `
    <div class="risk-badge">
      <strong>Volatility: <span class="${cls}" title="${hover}">${v.label}</span></strong>
      <span class="subtitle"><strong>Price, last ${v.days_used} trading days:</strong> ${fmtMoney(v.price.from, v.price.currency)} → ${fmtMoney(v.price.to, v.price.currency)} (${fmtSignedPct(v.price.change_pct)})${v.price.currency === "EUR" ? ". From Lang &amp; Schwarz, because its US listing barely trades." : ""}</span>
      <span class="subtitle"><strong>Daily swings:</strong> an ordinary day moves about ${fmtPct(s.ordinary_pct / 100)}, ${vsOthers}. ${bigDays}</span>
      ${ticker ? `<div class="long-chart" data-long-chart="${escapeHtml(ticker)}"></div>` : ""}
    </div>`;
}

// The price over years, from weekly closes. Opens by itself when it was already fetched this
// week; otherwise a button, since it spends one of the 25 daily Alpha Vantage calls.
let longChartYears = 5;

function mountLongCharts(root) {
  root.querySelectorAll("[data-long-chart]").forEach((el) => loadLongChart(el, false));
}

async function loadLongChart(el, spend) {
  const ticker = el.dataset.longChart;
  if (spend) el.innerHTML = `<p class="subtitle">Loading…</p>`;
  try {
    const res = await fetch(`/api/prices/${encodeURIComponent(ticker)}/long-history${spend ? "" : "?cached_only=true"}`);
    if (!res.ok) throw new Error((await res.json()).detail || "unavailable");
    const result = await res.json();
    if (!result.cached) {
      el.innerHTML = `<button type="button" class="long-chart-btn">See the price over the years</button>`;
      el.querySelector("button").addEventListener("click", () => loadLongChart(el, true));
      return;
    }
    el.longPrices = result.prices;
    el.longCurrency = result.currency;
    renderLongChart(el);
  } catch (e) {
    el.innerHTML = `<p class="subtitle">Chart unavailable: ${escapeHtml(e.message)}</p>
      <button type="button" class="long-chart-btn">Try again</button>`;
    el.querySelector("button").addEventListener("click", () => loadLongChart(el, true));
  }
}

function renderLongChart(el) {
  const all = el.longPrices;
  const money = (n) => fmtMoney(n, el.longCurrency);
  if (!all || all.length < 2) {
    el.innerHTML = `<p class="subtitle">Not enough price history for a longer chart.</p>`;
    return;
  }
  const first = all[0].date;
  const last = all[all.length - 1].date;
  const startFor = (years) => `${Number(last.slice(0, 4)) - years}${last.slice(4)}`;
  // A range is offered only if the history reaches back that far; "since" is always there.
  const ranges = [1, 3, 5, 10].filter((y) => first <= startFor(y)).map((y) => ({ years: y, label: y === 1 ? "1 year" : `${y} years` }));
  ranges.push({ years: 0, label: `Since ${first.slice(0, 4)}` });
  const years = ranges.some((r) => r.years === longChartYears) ? longChartYears : 0;
  const prices = years ? all.filter((p) => p.date >= startFor(years)) : all;

  const closes = prices.map((p) => p.close);
  const from = closes[0];
  const to = closes[closes.length - 1];
  const change = (to / from - 1) * 100;
  const label = ranges.find((r) => r.years === years).label;

  // One mark per January, thinned so a long history doesn't fill the row with years.
  let marks = [];
  for (let i = 1; i < prices.length; i++) {
    if (prices[i].date.slice(0, 4) !== prices[i - 1].date.slice(0, 4)) {
      marks.push({ year: prices[i].date.slice(0, 4), left: (i / (prices.length - 1)) * 100 });
    }
  }
  const step = Math.ceil(marks.length / 7) || 1;
  marks = marks.filter((m, i) => i % step === 0 && m.left < 96);

  el.innerHTML = `
    <div class="long-chart-ranges">${ranges
      .map((r) => `<button type="button" class="long-chart-btn${r.years === years ? " active" : ""}" data-years="${r.years}">${r.label}</button>`)
      .join("")}</div>
    <p class="subtitle"><strong>${label}:</strong> ${money(from)} → ${money(to)} (${fmtSignedPct(change)}). Lowest ${money(Math.min(...closes))}, highest ${money(Math.max(...closes))}.</p>
    <p class="subtitle chart-readout"></p>
    <div class="long-chart-plot">
      ${buildPriceChartSVG(prices, change)}
      ${marks.map((m) => `<span class="long-chart-tick" style="left:${m.left}%"></span>`).join("")}
      <span class="long-chart-guide" style="display:none"></span>
    </div>
    <div class="long-chart-years">${marks.map((m) => `<span style="left:${m.left}%">${m.year}</span>`).join("")}</div>
    <p class="subtitle long-chart-note">${
      el.longCurrency === "EUR"
        ? `Weekly closes in euros from Lang &amp; Schwarz, up to ${last.split("-").reverse().join(".")}. Only about one year is available.`
        : `Weekly closes in dollars, up to ${last.split("-").reverse().join(".")}. Corrected for splits and dividends, so old prices can be lower than the price shown at the time.`
    }</p>`;

  el.querySelectorAll("[data-years]").forEach((btn) =>
    btn.addEventListener("click", () => {
      longChartYears = Number(btn.dataset.years);
      renderLongChart(el);
    })
  );
  // The svg stretches (preserveAspectRatio="none"), so the cursor is mapped through its real width.
  const plot = el.querySelector(".long-chart-plot");
  const readout = el.querySelector(".chart-readout");
  const guide = el.querySelector(".long-chart-guide");
  plot.addEventListener("mousemove", (e) => {
    const box = plot.getBoundingClientRect();
    const share = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
    const point = prices[Math.round(share * (prices.length - 1))];
    readout.textContent = `${point.date.split("-").reverse().join(".")}: ${money(point.close)}`;
    guide.style.display = "block";
    guide.style.left = `${share * 100}%`;
  });
  plot.addEventListener("mouseleave", () => {
    readout.textContent = "";
    guide.style.display = "none";
  });
}

// One compact line. The user has twice said today's move is low value and already visible
// elsewhere (the Watch List's 1D column), so a full explanatory paragraph was out of
// proportion — it was crowding out the reading that actually carries the argument.
function renderMomentum(m) {
  if (!m || m.error) return "";
  const LABELS = {
    burst: "sharp move up today",
    extended: "already extended",
    "sharp drop": "sharp fall today",
    quiet: "nothing unusual today",
  };
  let label = LABELS[m.state] || LABELS.quiet;
  if (m.state === "burst" && m.trend === "downtrend") label = "up today, but inside a downtrend";
  else if (m.state === "burst" && m.trend === "uptrend") label = "up today, in an uptrend";
  const cls =
    m.state === "burst" && m.trend !== "downtrend" ? "price-up" : m.state === "quiet" ? "" : "price-down";

  const facts = [];
  // day_move_pct is a whole percent (5,25), unlike a holding's day_change_pct, which is a
  // ratio (0,0525) — hence the /100 here and none in fmtDayChangePct. One name, one unit.
  if (m.day_move_pct != null) facts.push(`today ${fmtPct(m.day_move_pct / 100)}`);
  if (m.run_up_5d_pct != null) facts.push(`5 days ${fmtPct(m.run_up_5d_pct / 100)}`);
  if (m.pct_from_52w_high != null) facts.push(`${fmtPct(m.pct_from_52w_high / 100)} from its 12-month high`);

  return `<p class="subtitle"><strong>Recent move:</strong> <span class="${cls}">${label}</span> — ${facts.join(
    " · "
  )}.</p>`;
}

// Below this the multiple hasn't meaningfully moved — the market pays about what it did.
const MULTIPLE_FLAT_PCT = 10;

function fundamentalsLabel(f) {
  // "Profits" rather than "earnings" throughout: same thing, but one of them is a word
  // outside finance too. The sign-only quadrant is also too crude when both are positive —
  // FN was price +9% against profits +42%, technically "both rising" while the valuation
  // fell 23% — so when both rise, the valuation change decides which outran which.
  if (f.quadrant === "divergence") return "Price fell while profits grew";
  if (f.quadrant === "both_falling") return "Price and profits both falling";
  if (f.quadrant === "multiple_expansion") return "Price rose while profits fell";
  const mc = f.multiple_change_pct;
  if (f.eps_base_distorted) return "Profits rebounding from a low base";
  if (mc == null || Math.abs(mc) < MULTIPLE_FLAT_PCT) return "Price and profits moved together";
  return mc < 0 ? "Profits grew faster than the price" : "Price rose faster than profits";
}

function renderFundamentals(f) {
  if (!f || f.error) {
    return `<div class="risk-badge"><strong>Price vs. profits: —</strong> <span class="subtitle">${
      f && f.error ? f.error : "no profit figures available for this company"
    }</span></div>`;
  }
  const cls = f.quadrant === "both_falling" ? "price-down" : f.quadrant === "divergence" ? "price-up" : "";
  const pct = (v) => fmtPct(v / 100);

  // Deliberately short: the year's price move, the year's profit move, what that does to
  // what investors pay, and how far the price is off its high. Sales growth, the P/E and
  // the beat record were dropped — the beat record already appears in the signals table
  // above, and the rest was reference detail crowding out the one comparison this exists
  // to make.
  const sentences = [];
  if (f.price_12m_pct != null && f.eps_growth_pct != null) {
    sentences.push(
      `Over the past year the share price moved ${pct(f.price_12m_pct)} while profit per share moved ${pct(
        f.eps_growth_pct
      )}.`
    );
  }

  const mc = f.multiple_change_pct;
  const dd = f.pct_from_52w_high;
  if (f.eps_base_distorted) {
    sentences.push(
      "Profit grew so steeply that it is rebounding from a very low base rather than expanding, which makes comparing price against profit unreliable here."
    );
  } else if (mc != null) {
    const flat = Math.abs(mc) < MULTIPLE_FLAT_PCT;
    sentences.push(
      flat
        ? "So investors pay about what they did a year ago for the same profit."
        : `So investors now pay ${pct(Math.abs(mc))} ${mc > 0 ? "more" : "less"} for the same profit than a year ago.`
    );
    // One closing reading, one sentence. Each situation gets its own — the falling one is
    // about a recovery, a risen one needs the opposite point (how much of the gain came from
    // the business earning more rather than the market paying more). Deliberately does not
    // restate "cheaper relative to earnings": the sentence above already said exactly that.
    if (dd != null && dd <= -25) {
      sentences.push(
        flat
          ? `It sits ${pct(Math.abs(dd))} below its 12-month high — so the earlier high was the step out of line, not this level.`
          : mc < 0
          ? f.eps_growth_pct >= 0
            ? `It sits ${pct(Math.abs(dd))} below its 12-month high while profits grew.`
            : `It sits ${pct(Math.abs(dd))} below its 12-month high, but profits fell too — cheaper, off a shrinking business.`
          : `It sits ${pct(Math.abs(dd))} below its 12-month high and still costs more per unit of profit than a year ago.`
      );
    } else if (!flat && mc > 0) {
      // Only split the gain when profits actually grew — saying "part of that gain is the
      // business earning more" while profit fell is simply false, and this branch fires on
      // the multiple alone. Both wordings name the second half as *opinion* rather than "the
      // market paying more", which the user read as a phrase without a meaning attached.
      sentences.push(
        f.eps_growth_pct > 0
          ? "Part of that rise is the company earning more, and part is people paying more for the same profit. That second part is opinion, and opinion can go back down without anything changing at the company."
          : "Profits fell, so this rise isn't the company earning more — it's people paying more for the same profit. That's opinion, and opinion can go back down without anything changing at the company."
      );
    }
  }

  // The 3-month move goes last, not between the yearly pair and the conclusion drawn from it:
  // sitting in the middle it read as though the valuation change followed from the quarter.
  // It has no profit counterpart because Finnhub's growth figures are trailing-twelve-month.
  if (f.price_3m_pct != null) {
    sentences.push(`Over the past 3 months alone the price moved ${pct(f.price_3m_pct)} (profit only compares over a full year).`);
  }

  return `
    <div class="risk-badge">
      <strong>Price vs. profits: <span class="${cls}">${fundamentalsLabel(f)}</span></strong>
      <span class="subtitle">${sentences.join(" ")}${
    f.pct_from_52w_high != null && f.pct_from_52w_high <= -25 ? " It can't say whether a fall is over." : ""
  }</span>
    </div>`;
}

function renderEarningsRisk(er) {
  if (!er || !er.near_earnings) return "";
  if (!er.triggered) {
    return `<p class="subtitle">Earnings in ${er.days_to_earnings} day${er.days_to_earnings === 1 ? "" : "s"} — price/sentiment don't look overheated going in.</p>`;
  }
  return `
    <div class="tensions">
      <strong>⚠ Expectations running hot ahead of earnings</strong>
      <p>Earnings in ${er.days_to_earnings} day${er.days_to_earnings === 1 ? "" : "s"}: price up ${fmtPct(er.price_move_4w / 100)} over the past 4 weeks and news sentiment reads Bullish (avg score ${er.sentiment_score.toFixed(2)}). A beat may already be priced in — historically, when expectations run this hot, even good results don't always move the price.</p>
    </div>`;
}

function renderSignals(result) {
  const sig = result.signals || {};
  // Hard data first (the table: Zacks rank through next earnings), then the interpreting
  // boxes, then the tensions between them, then the LLM summary last. The reasoning is that
  // the numbers are what the boxes are talking about, so they should already be on screen —
  // and a tension only means something once you've read the readings it's between.
  return (
    renderSignalsTable(sig.metrics) +
    renderFundamentals(result.fundamentals) +
    renderSectorContext(result.sector_context, (result.fundamentals || {}).price_3m_pct) +
    renderOppBScore(result.opp_b_score) +
    renderRisk(result.volatility, result.ticker) +
    renderMomentum(result.momentum) +
    renderContradictions(sig.contradictions) +
    renderEarningsRisk(sig.earnings_risk)
  );
}

async function analyzeTicker(ticker) {
  const modal = document.getElementById("analysis-modal");
  const body = document.getElementById("analysis-modal-body");
  document.getElementById("analysis-modal-title").textContent = ticker;
  body.innerHTML = `<p class="empty">Gathering data and generating analysis… this takes a few seconds.</p>`;
  modal.style.display = "flex";

  try {
    const res = await fetch(`/api/zacks/${ticker}/analyze`, { method: "POST" });
    if (!res.ok) {
      const err = await res.json();
      body.innerHTML = `<p class="empty">${err.detail || "Failed to generate analysis."}</p>`;
      return;
    }
    const result = await res.json();
    body.innerHTML =
      renderSignals(result) +
      `<div id="insider-slot" class="subtitle">Reading insider filings…</div>` +
      `<p class="analysis-text">${renderAnalysisText(result.analysis)}</p>`;
    mountLongCharts(body);
    loadInsiders(ticker);
  } catch (e) {
    body.innerHTML = `<p class="empty">Failed to generate analysis: ${e}</p>`;
  }
}

// Loaded after the rest, because the first look at a ticker reads every filing of the year.
async function loadInsiders(ticker) {
  let r = null;
  try {
    const res = await fetch(`/api/insiders/${ticker}`);
    r = res.ok ? await res.json() : null;
  } catch (e) {
    r = null;
  }
  const slot = document.getElementById("insider-slot");
  if (!slot || document.getElementById("analysis-modal-title").textContent !== ticker) return;
  slot.outerHTML = renderInsiders(r);
}

// Dollars in words, for a reader who isn't a trader: "$1,5 billion", "$44,3 million".
function usdWords(v) {
  if (v >= 1e9) return `$${euDec1.format(v / 1e9)} billion`;
  if (v >= 1e8) return `$${euIntFormat.format(Math.round(v / 1e6))} million`;
  if (v >= 1e6) return `$${euDec1.format(v / 1e6)} million`;
  if (v >= 1e3) return `$${euIntFormat.format(Math.round(v / 1e3))} thousand`;
  return `$${euIntFormat.format(Math.round(v))}`;
}

// SEC files names surname first in capitals ("STEVENS MARK A"); show them as people write them.
function personName(raw) {
  const parts = (raw || "").split(/\s+/).filter(Boolean);
  if (parts.length < 2 || parts.length > 4 || /[0-9&,]|LLC|L\.P|TRUST|FUND|INC/i.test(raw)) return raw;
  const word = (w) => (w.length <= 2 && w === w.toUpperCase() ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
  const cap = (w) => w.split("-").map(word).join("-");
  return `${cap(parts[1])} ${cap(parts[0])}`;
}

function personRole(title) {
  if (!title) return "";
  return /^director$/i.test(title) ? "board member" : title;
}

// What the people running the company did with their own shares (SEC Form 4, see insiders.py).
// Written for a reader who isn't a trader (2026-10-02): one plain point first, then one line per
// kind of trade with what it means, and the people on their own lines — names run into a
// sentence after "Sold" were unreadable. Colour follows signal strength: buying green; sales the
// insider chose to make amber, or rust when they stack up (two or more sellers, a C-level among
// them, nobody buying); planned and tax sales plain, since they say little about today.
const SENIOR_TITLE = /\b(CEO|CFO|COO|Chief|President)\b/i;

function renderInsiders(r) {
  if (!r || r.error) return "";
  const s = r.sold;
  const people = (list) =>
    `<ul class="insider-people">${list
      .map((p) => `<li>${escapeHtml(personName(p.name))}${p.title ? `, ${escapeHtml(personRole(p.title))}` : ""} — ${usdWords(p.value)}</li>`)
      .join("")}</ul>`;
  const strong = !r.bought.length && r.own_timing.length >= 2 && r.own_timing.some((p) => SENIOR_TITLE.test(p.title || ""));

  // A cluster (13.12.2026): several different insiders buying within a few weeks, the strongest
  // insider sign. It leads, whatever else they did.
  const c = r.cluster;
  const clusterWhen = c && (c.days === 1 ? `on ${fmtDate(c.start)}` : `within ${c.days} days (${fmtDate(c.start)} – ${fmtDate(c.end)})`);

  let point, pointCls;
  if (c) {
    point = `${c.people.length} insiders bought ${clusterWhen}. Several buying at once is the strongest insider sign: a reason to look closer, not a reason to buy.`;
    pointCls = "sig-pos";
  } else if (r.bought.length && s.own_timing > 0) {
    point = "Insiders both bought and sold. The buying is the stronger sign.";
    pointCls = "sig-pos";
  } else if (r.bought.length) {
    point = "An insider bought shares with their own money: a good sign.";
    pointCls = "sig-pos";
  } else if (strong) {
    point = "Several top people chose to sell, and nobody bought. Worth a closer look.";
    pointCls = "sig-neg";
  } else if (s.own_timing > 0) {
    point = "Some insiders chose to sell, and nobody bought. On its own, a weak warning.";
    pointCls = "sig-mid";
  } else if (r.sold_value > 0) {
    point = "Nothing to read here: every sale was planned months ahead or paid tax.";
    pointCls = "sig-none";
  } else {
    point = "No insider bought or sold shares.";
    pointCls = "sig-none";
  }

  const lines = [];
  // Who, as roles only: the names follow in the "Bought" line just below.
  if (c) {
    const counts = {};
    c.people.forEach((p) => {
      const role = personRole(p.title) || "insider";
      counts[role] = (counts[role] || 0) + 1;
    });
    const roles = Object.entries(counts)
      .sort((a, b) => (a[0] === "board member") - (b[0] === "board member"))
      .map(([role, n]) => (n === 1 ? role : `${n} ${role}s`));
    const who = roles.length > 1 ? `${roles.slice(0, -1).join(", ")} and ${roles[roles.length - 1]}` : roles[0];
    lines.push(
      `<li><strong class="sig-pos" title="Three or more different insiders buying on the market within 30 days.">Bought together ${clusterWhen}: ${usdWords(c.value)}</strong>, ${escapeHtml(who)}.</li>`
    );
  }
  lines.push(
    r.bought.length
      ? `<li><strong class="sig-pos">Bought with their own money: ${usdWords(r.bought_value)}</strong>${people(r.bought)}</li>`
      : `<li class="sig-none">Bought with their own money: nobody.</li>`
  );
  if (s.own_timing > 0) {
    const how = r.own_timing_from_options > s.own_timing / 2 ? " Mostly by cashing in stock options." : "";
    lines.push(
      `<li><strong class="${strong ? "sig-neg" : "sig-mid"}">Sold when they chose to: ${usdWords(s.own_timing)}</strong>${how}${people(r.own_timing)}</li>`
    );
  }
  if (s.scheduled > 0)
    lines.push(`<li class="sig-none">Sold on a schedule they fixed months ago: ${usdWords(s.scheduled)}. Says little about today.</li>`);
  if (s.tax > 0)
    lines.push(`<li class="sig-none">Sold automatically to pay tax on shares they got as pay: ${usdWords(s.tax)}. No meaning.</li>`);

  return `<div class="tensions">
      <strong>Insiders (managers and board members), last 12 months</strong>
      <p class="${pointCls}">${point}</p>
      <ul class="insider-lines">${lines.join("")}</ul>
      <p class="subtitle">Source: the reports insiders must send the US market regulator within two days of every trade. Amounts in US dollars.</p>
    </div>`;
}

function closeAnalysisModal() {
  document.getElementById("analysis-modal").style.display = "none";
}

function renderCompareColumn(result) {
  const zacks = result.data_used.zacks || {};
  return `
    <div class="compare-col">
      <h3>${result.ticker}</h3>
      <p class="subtitle">${zacks.company || ""}${zacks.industry ? " · " + zacks.industry : ""}</p>
      ${renderSignals(result)}
      <p class="analysis-text">${renderAnalysisText(result.analysis)}</p>
    </div>
  `;
}

async function compareTickers(aId = "compare-a", bId = "compare-b") {
  const a = document.getElementById(aId).value.trim().toUpperCase();
  const b = document.getElementById(bId).value.trim().toUpperCase();
  if (!a || !b) {
    alert("Enter both tickers to compare.");
    return;
  }
  const modal = document.getElementById("compare-modal");
  const body = document.getElementById("compare-modal-body");
  body.innerHTML = `<p class="empty">Generating independent analysis for both tickers… this takes a few seconds.</p>`;
  modal.style.display = "flex";

  try {
    const res = await fetch(`/api/zacks/compare?a=${a}&b=${b}`, { method: "POST" });
    if (!res.ok) {
      const err = await res.json();
      body.innerHTML = `<p class="empty">${err.detail || "Failed to compare."}</p>`;
      return;
    }
    const result = await res.json();
    body.innerHTML = renderCompareColumn(result.a) + renderCompareColumn(result.b);
    mountLongCharts(body);
  } catch (e) {
    body.innerHTML = `<p class="empty">Failed to compare: ${e}</p>`;
  }
}

function closeCompareModal() {
  document.getElementById("compare-modal").style.display = "none";
}

function exitPlanSelect(id, current) {
  const options = Object.entries(EXIT_PLAN_LABELS)
    .map(([value, label]) => `<option value="${value}" ${value === current ? "selected" : ""}>${label}</option>`)
    .join("");
  return `<select id="e-exitplan-${id}">${options}</select>`;
}

let editingId = null;
let sortField = null;
let sortDir = 1;

function sortBy(field) {
  if (sortField === field) {
    sortDir *= -1;
  } else {
    sortField = field;
    sortDir = 1;
  }
  render();
}

function updateSortArrows() {
  for (const field of ["ticker", "shares", "purchase_date", "total", "portfolio_pct", "day_change_pct"]) {
    const el = document.getElementById(`arrow-${field}`);
    if (!el) continue;
    el.textContent = field === sortField ? (sortDir === 1 ? "▲" : "▼") : "";
  }
}

async function render() {
  const all = await fetchHoldings();
  all.forEach((h) => {
    h.total = h.shares * h.current_price;
    h.since_purchase_pct = h.cost_basis ? h.current_price / h.cost_basis - 1 : null;
  });
  lastHoldings = all;
  // Two groups, each measured against its own total, so the 5% minimum keeps meaning what it
  // meant before the old holdings arrived. See is_old() in main.py.
  const holdings = all.filter((h) => !isOld(h));
  const old = all.filter(isOld);
  const grandTotal = holdings.reduce((sum, h) => sum + h.total, 0);
  holdings.forEach((h) => (h.portfolio_pct = grandTotal ? h.total / grandTotal : 0));
  renderOldHoldings(old, grandTotal);
  // Broker suggestions come from the holdings themselves rather than a list in the source —
  // which banks she uses is personal, and this repository is public.
  const brokers = [...new Set(all.map((h) => h.broker).filter(Boolean))].sort();
  document.getElementById("broker-options").innerHTML = brokers
    .map((b) => `<option value="${escapeHtml(b)}"></option>`)
    .join("");

  if (sortField) {
    holdings.sort((a, b) => {
      let av = a[sortField];
      let bv = b[sortField];
      if (typeof av === "string") {
        av = av.toLowerCase();
        bv = bv.toLowerCase();
      }
      if (av < bv) return -1 * sortDir;
      if (av > bv) return 1 * sortDir;
      return 0;
    });
  }
  updateSortArrows();

  const body = document.getElementById("holdings-body");
  const emptyMsg = document.getElementById("empty-msg");
  body.innerHTML = "";
  emptyMsg.style.display = holdings.length === 0 ? "block" : "none";

  for (const h of holdings) {
    const tr = document.createElement("tr");
    if (h.id === editingId) {
      tr.innerHTML = `
        <td><input id="e-ticker-${h.id}" value="${h.ticker}" /></td>
        ${
          h.lots && h.lots.length > 1
            ? `<td>${fmtShares(h.shares)} <span class="lots-link" onclick="openLotsModal('${h.id}')">Lots</span></td>
               <td>${fmt(h.cost_basis)} <span class="subtitle">avg</span></td>
               <td>${h.purchase_date}</td>`
            : `<td><input id="e-shares-${h.id}" type="text" inputmode="decimal" value="${toEuInput(h.shares)}" /></td>
               <td><input id="e-cost-${h.id}" type="text" inputmode="decimal" value="${toEuInput(h.cost_basis)}" /></td>
               <td><input id="e-date-${h.id}" type="date" value="${h.purchase_date}" /></td>`
        }
        <td>
          <label class="subtitle" style="display:block;">Stop loss</label>
          <input id="e-stop-${h.id}" type="text" inputmode="decimal" value="${toEuInput(h.stop_price)}" oninput="updateTrailPreview('${h.id}')" />
          <label class="subtitle" style="display:block; margin-top:0.25rem;">High it trails</label>
          <input id="e-ref-${h.id}" type="text" inputmode="decimal" value="${toEuInput(h.reference_high)}" oninput="updateTrailPreview('${h.id}')" />
          <span class="subtitle">below it: <span id="e-trailcalc-${h.id}">${fmtPct(h.trailing_pct)}</span></span>
        </td>
        <td>
          <input id="e-price-${h.id}" type="text" inputmode="decimal" value="${toEuInput(h.current_price)}" />
          <label class="subtitle" style="display:block; margin-top:0.25rem;"><input type="checkbox" id="e-manual-${h.id}" ${h.manual_price ? "checked" : ""} /> manual price (don't auto-refresh)</label>
          <input id="e-isin-${h.id}" type="text" placeholder="ISIN (optional, for LS price)" value="${h.isin || ""}" style="display:block; margin-top:0.25rem; width:100%;" />
        </td>
        <td class="${dayChangeClass(h.day_change_pct)}">${fmtDayChangePct(h.day_change_pct)}</td>
        <td>${sincePurchaseText(h)}</td>
        <td>${fmt(h.total)}</td>
        <td>${fmtPct(h.portfolio_pct)}</td>
        <td>${zacksCell(h)}</td>
        <td>
          <label class="subtitle" style="display:block;">Exit plan</label>
          ${exitPlanSelect(h.id, h.exit_plan)}
          <button onclick="saveEdit('${h.id}')">Save</button>
          <button class="secondary" onclick="cancelEdit()">Cancel</button>
        </td>
      `;
      body.appendChild(tr);
      continue;
    }
    tr.innerHTML = `
      <td><span class="ticker-name" onclick="showConsensus('${h.id}')">${h.ticker}</span></td>
      <td><span class="ticker-name" onclick="openLotsModal('${h.id}')" title="${
        h.lots && h.lots.length > 1 ? `Bought in ${h.lots.length} lots — click to see them` : "Click to see the purchase"
      }">${fmtShares(h.shares)}</span></td>
      <td>${fmt(h.cost_basis)}</td>
      <td>${h.purchase_date}</td>
      <td>${fmt(h.stop_price)}</td>
      <td>${fmt(h.current_price)}${h.isin ? ' <span class="subtitle" title="Priced directly from Lang &amp; Schwarz via ISIN">(LS)</span>' : h.manual_price ? ' <span class="subtitle">(manual)</span>' : ""}</td>
      <td class="${dayChangeClass(h.day_change_pct)}">${!h.isin && h.manual_price ? "—" : fmtDayChangePct(h.day_change_pct)}</td>
      <td>${sincePurchaseText(h)}</td>
      <td class="${gainClass(h)} total-cell" onclick="showUnrealized('${h.id}')">${fmt(h.total)}</td>
      <td>${fmtPct(h.portfolio_pct)}</td>
      <td>${zacksCell(h)}</td>
      <td><div class="row-links">
        <button class="secondary" onclick="boughtMore('${h.id}')" title="Add a new purchase of this stock">Buy more</button>
        <button class="secondary" onclick="openThesisModal('${h.id}', 'holding')" title="${
          h.why ? "Why you own this" : "Not written down yet"
        }">Why${h.why ? " ✓" : ""}</button>
        <button class="secondary" onclick="editHolding('${h.id}')" title="Change the stop loss, the high it trails, the ISIN or the price">Change stop</button>
        <button class="danger" onclick="sellHolding('${h.id}')">Sell</button>
      </div></td>
    `;
    tr.dataset.holdingId = h.id;
    body.appendChild(tr);
  }

  document.getElementById("grand-total").textContent = fmt(grandTotal);
  document.getElementById("grand-total-label").textContent = old.length ? "Active holdings total" : "Total value of assets";
  document.getElementById("active-share-classes").innerHTML = shareClassNote(holdings, grandTotal, "of active holdings");
  await renderCash();
  renderNextYear(holdings);
  renderStopTab(holdings);
}

// Money waiting at the broker after a sale. See cash.py. render() runs on every sale, purchase
// and price refresh, so the line stays current; an open edit box is left alone, or a refresh
// finishing mid-typing would close it.
let cashEditing = false;
let lastCash = null;

async function renderCash() {
  if (cashEditing) return;
  const el = document.getElementById("cash-line");
  try {
    lastCash = await (await fetch("/api/cash")).json();
  } catch (e) {
    el.innerHTML = "";
    return;
  }
  if (!lastCash.entered || lastCash.amount < 0) {
    const why = lastCash.entered
      ? "You bought more than the last figure held, so money must have come in. Enter what Trade Republic shows now."
      : "Enter it once. After that, your sales add to it and your purchases take from it.";
    el.innerHTML = `Uninvested money: <span class="ticker-name" title="${why}" onclick="editCash()">enter what Trade Republic shows</span>`;
    return;
  }
  const lines = [`${fmt(lastCash.typed)} you entered on ${euDate(lastCash.as_of)}`];
  lastCash.changes.forEach((c) => {
    lines.push(`${c.kind === "sold" ? "+" : "−"} ${fmt(c.amount)} ${c.kind} ${c.ticker} on ${euDate(c.date)}`);
  });
  if (lastCash.changes.length) lines.push("Sales count before tax, so this can differ a little.");
  lines.push("Click to enter what Trade Republic shows.");
  el.innerHTML = `Uninvested money: <strong class="ticker-name" title="${escapeHtml(lines.join("\n"))}" onclick="editCash()">${
    lastCash.changes.length ? "about " : ""
  }${fmt(lastCash.amount)}</strong>`;
}

function euDate(iso) {
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)}`;
}

function editCash() {
  cashEditing = true;
  const value = lastCash && lastCash.entered && lastCash.amount >= 0 ? toEuInput(Math.round(lastCash.amount * 100) / 100) : "";
  document.getElementById("cash-line").innerHTML = `Uninvested money:<input id="cash-input" type="text" inputmode="decimal" value="${value}" onkeydown="if (event.key === 'Enter') saveCash()" /><button onclick="saveCash()">Save</button> <button class="secondary" onclick="cancelCash()">Cancel</button>`;
  document.getElementById("cash-input").focus();
}

function cancelCash() {
  cashEditing = false;
  renderCash();
}

async function saveCash() {
  const amount = parseEuNumber(document.getElementById("cash-input").value);
  if (isNaN(amount) || amount < 0) {
    alert("Please enter the amount as a number, for example 1.234,56.");
    return;
  }
  const res = await fetch("/api/cash", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ amount }),
  });
  if (!res.ok) {
    alert("Could not save the amount.");
    return;
  }
  cashEditing = false;
  renderCash();
}

function isOld(h) {
  return h.group === "old";
}

// The active holdings only — what the value chart, the weekly table and the Risk check's
// portfolio total measure.
function activeHoldings() {
  return (lastHoldings || []).filter((h) => !isOld(h));
}

// Two share classes of one company are one position. Alphabet A and C hold the same company
// and move together almost exactly; listed as two rows they look like two mid-sized holdings
// rather than one large one — the same fault Opportunities B's share-class dedupe fixes.
function shareClassNote(list, total, ofWhat) {
  const byCompany = {};
  for (const h of list) (byCompany[h.company || h.ticker] ||= []).push(h);
  return Object.entries(byCompany)
    .filter(([, hs]) => hs.length > 1)
    .map(([company, hs]) => {
      const sum = hs.reduce((s, h) => s + h.total, 0);
      return `${hs.map((h) => h.ticker).join(" and ")} are one company (${escapeHtml(company)}) — together <strong>${fmtPct(
        total ? sum / total : 0
      )}</strong> ${ofWhat}, ${fmt(sum)}.`;
    })
    .join("<br />");
}

// Old holdings get their own edit row: the main table's Edit is built around the stop and
// trailing-high fields these don't have. Buy-in left empty means unknown, which is the
// honest state for shares delivered in without a purchase price.
let oldEditingId = null;

function oldEditRow(h) {
  return `<tr>
    <td>${h.ticker}</td>
    <td><input id="o-broker-${h.id}" list="broker-options" value="${escapeHtml(h.broker || "")}" /></td>
    <td><input id="o-shares-${h.id}" type="text" inputmode="decimal" value="${toEuInput(h.shares)}" /></td>
    <td><input id="o-date-${h.id}" type="date" value="${h.purchase_date}" /></td>
    <td><input id="o-cost-${h.id}" type="text" inputmode="decimal" placeholder="unknown" value="${
      h.cost_basis != null ? toEuInput(h.cost_basis) : ""
    }" /></td>
    <td colspan="5">
      <input id="o-isin-${h.id}" placeholder="ISIN" value="${escapeHtml(h.isin || "")}" style="width:100%; margin-bottom:0.25rem;" />
      <textarea id="o-note-${h.id}" rows="2" placeholder="Note about the purchase price (shown on hover)" style="width:100%;">${escapeHtml(
        h.cost_note || ""
      )}</textarea>
    </td>
    <td>
      <button onclick="saveOldHolding('${h.id}')">Save</button>
      <button class="secondary" onclick="cancelOldEdit()">Cancel</button>
    </td>
  </tr>`;
}

async function editOldHolding(id) {
  oldEditingId = id;
  await render();
}

async function cancelOldEdit() {
  oldEditingId = null;
  await render();
}

async function saveOldHolding(id) {
  const shares = parseEuNumber(document.getElementById(`o-shares-${id}`).value);
  const costRaw = document.getElementById(`o-cost-${id}`).value.trim();
  const cost_basis = costRaw ? parseEuNumber(costRaw) : null;
  const purchase_date = document.getElementById(`o-date-${id}`).value;
  if (isNaN(shares) || shares <= 0 || !purchase_date || (costRaw && (isNaN(cost_basis) || cost_basis < 0))) {
    alert("Shares and the date are needed; leave Buy in empty if the price is unknown.");
    return;
  }
  const res = await fetch(`${API}/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      shares,
      cost_basis,
      purchase_date,
      broker: document.getElementById(`o-broker-${id}`).value.trim(),
      isin: document.getElementById(`o-isin-${id}`).value.trim() || null,
      cost_note: document.getElementById(`o-note-${id}`).value.trim(),
    }),
  });
  if (!res.ok) {
    alert((await res.json()).detail || "Could not save.");
    return;
  }
  oldEditingId = null;
  await render();
}

// "Apple Inc." -> "Apple", "Meta Platforms" -> "Meta": how she names them.
function companyShort(name) {
  return name.replace(/,? Inc\.?$/, "").replace(/ Platforms$/, "");
}

function renderOldHoldings(old, activeTotal) {
  const panel = document.getElementById("old-holdings-panel");
  const everything = document.getElementById("everything-line");
  if (!old.length) {
    panel.style.display = "none";
    everything.style.display = "none";
    return;
  }
  const oldTotal = old.reduce((s, h) => s + h.total, 0);
  old.forEach((h) => (h.portfolio_pct = oldTotal ? h.total / oldTotal : 0));
  old.sort((a, b) => b.total - a.total);
  const body = document.getElementById("old-holdings-body");
  body.innerHTML = old
    .map((h) => {
      if (h.id === oldEditingId) return oldEditRow(h);
      const known = h.cost_basis != null;
      const buyIn = known
        ? fmt(h.cost_basis)
        : `<span class="subtitle" title="${escapeHtml(
            h.cost_note || "The bank has no purchase price for this holding."
          )}">unknown${h.cost_note ? " ⓘ" : ""}</span>`;
      const gain = known ? ` <span class="subtitle">${coloredPct((h.current_price / h.cost_basis - 1) * 100)}</span>` : "";
      return `<tr>
        <td><span class="ticker-name" onclick="showConsensus('${h.id}')">${h.ticker}</span></td>
        <td>${escapeHtml(h.broker || "")}</td>
        <td>${fmtShares(h.shares)}</td>
        <td>${fmtDate(h.purchase_date)}</td>
        <td>${buyIn}</td>
        <td>${fmt(h.current_price)}${h.isin ? ' <span class="subtitle" title="Priced directly from Lang &amp; Schwarz via ISIN">(LS)</span>' : ""}</td>
        <td class="${dayChangeClass(h.day_change_pct)}">${fmtDayChangePct(h.day_change_pct)}</td>
        <td${known ? ` class="total-cell" onclick="showUnrealized('${h.id}')"` : ""}>${fmt(h.total)}${gain}</td>
        <td>${fmtPct(h.portfolio_pct)}</td>
        <td>${zacksCell(h)}</td>
        <td>
          <button class="secondary" onclick="analyzeTicker('${h.ticker}')">Analyze</button>
          <button class="secondary" onclick="refreshHolding('${h.id}')">Refresh</button>
          <button class="secondary" onclick="openThesisModal('${h.id}', 'holding')" title="${
            h.why ? "Why you own this" : "Not written down yet"
          }">Why${h.why ? " ✓" : ""}</button>
          <button class="secondary" onclick="editOldHolding('${h.id}')">Edit</button>
        </td>
      </tr>`;
    })
    .join("");
  document.getElementById("old-total").textContent = fmt(oldTotal);
  document.getElementById("old-share-classes").innerHTML = shareClassNote(old, oldTotal, "of old holdings");
  const all = activeTotal + oldTotal;
  everything.innerHTML = `Everything together: <strong>${fmt(all)}</strong> — active ${fmtPct(
    all ? activeTotal / all : 0
  )} · old holdings ${fmtPct(all ? oldTotal / all : 0)}.`;
  everything.style.display = "block";
  panel.style.display = "block";
}

async function editHolding(id) {
  // Freshen the price first (non-manual only) so the editable Current price field
  // shows a current figure. Done before entering edit mode, so there are no
  // in-progress inputs to clobber.
  const h = lastHoldings.find((x) => x.id === id);
  if (h && !h.manual_price) await refreshHoldingPriceQuiet(id);
  editingId = id;
  await render();
}

function cancelEdit() {
  editingId = null;
  render();
}

function updateTrailPreview(id) {
  const stop_price = parseEuNumber(document.getElementById(`e-stop-${id}`).value);
  const reference_high = parseEuNumber(document.getElementById(`e-ref-${id}`).value);
  const cell = document.getElementById(`e-trailcalc-${id}`);
  if (isNaN(stop_price) || isNaN(reference_high) || reference_high === 0) {
    cell.textContent = "—";
    return;
  }
  cell.textContent = fmtPct((reference_high - stop_price) / reference_high);
}

async function saveEdit(id) {
  const ticker = document.getElementById(`e-ticker-${id}`).value.trim();
  const stop_price = parseEuNumber(document.getElementById(`e-stop-${id}`).value);
  const reference_high = parseEuNumber(document.getElementById(`e-ref-${id}`).value);
  const current_price = parseEuNumber(document.getElementById(`e-price-${id}`).value);
  const exit_plan = document.getElementById(`e-exitplan-${id}`).value;
  const manual_price = document.getElementById(`e-manual-${id}`).checked;
  const isin = document.getElementById(`e-isin-${id}`).value.trim();

  // A manual price is the deliberate no-ISIN case, so it saves without asking.
  if (!isin && !manual_price && !confirm(`${NO_ISIN_TEXT}\n\nSave anyway?`)) return;

  const payload = { ticker, stop_price, reference_high, current_price, exit_plan, manual_price, isin };

  // shares/cost/date inputs only exist for single-lot holdings; multi-lot edits its
  // shares/cost via the Lots modal instead.
  const sharesEl = document.getElementById(`e-shares-${id}`);
  if (sharesEl) {
    payload.shares = parseEuNumber(sharesEl.value);
    payload.cost_basis = parseEuNumber(document.getElementById(`e-cost-${id}`).value);
    payload.purchase_date = document.getElementById(`e-date-${id}`).value;
  }

  const nums = [stop_price, reference_high, current_price];
  if (sharesEl) nums.push(payload.shares, payload.cost_basis);
  if (!ticker || nums.some(isNaN) || (sharesEl && !payload.purchase_date)) {
    alert("All fields are required and must be valid numbers.");
    return;
  }

  await fetch(`${API}/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  editingId = null;
  await render();
}

async function addHolding() {
  const ticker = document.getElementById("f-ticker").value.trim();
  const shares = parseEuNumber(document.getElementById("f-shares").value);
  const cost_basis = parseEuNumber(document.getElementById("f-cost").value);
  const purchase_date = document.getElementById("f-date").value;
  const stop_price = parseEuNumber(document.getElementById("f-stop").value);
  const refRaw = document.getElementById("f-ref").value.trim();
  const isin = document.getElementById("f-isin").value.trim();
  const exit_plan = document.getElementById("f-exit-plan").value;
  const broker = document.getElementById("f-broker").value.trim() || "Trade Republic";

  if (!ticker || isNaN(shares) || isNaN(cost_basis) || !purchase_date || isNaN(stop_price)) {
    alert("Fill in ticker, shares, cost basis, purchase date, and stop price.");
    return;
  }

  const cashNow = optionalNumber("f-cash");
  if (cashNow !== null && isNaN(cashNow)) {
    alert("The cash amount isn't a number. For example: 1.234,56");
    return;
  }
  const buyWarnings = buyChecks(buyInputs("add")).filter(stopsConfirm).map((c) => c.text);
  if (buyWarnings.length && !confirm(`${buyWarnings.join("\n\n")}\n\nAdd the purchase anyway?`)) return;

  const payload = { ticker, shares, cost_basis, purchase_date, stop_price, exit_plan, broker };
  if (refRaw) payload.reference_high = parseEuNumber(refRaw);
  if (isin) payload.isin = isin;

  const res = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  // Buying something off the watch list should carry its reasoning onto the position —
  // the thesis was written while it was still a candidate, and the holding is where it
  // starts mattering. Matched on ticker so editing the field before submitting cancels it.
  if (res.ok && pendingPromotion) {
    if (pendingPromotion.ticker === ticker.toUpperCase()) {
      const created = await res.json();
      if (created && created.id && (pendingPromotion.why || pendingPromotion.source_url)) {
        await fetch(`/api/holdings/${created.id}/thesis`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            why: pendingPromotion.why || "",
            source_url: pendingPromotion.source_url || "",
          }),
        });
      }
      // Archived as "bought", not just deleted — this is the outcome most worth a record,
      // since it is the one case where the watch-list note and the real position line up.
      await fetch(`/api/watchlist/${pendingPromotion.watchId}?outcome=bought`, { method: "DELETE" });
      await loadWatchlist();
    }
    setPendingPromotion(null);
  }

  ["f-ticker", "f-shares", "f-cost", "f-date", "f-stop", "f-ref", "f-isin"].forEach(
    (id) => (document.getElementById(id).value = "")
  );
  document.getElementById("f-exit-plan").value = "hold";
  stopDefault = null;
  stopTyped = false;
  stopDefaultToken++;
  document.getElementById("stop-hint").textContent = "";
  document.getElementById("isin-hint").textContent = "";
  isinAutoFilled = "";
  isinLookupToken++;
  if (res.ok && cashNow !== null) await saveCashLine(cashNow);
  document.getElementById("add-screens-box").open = false;
  startBuyForm("add");
  await render();
}

let pendingPromotion = null;

function setPendingPromotion(p) {
  pendingPromotion = p;
  const banner = document.getElementById("promotion-note");
  if (!banner) return;
  banner.style.display = p ? "block" : "none";
  if (p) {
    banner.innerHTML = `Buying <strong>${escapeHtml(p.ticker)}</strong> from your watch list — its note ${
      p.why ? "will be copied onto the holding" : "is empty, so nothing will be copied"
    }, and the watch-list entry will be removed once you add it. <span class="lots-link" onclick="setPendingPromotion(null)">cancel</span>${riskNudge(
      p
    )}`;
  }
}

// A habit nudge, not a gate: the Risk modal holds the numbers worth seeing before a buy (what
// a stop-out costs, how often a stop would have fired — INOD's 10% stop fired 16 times in 100
// days), and it only helps if it is opened. Silent when it was looked at in the last week;
// older than that the price and swings have moved on, so it asks again.
const RISK_FRESH_DAYS = 7;

function riskNudge(p) {
  const seen = p.riskViewedAt;
  if (seen && (Date.now() - new Date(`${seen}T00:00:00`).getTime()) / 86400000 < RISK_FRESH_DAYS) return "";
  const lead = seen
    ? `You last looked at ${escapeHtml(p.ticker)}'s risk on ${fmtDate(seen)}.`
    : `You haven't looked at ${escapeHtml(p.ticker)}'s risk yet.`;
  return `<div class="promotion-nudge">${lead} <span class="lots-link" onclick="openRiskModal('${p.watchId}')">Look now</span></div>`;
}

function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

async function markRiskViewed(w) {
  w.risk_viewed_at = localToday();
  if (pendingPromotion && pendingPromotion.watchId === w.id) {
    setPendingPromotion({ ...pendingPromotion, riskViewedAt: w.risk_viewed_at });
  }
  try {
    await fetch(`/api/watchlist/${w.id}/risk-viewed`, { method: "POST" });
  } catch (e) {
    // Not worth interrupting the modal over — at worst the nudge asks again next time.
  }
}

// The Add form's default stop comes from the user's own rule — a width per volatility level
// (risk.STOP_BY_LEVEL) — never from the tool. It fills the stop only while she hasn't typed
// one, so it can always be overridden, and the hint says how often that width would have
// sold the stock, so the default is checkable rather than taken on trust.
let stopDefault = null;
let stopTyped = false;
let stopDefaultToken = 0;

// The Add form looks the ISIN up by itself (2026-11-09): the trade screens never show it,
// and without it a holding is priced from the Finnhub approximation. The server only
// accepts a Lang & Schwarz share whose price matches (ls_tc.find_isin). One match fills the
// field; two (share classes, like Alphabet A and C) are offered to pick, never guessed.
let isinLookupToken = 0;
let isinAutoFilled = ""; // what the lookup put in the field, so a new ticker may replace it

function refreshAddChecks() {
  if (document.getElementById("add-checks").innerHTML) renderBuyChecks("add");
}

async function lookupIsin() {
  const ticker = document.getElementById("f-ticker").value.trim().toUpperCase();
  const field = document.getElementById("f-isin");
  const hint = document.getElementById("isin-hint");
  const token = ++isinLookupToken;
  const current = field.value.trim();
  if (current && current !== isinAutoFilled) {
    hint.textContent = ""; // she typed it herself
    return;
  }
  if (current) field.value = "";
  isinAutoFilled = "";
  if (!/^[A-Z][A-Z.]{0,5}$/.test(ticker)) {
    hint.textContent = "";
    refreshAddChecks();
    return;
  }
  hint.textContent = `Looking up ${ticker}'s ISIN on Lang & Schwarz…`;
  let d;
  try {
    const res = await fetch(`/api/isin-lookup/${encodeURIComponent(ticker)}`);
    d = await res.json();
    if (!res.ok) throw new Error(d.detail || `error ${res.status}`);
  } catch (e) {
    if (token === isinLookupToken) {
      hint.textContent = `Couldn't look up ${ticker}'s ISIN (${e.message}). Copy it from the stock's details on Trade Republic.`;
      refreshAddChecks();
    }
    return;
  }
  if (token !== isinLookupToken) return; // a newer ticker was typed meanwhile
  if (!d.isin) {
    hint.textContent = `No ISIN found for ${ticker} on Lang & Schwarz. Copy it from the stock's details on Trade Republic.`;
  } else if (!(d.others || []).length) {
    field.value = d.isin;
    isinAutoFilled = d.isin;
    hint.innerHTML = `ISIN filled in from Lang &amp; Schwarz: <strong>${escapeHtml(d.name)}</strong> (${escapeHtml(d.isin)}). Its price there matches.`;
  } else {
    const options = [d, ...d.others]
      .map((o) => `<a href="#" onclick="pickIsin('${escapeHtml(o.isin)}'); return false;">${escapeHtml(o.name)} (${escapeHtml(o.isin)})</a>`)
      .join(" · ");
    hint.innerHTML = `Lang &amp; Schwarz has more than one share at this price. Pick the one Trade Republic shows: ${options}`;
  }
  refreshAddChecks();
}

function pickIsin(isin) {
  document.getElementById("f-isin").value = isin;
  isinAutoFilled = isin;
  document.getElementById("isin-hint").textContent = `ISIN set: ${isin}.`;
  refreshAddChecks();
}

const LEVEL_WORDS = { Low: "low", Moderate: "moderate", High: "high", "Very high": "very high" };

async function loadStopDefault() {
  const ticker = document.getElementById("f-ticker").value.trim().toUpperCase();
  const hint = document.getElementById("stop-hint");
  stopDefault = null;
  const token = ++stopDefaultToken;
  if (!/^[A-Z][A-Z.]{0,5}$/.test(ticker)) {
    hint.textContent = "";
    return;
  }
  hint.textContent = `Measuring how much ${ticker} swings…`;
  let d;
  try {
    const res = await fetch(`/api/risk/stop-default/${encodeURIComponent(ticker)}`);
    d = await res.json();
    if (!res.ok) throw new Error(d.detail || "no price history");
  } catch (e) {
    if (token === stopDefaultToken) hint.textContent = `Couldn't measure ${ticker}'s swings (${e.message}), so no default stop.`;
    return;
  }
  if (token !== stopDefaultToken) return; // a newer ticker was typed meanwhile
  if (d.error) {
    hint.textContent = `Couldn't measure ${ticker}'s swings (${d.error}), so no default stop.`;
    return;
  }
  stopDefault = d;
  const fires =
    d.fires == null
      ? ""
      : ` A ${d.width}% stop would have sold it ${d.fires === 0 ? "no times" : d.fires === 1 ? "once" : `${d.fires} times`} in the last ${d.days} trading days.`;
  hint.innerHTML = `<strong>${escapeHtml(ticker)}: ${LEVEL_WORDS[d.level]} volatility</strong>${
    d.typical_daily_move_pct != null ? `, a typical day moves ${euDec1.format(d.typical_daily_move_pct)}%` : ""
  }. ${
    d.level_width > d.width
      ? `Your rule for a new stock: <strong>${d.width}%</strong> below the buy-in, staying there until it is up 25% (then the ${d.level_width}% for ${LEVEL_WORDS[d.level]} swings, following the price).`
      : `Your rule for that level: a <strong>${d.width}%</strong> stop below the buy-in, staying there until it is up 25%.`
  }${fires} You can type over it.`;
  applyStopDefault();
}

function applyStopDefault() {
  if (!stopDefault || stopTyped) return;
  const cost = parseEuNumber(document.getElementById("f-cost").value);
  if (isNaN(cost) || cost <= 0) return;
  const stop = Math.round(cost * (1 - stopDefault.width / 100) * 100) / 100;
  document.getElementById("f-stop").value = toEuInput(stop);
}

function promoteWatchItem(id) {
  const w = watchlist.find((x) => x.id === id);
  if (!w) return;
  // The checklist answers were written at the moment of deciding — they belong on the
  // position, not left behind on a list entry that is about to be deleted.
  const why = [
    w.why,
    w.tradeoff ? `Giving up: ${w.tradeoff}` : "",
    w.drawdown ? `Through a drawdown: ${w.drawdown}` : "",
  ]
    .filter((s) => (s || "").trim())
    .join("\n");
  setPendingPromotion({
    watchId: w.id,
    ticker: w.ticker,
    why,
    source_url: w.source_url,
    riskViewedAt: w.risk_viewed_at,
  });
  showTab("stocks");
  const field = document.getElementById("f-ticker");
  field.value = w.ticker;
  loadStopDefault();
  lookupIsin();
  // Local date, not toISOString(): between midnight and 02:00 in Berlin the UTC date is
  // still yesterday — the same bug that once shifted the weekly table.
  document.getElementById("f-date").value = localToday();
  field.scrollIntoView({ block: "center" });
  document.getElementById("f-shares").focus();
}

// The stop-hit panel's "is this a normal swing?" question, answered with the stock's typical
// daily move so a 0,1% breach can be read against it. Spends one Alpha Vantage call the first
// time a ticker is checked each day (cached after), which is fine for a panel this rare.
async function fillStopSwing(id, ticker) {
  const slot = document.getElementById(`swing-${id}`);
  if (!slot) return;
  try {
    const res = await fetch(`/api/risk/stops/${ticker}`);
    const d = await res.json();
    if (!res.ok || d.error || d.typical_daily_move_pct == null) throw new Error();
    slot.textContent = `(it moves about ${fmtPct(d.typical_daily_move_pct / 100)} on a typical day)`;
  } catch (e) {
    slot.textContent = "(couldn't check its swings right now)";
  }
}

// "Profit expected to fall 28,4% next year" left her asking "from what?", and on DK and VLO
// the answer matters: the base is this year's estimate, itself a spike. So both estimates are
// stated and the % names what it compares. Zacks' figures are in the listing's currency (USD).
// Without a % (a base at or below zero), the two numbers still say what is expected.
function profitPerShareText(result) {
  const a = result.this_fy_est, b = result.next_fy_est, g = result.growth_next_year_pct;
  if (a == null || b == null) return "";
  const usd = (v) => `$${fmt(v)}`;
  const change = g == null ? "" : `, which is a ${g >= 0 ? "rise" : "fall"} of ${fmtPct(Math.abs(g) / 100)}`;
  return `profit per share expected: ${usd(a)} this year → ${usd(b)} next year${change}`;
}

function renderFlag(id, result) {
  const flagsDiv = document.getElementById("flags");
  const existing = document.getElementById(`flag-${id}`);
  if (existing) existing.remove();

  if (result.skipped_manual) return;
  // Old holdings carry no stop, so there is no status line to draw for them.
  if (result.old) return;

  if (result.price_mismatch) {
    const m = result.price_mismatch;
    const note = document.createElement("div");
    note.id = `flag-${id}`;
    note.className = "panel no-trigger";
    note.textContent =
      `${result.ticker}: fetched price ${fmt(m.fetched)} is about ${m.factor}× off your saved ${fmt(m.current)} — ` +
      `likely a different instrument, so it was NOT updated. Click Refresh on that row to keep your price (manual) or accept the fetched one.`;
    flagsDiv.prepend(note);
    return;
  }

  if (result.error) {
    const note = document.createElement("div");
    note.id = `flag-${id}`;
    note.className = "panel flag";
    note.textContent = `${result.ticker}: ${result.error}`;
    flagsDiv.prepend(note);
    return;
  }

  if (result.stop_hit) {
    const gainWord = result.total_gain >= 0 ? "gain" : "loss";
    const holding = (lastHoldings || []).find((h) => h.id === id);
    const hasWhy = !!(holding && holding.why && holding.why.trim());
    let consensusLine = "";
    if (result.analyst_consensus) {
      const c = result.analyst_consensus;
      consensusLine = `<div class="line">Analyst consensus (${c.period}): ${c.strong_buy} strong buy · ${c.buy} buy · ${c.hold} hold · ${c.sell} sell · ${c.strong_sell} strong sell</div>`;
    }
    const stopFlag = document.createElement("div");
    stopFlag.id = `flag-${id}`;
    stopFlag.className = "panel stop-hit";
    stopFlag.innerHTML = `
      <div class="line"><strong>${result.ticker}</strong> — at or below Stop loss</div>
      <div class="line">Current price: ${fmt(result.new_price)} · Stop loss: ${fmt(result.current_stop)} · ${
        result.pct_above_stop < 0
          ? `<span class="price-down">${fmtPct(Math.abs(result.pct_above_stop))} below the stop</span>`
          : "exactly at the stop"
      }</div>
      <div class="line">Estimated ${gainWord}: ${fmt(result.total_gain)} · Estimated tax (26,375%): ${fmt(result.estimated_tax)}</div>
      ${profitPerShareText(result) ? `<div class="line">${(t => t[0].toUpperCase() + t.slice(1))(profitPerShareText(result))}${result.growth_as_of ? ` <span class="subtitle">(Zacks estimate as of ${fmtDate(result.growth_as_of)})</span>` : ""}.</div>` : ""}
      ${consensusLine}
      <div class="line subtitle questions-label">Before acting:</div>
      <ol class="stop-questions">
        <li>Has the reason you bought it changed, or only the price? <a href="#" onclick="openThesisModal('${id}', 'holding'); return false;">${
          hasWhy ? "Read your reasoning" : "No reasoning written yet — add it"
        }</a></li>
        <li>Is this a normal swing for this stock? <span id="swing-${id}" class="subtitle">(checking…)</span></li>
        <li>If you had the cash today, would you buy it at this price?</li>
      </ol>
      <div class="actions">
        <button class="secondary" onclick="resetTrailingStop('${id}', ${result.new_price}, ${result.reset_new_stop})">Reset trailing stop to current price</button>
        <button class="secondary" onclick="document.getElementById('flag-${id}').remove()">Dismiss</button>
      </div>
    `;
    flagsDiv.prepend(stopFlag);
    fillStopSwing(id, result.ticker);
    return;
  }

  // Her rule (2026-12-09): a new stock's stop loss stays 15% under the buy price until it is
  // up 25%. Then it has proven itself, and its stop loss can follow the price at the width
  // for its swings. One offer; nothing changes until she confirms.
  if (result.proven && result.proven_new_stop) {
    const flag = document.createElement("div");
    flag.id = `flag-${id}`;
    flag.className = "panel flag";
    flag.innerHTML = `
      <div class="line"><strong>${result.ticker}</strong> — up ${fmtPct(result.gain_pct)} from your buy price: it has proven itself</div>
      <div class="line">Your rule: its stop loss can now follow the price at ${result.proven_width}% (${LEVEL_WORDS[result.proven_level] || result.proven_level} swings).</div>
      <div class="line">Stop loss: ${fmt(result.current_stop)} → <strong>${fmt(result.proven_new_stop)}</strong></div>
      <div class="actions">
        <button onclick="confirmProven('${id}', ${result.new_price}, ${result.proven_new_stop})">Confirm — I updated the stop at my broker</button>
        <button class="secondary" onclick="document.getElementById('flag-${id}').remove()">Dismiss</button>
      </div>
    `;
    flagsDiv.prepend(flag);
    return;
  }

  // Nothing to decide: no line under the row any more (2026-11-24). Distance to the stop and
  // next year's profit live in the Stop loss and Next year tabs below the table.
  if (!result.triggered) return;

  const flag = document.createElement("div");
  flag.id = `flag-${id}`;
  flag.className = "panel flag";
  flag.innerHTML = `
    <div class="line"><strong>${result.ticker}</strong> — up ${fmtPct(result.pct_move)} vs reference high</div>
    <div class="line">Reference high: ${fmt(result.old_high)} → New price: ${fmt(result.new_price)}</div>
    <div class="line">Current stop: ${fmt(result.current_stop)}</div>
    <div class="line">Suggested new stop: <strong>${fmt(result.suggested_new_stop)}</strong></div>
    <div class="actions">
      <button onclick="confirmHolding('${id}', ${result.new_price}, ${result.suggested_new_stop})">Confirm — I updated the stop at my broker</button>
      <button class="secondary" onclick="document.getElementById('flag-${id}').remove()">Dismiss</button>
    </div>
  `;
  flagsDiv.prepend(flag);
}

async function refreshHolding(id, overridePriceCheck = false) {
  const url = `${API}/${id}/refresh` + (overridePriceCheck ? "?override_price_check=true" : "");
  const res = await fetch(url, { method: "POST" });
  if (!res.ok) {
    const err = await res.json();
    alert(err.detail || "Failed to refresh price.");
    return;
  }
  const result = await res.json();

  if (result.skipped_manual) {
    await render();
    return;
  }

  if (result.price_mismatch) {
    const m = result.price_mismatch;
    const msg =
      `Finnhub returned ${fmt(m.fetched)} EUR for ${result.ticker}, but your saved price is ${fmt(m.current)} EUR — ` +
      `about ${m.factor}× off. This usually means Finnhub is pricing a different instrument than the one you hold ` +
      `(e.g. a US ADR vs. the ordinary share on Trade Republic).\n\n` +
      `OK = keep your own price and stop auto-refreshing this holding (mark as manual).\n` +
      `Cancel = use Finnhub's price anyway.`;
    if (confirm(msg)) {
      await fetch(`${API}/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ manual_price: true }),
      });
      await render();
    } else {
      await refreshHolding(id, true);
    }
    return;
  }

  await render();
  renderFlag(id, result);
}

async function refreshAllPrices() {
  const btn = document.getElementById("refresh-all-btn");
  btn.disabled = true;
  btn.textContent = "Refreshing…";
  try {
    const res = await fetch(`${API}/refresh-all`, { method: "POST" });
    if (!res.ok) {
      const err = await res.json();
      alert(err.detail || "Failed to refresh prices.");
      return;
    }
    const results = await res.json();
    await render();
    for (const result of results) {
      renderFlag(result.id, result);
    }
    await loadPortfolioChart(); // refresh-all recorded a new daily point
    await loadConcentration();
    await loadBreadth();
    await loadMarketCompare();
    await loadWeeklyTable();
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh all prices";
  }
}

async function resetTrailingStop(id, newReferenceHigh, newStopPrice) {
  if (!confirm(`Reset reference high to ${fmt(newReferenceHigh)} and stop loss to ${fmt(newStopPrice)}?`)) return;
  await confirmHolding(id, newReferenceHigh, newStopPrice);
}

async function confirmProven(id, newReferenceHigh, newStopPrice) {
  const res = await fetch(`${API}/${id}/proven`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ new_reference_high: newReferenceHigh, new_stop_price: newStopPrice }),
  });
  if (!res.ok) {
    alert((await res.json()).detail || "Could not save the new stop loss.");
    return;
  }
  document.getElementById(`flag-${id}`)?.remove();
  await render();
}

async function confirmHolding(id, newReferenceHigh, newStopPrice) {
  await fetch(`${API}/${id}/confirm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      new_reference_high: newReferenceHigh,
      new_stop_price: newStopPrice,
    }),
  });
  document.getElementById(`flag-${id}`)?.remove();
  await render();
}

function showTab(name) {
  const tabs = ["stocks", "opportunities", "opportunities-b", "watchlist", "history"];
  for (const t of tabs) {
    document.getElementById(`tab-${t}`).style.display = name === t ? "block" : "none";
    document.getElementById(`tab-btn-${t}`).classList.toggle("active", name === t);
  }
  if (name === "history") loadHistory();
  if (name === "opportunities-b") loadOpportunitiesB();
  if (name === "watchlist") loadWatchlist();
}

const SUB_VIEWS = ["value", "weekly", "together", "market", "nextyear", "stops"];
const SUB_VIEW_KEY = "tradingtool.subview";

// The four "how has it gone" panels share one slot. The data for all four is already loaded
// and cheap to keep — this only changes what is on screen, so switching is instant and
// nothing refetches.
function showSubView(name) {
  for (const v of SUB_VIEWS) {
    const pane = document.getElementById(`sub-${v}`);
    const btn = document.getElementById(`sub-btn-${v}`);
    if (!pane || !btn) continue;
    pane.style.display = v === name ? "block" : "none";
    btn.classList.toggle("active", v === name);
  }
  // Remembering the choice is a convenience, never a requirement: private windows and
  // blocked site data both throw here, and the default view has to survive that.
  try {
    localStorage.setItem(SUB_VIEW_KEY, name);
  } catch (e) {
    /* not worth telling her about */
  }
}

function restoreSubView() {
  let saved = null;
  try {
    saved = localStorage.getItem(SUB_VIEW_KEY);
  } catch (e) {
    saved = null;
  }
  showSubView(SUB_VIEWS.includes(saved) ? saved : "value");
}

let watchlist = [];
let watchRules = null; // GET /api/watchlist/rules, read by watchRuleLine()
let watchSortField = null;
let watchTagFilter = null;
let watchSortDir = 1;

async function loadWatchlist() {
  const res = await fetch("/api/watchlist");
  watchlist = await res.json();
  renderWatchlist();
  loadWatchArchive();
  loadWatchRules();
}

function watchSortBy(field) {
  if (watchSortField === field) {
    watchSortDir *= -1;
  } else {
    watchSortField = field;
    watchSortDir = 1;
  }
  renderWatchlist();
}

function watchSortValue(w, field) {
  if (field === "score") return w.score ? w.score.composite : null;
  if (field === "ticker") return w.ticker.toLowerCase();
  // Sorts bursting names to one end and extended ones to the other, with quiet in between.
  return w[field];
}

function renderWatchlist() {
  const body = document.getElementById("watchlist-body");
  const emptyMsg = document.getElementById("watchlist-empty-msg");
  body.innerHTML = "";
  emptyMsg.style.display = watchlist.length === 0 ? "block" : "none";

  const rows = watchTagFilter
    ? watchlist.filter((w) => watchHashtags(w).includes(watchTagFilter))
    : [...watchlist];
  if (watchSortField) {
    rows.sort((a, b) => {
      const av = watchSortValue(a, watchSortField);
      const bv = watchSortValue(b, watchSortField);
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (av < bv) return -1 * watchSortDir;
      if (av > bv) return 1 * watchSortDir;
      return 0;
    });
  }

  renderWatchTagFilters();
  renderThemeStages();
  renderProfitVsPrice();

  for (const field of ["ticker", "score", "move_1d", "move_1w", "move_3m"]) {
    const el = document.getElementById(`watch-arrow-${field}`);
    if (!el) continue;
    el.textContent = field === watchSortField ? (watchSortDir === 1 ? "▲" : "▼") : "";
  }

  for (const w of rows) {
    const tr = document.createElement("tr");
    const scoreText = w.score ? Math.round(w.score.composite * 100) : "—";
    tr.innerHTML = `
      <td>
        <span class="ticker-name" onclick="showWatchConsensus('${w.id}')">${w.ticker}</span>${watchAiTag(w.ai_business)}
        ${
          w.source_url
            ? `<a class="source-link" href="${escapeHtml(w.source_url)}" target="_blank" rel="noopener noreferrer" title="Open the source you added this from">↗</a>`
            : ""
        }
      </td>
      <td class="nowrap">${w.added_date}${sinceAddedCell(w)}</td>
      <td>${w.current_price != null ? fmt(w.current_price) : "—"}</td>
      <td>${scoreText}</td>
      <td>${coloredPct(w.move_1d)}</td>
      <td>${coloredPct(w.move_1w)}</td>
      <td>${coloredPct(w.move_3m)}</td>
      <td>${zacksCell(w)}</td>
      <td class="watch-note-cell"></td>
      <td>
        <button class="secondary" onclick="openRiskModal('${w.id}')" title="What would buying this put at risk?">Risk</button>
        <button class="secondary" onclick="promoteWatchItem('${w.id}')" title="Move this to your holdings, keeping the note">Bought</button>
        <button class="secondary" onclick="analyzeTicker('${w.ticker}')">Analyze</button>
        <button class="secondary" onclick="refreshWatchItem('${w.id}')">Refresh</button>
        <button class="danger" onclick="removeWatchItem('${w.id}')">Remove</button>
      </td>
    `;
    // A preview that opens the modal, NOT an editable field. This cell used to be a
    // single-line <input> holding the whole note; by 13.09.2026 several were six paragraphs
    // long, and one stray click plus a keystroke would have replaced the lot on blur with no
    // undo. Built as elements rather than innerHTML so the user's own text can never be
    // parsed as markup.
    const noteBtn = document.createElement("button");
    noteBtn.className = "watch-note-preview";
    noteBtn.onclick = () => openThesisModal(w.id, "watch");
    const text = (w.why || "").trim();
    if (text) {
      // The opening line, which is the newest entry now that notes are newest-first.
      const first = text.split("\n").find((l) => l.trim()) || "";
      noteBtn.textContent = first.length > 90 ? first.slice(0, 90) + "…" : first;
      noteBtn.title = "Click to read the whole note";
    } else {
      noteBtn.textContent = "Add a note";
      noteBtn.classList.add("subtitle");
      noteBtn.title = "Nothing written down yet";
    }
    tr.querySelector(".watch-note-cell").appendChild(noteBtn);
    body.appendChild(tr);
    const rule = watchRules && watchRules.rows.find((x) => x.ticker === w.ticker);
    if (rule) {
      tr.classList.add("has-rule-line");
      const sub = document.createElement("tr");
      sub.className = "watch-rule-line";
      sub.innerHTML = `<td></td><td colspan="9">${watchRuleLine(rule)}</td>`;
      body.appendChild(sub);
    }
  }
}

async function saveWatchMeta(id, patch) {
  const res = await fetch(`/api/watchlist/${id}/meta`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const err = await res.json();
    alert(err.detail || "Could not save.");
    await loadWatchlist();
    return;
  }
  Object.assign(
    watchlist.find((x) => x.id === id) || {},
    await res.json()
  );
}

// Hashtags typed inside the free-text "why" are the grouping: one field to write in, and
// a new group is created just by typing one. A separate tag column was tried first and
// dropped — it only pays off if the wording stays consistent by hand.
const HASHTAG_RE = /#[\p{L}\p{N}_-]+/gu;

function watchHashtags(w) {
  return ((w.why || "").match(HASHTAG_RE) || []).map((h) => h.toLowerCase());
}

// How each #tag group is moving, member by member. A tag is her reason for watching (one word:
// #double means "expected to rebound"), so the useful question is which members are doing what
// the tag expects. An earlier version staged the group from averages ("still working",
// "not working", then "falling for a year, still falling"); she found it added only confusion,
// rightly: the average said "still falling" while TOST, one of the three, had risen 12% in
// three months. Naming each member with its own move can't hide that. The 12-month half of the
// old stage went with it; the tag already says why the stock is there.
function moversLine(items) {
  return items
    .filter((i) => typeof i.move_3m === "number")
    .sort((a, b) => b.move_3m - a.move_3m)
    .map((i) => `${i.ticker} ${coloredPct(i.move_3m)}`)
    .join(", ");
}

function risingCount(items) {
  const known = items.filter((i) => typeof i.move_3m === "number");
  const up = known.filter((i) => i.move_3m >= 0).length;
  if (!known.length) return null;
  if (up === known.length) return `all ${known.length} rising lately`;
  if (up === 0) return `none of the ${known.length} rising lately`;
  return `${up} of ${known.length} rising lately`;
}

function renderThemeStages() {
  const host = document.getElementById("watch-theme-stages");
  if (!host) return;
  const groups = new Map();
  for (const w of watchlist) {
    for (const h of new Set(watchHashtags(w))) {
      if (!groups.has(h)) groups.set(h, []);
      groups.get(h).push(w);
    }
  }
  const rows = [];
  for (const [tag, items] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    if (items.length < 2) continue; // one ticker is a stock, not a theme
    const count = risingCount(items);
    if (!count) continue;
    rows.push(
      `<li><strong>${escapeHtml(tag)}</strong> · ${count}<br /><span class="subtitle">Last 3 months: ${moversLine(items)}.</span></li>`
    );
  }
  host.innerHTML = rows.length
    ? `<ul class="checklist-context">${rows.join("")}</ul>`
    : `<p class="subtitle">Tag two or more tickers with the same #tag to see how each of them is moving.</p>`;
}

// Profit against price, as its own table under the watch list rather than two more columns.
// The user's call, and the right one: the table had no profit figure at all, so this was not
// one column being added but a second kind of number arriving beside nine price ones.
//
// Both figures come free from the metrics call fetch_watch_data already makes. Deliberately
// two facts and no verdict — no score, no tick, no ranking of the two groups against each
// other — because "profits grew and people pay less" is a starting point for a question, not
// an answer. The split into two groups is the whole point: it is the one comparison that
// separates a fall worth looking at from a fall that only looks cheap.
function renderProfitVsPrice() {
  const host = document.getElementById("watch-profit-price");
  if (!host) return;

  // A row belongs here if it has ANY of these figures, not all of them. Filtering on the past
  // profit alone dropped exactly the shape most worth seeing: PBF went from a -4,13 loss to a
  // +15,73 profit, so Finnhub cannot compute a growth rate from a negative base and returns
  // nothing — and the whole row vanished, taking its -44% forecast for next year with it. A
  // missing past number should not hide an available future one.
  const FIGURE_FIELDS = [
    "profit_1y_pct",
    "profit_latest_quarter_pct",
    "pay_per_profit_pct",
    "growth_this_year_pct",
    "growth_next_year_pct",
  ];
  const priced = watchlist.filter((w) => FIGURE_FIELDS.some((f) => w[f] != null));
  if (!priced.length) {
    host.innerHTML = `<p class="subtitle">Refresh the watch list to see how each company's profits compare with its price.</p>`;
    return;
  }

  // Sorted by what people pay, so the two groups fall either side of zero on their own.
  // Rows with no comparable figure (profit off a near-zero base) sit at the end rather than
  // being dropped — the profit number is still real and worth seeing.
  const rows = [...priced].sort((a, b) => {
    const av = a.pay_per_profit_pct, bv = b.pay_per_profit_pct;
    if (av == null && bv == null) return 0;
    if (av == null) return 1;
    if (bv == null) return -1;
    return av - bv;
  });

  // Plain text, no colour. Green here would mean "cheaper is good", and that is the one
  // thing this table must not say — the market often pays less for a very good reason, which
  // is the whole cyclical-peak trap. Profit gets the usual up/down colour because more
  // profit is a fact about the company, not a view about the price.
  const cell = (w) => {
    if (w.pay_per_profit_pct != null) return oppFmtPctRaw(w.pay_per_profit_pct);
    return `<span class="subtitle" title="Profit grew from a very low base, so this figure is not meaningful — it is worked out by dividing by that growth.">—</span>`;
  };

  // The forward column is the only one here that is not history. It comes from a Zacks
  // Growth export the user drops in Downloads, so it is blank until that ticker is in one
  // — said plainly on hover rather than left as a bare dash, since "no estimate exists" and
  // "you have not exported this one yet" are different things and only the second is fixable.
  // Both years, because either alone misleads — VLO is +288% this year then -24% next, and
  // the second number on its own reads as a company in trouble rather than one coming off a
  // spike. A blank is a ticker missing from the export, not a missing forecast, so the title
  // says which: only the first is something she can fix.
  const expected = (w, field) =>
    w[field] != null
      ? coloredPct(w[field])
      : `<span class="subtitle" title="Not in a Zacks Growth export yet. Add this ticker to your Zacks portfolio, pick the Growth tab, and export.">—</span>`;

  const reports = (w) => (w.next_report_date ? fmtDate(w.next_report_date) : "—");

  // Blank past-profit figures say why on hover. The common cause is a company whose profit
  // crossed zero — a loss last year, a profit now — which is a recovery, not missing data.
  const pastProfit = (w, field) =>
    w[field] != null
      ? coloredPct(w[field])
      : `<span class="subtitle" title="No year-over-year figure — usually because profit crossed zero (a loss last year), or the company is too new to have a year-ago quarter.">—</span>`;

  const body = rows
    .map(
      (w) =>
        `<tr><td>${escapeHtml(w.ticker)}</td><td>${pastProfit(w, "profit_1y_pct")}</td><td>${pastProfit(
          w,
          "profit_latest_quarter_pct"
        )}</td><td>${cell(w)}</td><td>${expected(w, "growth_this_year_pct")}</td><td>${expected(
          w,
          "growth_next_year_pct"
        )}</td><td>${reports(w)}</td></tr>`
    )
    .join("");

  const missing = watchlist.filter((w) => FIGURE_FIELDS.every((f) => w[f] == null)).map((w) => w.ticker);

  host.innerHTML = `
    <h3>Profits vs. price</h3>
    <p class="subtitle"><strong>Profit, last 4 quarters</strong> — how much more, or less, the company earned per share than in the four quarters before. It is an average, so a company that has just turned still reads as falling. <strong>Profit, latest quarter</strong> — the same comparison for the most recent quarter only. That is the one that shows a turn first. <strong>Pay per €1 of profit</strong> — how much more, or less, people now pay for each €1 of yearly profit. A minus means they pay less than a year ago, which can mean the price has fallen behind the company, or that the market expects profits to drop. <strong>Expected profit</strong> — how much analysts think profit will grow. A forecast, not a fact, and least reliable for companies whose profits swing with commodity prices.</p>
    <p class="subtitle">The two profit columns and the two expectation columns come from <strong>different sources that count profit differently</strong> — the official accounting figure on the left, the analysts' adjusted figure on the right. So read each side's direction, but do not compare their sizes across the middle.</p>
    <table class="consensus-table">
      <tr><th>Ticker</th><th>Profit,<br />last 4 quarters</th><th>Profit,<br />latest quarter</th><th>Pay per €1<br />of profit</th><th>Expected profit,<br />this year</th><th>Expected profit,<br />next year</th><th>Reports</th></tr>
      ${body}
    </table>
    ${
      missing.length
        ? `<p class="subtitle">No profit figures available for ${escapeHtml(missing.join(", "))}.</p>`
        : ""
    }`;
}

// Each watch-list ticker against her own sizing rules (2026-10-11): how much the rules allow,
// and whether it would join the big bloc she has said no new money goes into. Her rules, not
// the tool's — the numbers live in data/sizing_rules.json. Free on load; Check spends one
// Alpha Vantage call per ticker that has no usable prices yet.
async function loadWatchRules() {
  const host = document.getElementById("watch-rules");
  if (!host) return;
  try {
    const res = await fetch("/api/watchlist/rules");
    const d = await res.json();
    if (!res.ok || d.error) {
      host.innerHTML = d.error ? `<p class="subtitle">${escapeHtml(d.error)}</p>` : "";
      return;
    }
    watchRules = d;
    renderWatchRules(d);
    renderWatchlist();
  } catch (e) {
    host.innerHTML = `<p class="subtitle">Couldn't check your rules: ${escapeHtml(e.message || String(e))}</p>`;
  }
}

const ruleEur = (n) => euIntFormat.format(Math.round(n / 10) * 10);

// The rules sentence above the table, the Check button for tickers without enough data, and
// the review line. The per-ticker reading sits under each row (watchRuleLine), at her request
// — a second table repeated every ticker she had just read above it.
// The tickers Check would fetch, kept here rather than written into the button's onclick:
// escapeHtml leaves quotes alone, so a JSON list inside the attribute cut it short and the
// button did nothing at all (found 2026-11-24, when she clicked it and nothing happened).
let watchRulesMissing = [];
let watchRulesNote = ""; // what the last Check did, shown until the next one

// The amount and stop loss every row shares, or null when they differ. Since every new stock
// gets the same 15% stop (09.12.2026), each row read the same amount, "stop loss 15%" and the
// same loss, identical on every line (her note, 13.12.2026). Said once above the table instead;
// a row shows its own only if it differs.
function watchCommonRule(d) {
  const sized = d.rows.filter((row) => row.level);
  if (!sized.length) return null;
  const { amount, width, stop_loss_eur } = sized[0];
  const same = sized.every((row) => Math.round(row.amount) === Math.round(amount) && row.width === width);
  return same ? { amount, width, stop_loss_eur } : null;
}

function renderWatchRules(d) {
  const host = document.getElementById("watch-rules");
  const r = d.rules;
  const common = watchCommonRule(d);
  const missing = d.rows.filter((row) => !row.level || !row.bloc || row.bloc === "too_few_days").map((row) => row.ticker);
  watchRulesMissing = missing;
  const review = d.review.length
    ? ` ${d.review
        .map((h) => `<strong>${escapeHtml(h.ticker)}</strong> (${fmtPct(h.pct / 100)})`)
        .join(", ")} is past your ${r.review_pct}% review line.`
    : "";
  host.innerHTML = `<p class="subtitle"><strong>Your rules:</strong> about ${r.target_pct}% per stock (${ruleEur(
    ((d.money_total ?? d.active_total) * r.target_pct) / 100
  )} today, ${r.target_pct}% of your holdings plus cash)${
    common
      ? `. A new stock's stop loss is ${common.width}% below the buy price: <span class="price-down" title="Before tax. A loss goes into your loss pot and lowers the tax on later profits, so it costs you about a quarter less in the end. A gap overnight can sell below the stop loss.">−${ruleEur(common.stop_loss_eur)}</span> if it fires.`
      : `, less for wild stocks, so a stop loss never loses more than ${ruleEur(r.max_stop_loss_eur)}.`
  }${
    d.bloc
      ? ` No new AI companies. ${escapeHtml(d.bloc.tickers.join(" · "))} move together on price, and the line under each ticker says if it moves with them.`
      : " No new AI companies. The line under each ticker says if its price moves with something you own."
  }${review}</p>${
    missing.length
      ? `<p><button onclick="checkWatchRules()">Check ${missing.length} ${missing.length === 1 ? "ticker" : "tickers"}</button> <span class="subtitle" id="watch-rules-status">${escapeHtml(
          missing.join(" · ")
        )} have no price history yet. Uses ${missing.length} of your 25 daily price lookups.</span></p>`
      : ""
  }${watchRulesNote ? `<p class="subtitle">${watchRulesNote}</p>` : ""}`;
}

// One line under a watch-list row: the amount her rules allow, her stop loss, what she would
// lose if it fired, and whether it joins her AI group. "Stop loss" throughout — the same words
// as the rest of the tool; a second name for the same thing only added confusion.
// A price link that rounds to the 0,50 bar gets three decimals: FET (0,501) "moves with" and
// CRWD (0,496) "leans towards" both read 0,50, which looked like a contradiction (13.12.2026).
const linkEuFormat3 = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 3, maximumFractionDigits: 3 });
function fmtLink(c) {
  return fmt(c) === fmt(0.5) && c !== 0.5 ? linkEuFormat3.format(c) : fmt(c);
}

function watchRuleLine(row) {
  const r = watchRules.rules;
  const parts = [];
  const common = watchCommonRule(watchRules);
  if (row.level && typeof row.worst_fall_3m_pct === "number") {
    // How hard it swings: the one thing that differs per row. Amber only when it fell well
    // past its own sector (her idea, 13.12.2026): against the 15% stop loss 17 of 21 rows were
    // amber, and against the market 20 of 21, so the colour told her nothing.
    const pct = (v) => `${euIntFormat.format(Math.round(v))}%`;
    const past = -row.worst_fall_3m_pct > row.width;
    const hasSector = typeof row.sector_fall_3m_pct === "number";
    const gap = watchRules.sector_fall_gap ?? 10;
    const alone = hasSector && row.worst_fall_3m_pct <= row.sector_fall_3m_pct - gap;
    const why = [
      `Biggest fall from a high to a later low over about 3 months (Lang & Schwarz closes).`,
      hasSector
        ? `Its sector (${row.sector}) fell ${pct(row.sector_fall_3m_pct)} at most over the same days. ${
            alone
              ? `Amber: it fell ${gap}+ points deeper than its sector, so most of the fall was the company's own.`
              : `Close to its sector, so most of the fall was the sector's mood.`
          }`
        : `No sector fund to compare with.`,
      `Bought at that high, your ${row.width}% stop loss would have ${past ? "sold it" : "held"}. A day's low can go deeper than its close.`,
    ].join(" ");
    parts.push(
      `<span class="${alone ? "sig-mid" : ""}" title="${escapeHtml(why)}">${escapeHtml(row.level.toLowerCase())} swings, worst fall in 3 months ${pct(
        row.worst_fall_3m_pct
      )}${hasSector ? `, its sector ${pct(row.sector_fall_3m_pct)}` : ""}</span>`
    );
  }
  if (row.level && common) {
    // Amount and stop loss are said once above the table.
  } else if (row.level) {
    const capped = row.level_width > row.width;
    const stopWhy = capped
      ? `${row.level} swings, but a new stock gets at most ${row.width}% (${row.level_width}% only once it has proven itself).`
      : `${row.level} swings, so your stop loss is ${row.width}%.`;
    const why =
      row.limited_by === "risk"
        ? `${stopWhy} ${ruleEur(row.amount)} × ${row.width}% = ${ruleEur(row.stop_loss_eur)}, the most you want to lose on one stock.`
        : `${r.target_pct}% of your portfolio. ${stopWhy}`;
    parts.push(`Your rules: <strong title="${escapeHtml(why)}">${ruleEur(row.amount)}</strong>`);
    parts.push(`<span title="${escapeHtml(stopWhy)}">stop loss ${row.width}%</span>`);
    parts.push(
      `<span class="price-down" title="Before tax. A loss goes into your loss pot and lowers the tax on later profits, so it costs you about a quarter less in the end. A gap overnight can sell below the stop loss.">−${ruleEur(row.stop_loss_eur)}</span> if it fires`
    );
  } else {
    parts.push(`Your rules: <span class="subtitle">no price history yet. Press Check above the table</span>`);
  }
  // How the price moves, never what the company does. The tool can't tell an AI company
  // from one that only trades like them — KEYS is not AI, yet moves with the AI stocks — so
  // this is information in amber, not a rule breach. Whether a company is AI is her call,
  // and her #tags hold it. The one extra note is a stock moving with something she owns
  // outside that group: PBF with VLO is the DK situation again.
  // Shown only when what it moves with is 25%+ of her holdings (see "small" below), so the
  // share is the point of the line. It leads, the names are on hover (her call, 13.12.2026):
  // each row listed its own holdings, which read as a different block on every row.
  const withList = escapeHtml((row.bloc_with || [row.bloc_closest && row.bloc_closest.ticker]).join(" · "));
  const withPct = Math.round(row.bloc_weight_pct || 0);
  if (row.bloc === "joins" || row.bloc === "moves_with")
    parts.push(`<span class="sig-mid" title="Moves with ${withList}. Strongest: ${escapeHtml(row.bloc_closest.ticker)}, price link ${fmtLink(row.bloc_closest.correlation)} over ${row.bloc_days} days. On a bad day for them it would likely fall too, whatever the company does.">moves with ${withPct}% of your holdings</span>`);
  else if (row.bloc === "leans")
    parts.push(`<span title="Leans towards ${withList}. Strongest: ${escapeHtml(row.bloc_closest.ticker)}, price link ${fmtLink(row.bloc_closest.correlation)} over ${row.bloc_days} days, just under the ${fmt(0.5)} bar. Not one position, but not independent either.">leans towards ${withPct}% of your holdings</span>`);
  else if (row.bloc === "own")
    parts.push(`<span title="Closest: ${escapeHtml(row.bloc_closest.ticker)}, price link ${fmt(row.bloc_closest.correlation)} over ${row.bloc_days} days. Measured against what you own today.">moves on its own</span>`);
  // "small": it moves with something, but that is under 25% of her active money, so it is
  // not named (her call, 02.12.2026). Saying "moves on its own" instead would be untrue.
  else if (row.bloc === "small") {}
  else if (row.bloc === "too_few_days")
    parts.push(`<span class="subtitle">how it moves: ${row.bloc_days} of ${watchRules.min_days || 20} days so far</span>`);
  else if (row.level) parts.push(`<span class="subtitle">how it moves: press Check above the table</span>`);
  // How far it already climbed, against next year's expected profit growth (her rules review,
  // 13.12.2026). Past her line it is amber: wait, or name it as an exception. The growth
  // comparison is information only until there are cases to judge it by.
  if (typeof row.rise_3m_pct === "number") {
    const line = r.max_rise_3m_pct;
    const over = line != null && row.rise_3m_pct > line;
    const g = row.growth_next_pct;
    const wp = (v) => `${v > 0 ? "+" : ""}${euIntFormat.format(Math.round(v))}%`;
    const vsGrowth =
      typeof g === "number"
        ? `, expected profit growth next year ${wp(g)}${row.rise_3m_pct > g && g > 0 ? ": the price already rose more than that" : ""}`
        : "";
    const why = over
      ? `Your line (13.12.2026): a stock up more than ${line}% in 3 months waits, or you name it as an exception. The four buys that had climbed 80% or more (LQDA, STX, HPE, INTC) all fell within a month.`
      : `Lang & Schwarz closes over about 3 months. Your line is ${line}%.`;
    parts.push(
      `<span class="${over ? "sig-mid" : ""}" title="${escapeHtml(why + (typeof g === "number" ? ` Expected growth from your Zacks Growth export of ${fmtDate(row.growth_as_of)}.` : ""))}">${wp(row.rise_3m_pct)} in 3 months${over ? `, over your ${line}% line` : ""}${vsGrowth}</span>`
    );
  }
  return parts.join(" · ");
}

// Shows each step while it runs and says afterwards what worked, so a click is never silent.
async function checkWatchRules() {
  const tickers = [...watchRulesMissing];
  const host = document.getElementById("watch-rules");
  const button = host.querySelector("button");
  const status = document.getElementById("watch-rules-status");
  if (button) button.disabled = true;
  const failed = [];
  for (const [i, t] of tickers.entries()) {
    if (status) status.textContent = `Checking ${t} (${i + 1} of ${tickers.length})…`;
    if (i) await new Promise((r) => setTimeout(r, 1500)); // the free key refuses bursts
    try {
      const res = await fetch(`/api/risk/stop-default/${encodeURIComponent(t)}`);
      if (!res.ok) failed.push(t);
    } catch (e) {
      failed.push(t); // one failed ticker shouldn't stop the rest
    }
  }
  const done = tickers.length - failed.length;
  watchRulesNote = failed.length
    ? `Checked ${done} of ${tickers.length}. No prices for ${escapeHtml(failed.join(" · "))}: the 25 daily lookups may be used up, so try again tomorrow.`
    : `Done: ${escapeHtml(tickers.join(" · "))} checked. Their lines below are filled in.`;
  await loadWatchRules();
}

function renderWatchTagFilters() {
  const host = document.getElementById("watch-tag-filters");
  if (!host) return;
  const counts = new Map();
  for (const w of watchlist) {
    for (const h of new Set(watchHashtags(w))) counts.set(h, (counts.get(h) || 0) + 1);
  }
  if (counts.size === 0) {
    host.innerHTML = `<span class="subtitle">Add #tags in the Why column to group tickers that came from the same idea.</span>`;
    return;
  }
  const chips = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(
      ([h, n]) =>
        `<button class="tag-chip${h === watchTagFilter ? " active" : ""}" onclick="toggleWatchTagFilter('${escapeHtml(
          h
        )}')">${escapeHtml(h)} <span class="subtitle">${n}</span></button>`
    );
  host.innerHTML =
    chips.join("") +
    (watchTagFilter ? `<button class="tag-chip" onclick="toggleWatchTagFilter(null)">clear</button>` : "");
}

function toggleWatchTagFilter(tag) {
  watchTagFilter = watchTagFilter === tag ? null : tag;
  renderWatchlist();
}

function sinceAddedCell(w) {
  // Rows added before entry prices were recorded show the date alone — a placeholder dash
  // just reads as a stray character next to it.
  if (!w.price_at_add || w.current_price == null) return "";
  // Nothing to say on the day it was added: it is 0,0% by definition, and any same-day move
  // is already the 1D column. Local date parts, not toISOString() — that converts to UTC and
  // rolls back a day in Berlin (the bug that shifted the weekly table's dates).
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(
    now.getDate()
  ).padStart(2, "0")}`;
  if (w.added_date === today) return "";
  return " " + coloredPct((w.current_price / w.price_at_add - 1) * 100);
}

function showWatchConsensus(id) {
  const w = watchlist.find((x) => x.id === id);
  renderConsensusModal(
    w ? w.ticker : "",
    w ? w.consensus : null,
    "No analyst consensus data yet — click Refresh on this item."
  );
}

async function addWatchItem() {
  const input = document.getElementById("watch-ticker-input");
  const urlInput = document.getElementById("watch-url-input");
  const whyInput = document.getElementById("watch-why-input");
  const ticker = input.value.trim().toUpperCase();
  if (!ticker) return;
  const btn = document.getElementById("watch-add-btn");
  btn.disabled = true;
  btn.textContent = "Adding…";
  try {
    const res = await fetch("/api/watchlist", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ticker,
        source_url: urlInput.value.trim(),
        why: whyInput.value.trim(),
      }),
    });
    if (!res.ok) {
      const err = await res.json();
      alert(err.detail || "Failed to add ticker.");
      return;
    }
    input.value = "";
    urlInput.value = "";
    // The why text is deliberately left in place: adds come in batches from one source,
    // so the next ticker from the same article keeps its #tag without retyping.
    await loadWatchlist();
  } finally {
    btn.disabled = false;
    btn.textContent = "Add";
  }
}

// Asks which of the three removals this is, because they are not the same thing and the
// archive is worth little if they blur together. Kept to one prompt rather than a modal:
// two of the three answers are one keypress, and a dialog for a delete already existed.
async function removeWatchItem(id) {
  const w = watchlist.find((x) => x.id === id);
  const answer = (
    prompt(
      `Remove ${w ? w.ticker : "this ticker"} from your watch list?\n\n` +
        `Type one:\n` +
        `  r  — rejected: you looked and said no (keeps your note)\n` +
        `  m  — mistake: added by accident, keep nothing\n\n` +
        `Leave blank to cancel.`,
      "r"
    ) || ""
  )
    .trim()
    .toLowerCase();
  if (!answer) return;
  const outcome = answer.startsWith("m") ? "mistake" : answer.startsWith("r") ? "rejected" : null;
  if (!outcome) return;
  await fetch(`/api/watchlist/${id}?outcome=${outcome}`, { method: "DELETE" });
  await loadWatchlist();
}

// Everything the archive keeps is either fixed in time or a frozen pair of prices. There
// is deliberately no score, return or consensus here: those read as current when they are
// a year old, which is the fault that made FET's 2022 consensus dangerous.
const ARCHIVE_OUTCOMES = {
  rejected: { label: "Rejected", cls: "" },
  bought: { label: "Bought", cls: "price-up" },
  mistake: { label: "Mistake", cls: "subtitle" },
};

let watchArchive = [];

// The note is the whole reason the archive exists, and printing it in full was what made the
// panel unusable: these run to thousands of characters, so a handful of removed tickers pushed
// a wall of prose under the watch list. Same fix as the live rows — the cell shows the opening
// line and the modal holds the rest.
function archiveNotePreview(e) {
  const text = (e.why || "").trim();
  if (!text) return "—";
  const first = text.split("\n").find((l) => l.trim()) || "";
  const label = first.length > 90 ? first.slice(0, 90) + "…" : first;
  return `<button class="watch-note-preview" onclick="openThesisModal('${e.id}', 'archive')" title="Click to read the whole note">${escapeHtml(label)}</button>`;
}

async function loadWatchArchive() {
  const host = document.getElementById("watch-archive");
  if (!host) return;
  const res = await fetch("/api/watchlist/archive");
  const entries = (await res.json()) || [];
  watchArchive = entries;
  if (!entries.length) {
    host.innerHTML = "";
    return;
  }

  // The price at removal is fetched at the moment of removal, so this pair normally means
  // exactly what it says. When that fetch couldn't happen (a weekend, or the network was
  // down) the stored price was used instead, and the figure is marked rather than printed
  // plain — an unrefreshed ticker's stored price is its price at add, which would render a
  // real move as a confident 0,0%.
  const since = (e) => {
    if (e.price_at_add == null || e.price_at_remove == null) return "—";
    const pct = coloredPct(((e.price_at_remove / e.price_at_add) - 1) * 100);
    if (!e.price_at_remove_stale) return pct;
    const when =
      typeof e.price_at_remove_stale === "string"
        ? `last refreshed ${fmtDate(e.price_at_remove_stale.slice(0, 10))}`
        : "never refreshed";
    return `${pct} <span class="subtitle" title="No live price could be taken when this was removed (${when}), so this uses the last one stored — the real change may be larger.">?</span>`;
  };

  const rows = [...entries]
    .sort((a, b) => String(b.removed_date).localeCompare(String(a.removed_date)))
    .map((e) => {
      const o = ARCHIVE_OUTCOMES[e.outcome] || ARCHIVE_OUTCOMES.rejected;
      const link = e.source_url
        ? ` <a href="${escapeHtml(e.source_url)}" target="_blank" rel="noopener" title="Open the source">↗</a>`
        : "";
      return `<tr>
        <td>${escapeHtml(e.ticker)}</td>
        <td><span class="${o.cls}">${o.label}</span></td>
        <td>${fmtDate(e.added_date)}</td>
        <td>${fmtDate(e.removed_date)}</td>
        <td>${since(e)}</td>
        <td class="archive-why">${archiveNotePreview(e)}${link}</td>
        <td><button class="danger" onclick="deleteArchiveEntry('${e.id}')">Delete</button></td>
      </tr>`;
    })
    .join("");

  host.innerHTML = `
    <h3>Removed from the watch list</h3>
    <p class="subtitle">What you decided, and what happened to the price between adding and removing it. Kept so a "no" is still worth something later — the row stops being useful long before the thinking does.</p>
    <table class="consensus-table">
      <tr><th>Ticker</th><th>Outcome</th><th>Added</th><th>Removed</th><th>Price change while watched</th><th>Why</th><th></th></tr>
      ${rows}
    </table>`;
}

async function deleteArchiveEntry(id) {
  if (!confirm("Delete this archive entry for good? The note goes with it.")) return;
  await fetch(`/api/watchlist/archive/${id}`, { method: "DELETE" });
  await loadWatchArchive();
}

async function refreshWatchItem(id) {
  await fetch(`/api/watchlist/${id}/refresh`, { method: "POST" });
  await loadWatchlist();
}

async function refreshAllWatchlist() {
  const btn = document.getElementById("watch-refresh-all-btn");
  btn.disabled = true;
  btn.textContent = "Refreshing…";
  try {
    await fetch("/api/watchlist/refresh-all", { method: "POST" });
    await loadWatchlist();
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh all";
  }
}

let lastOppB = [];
let oppBSortField = "composite";
let oppBSortDir = -1;

function oppBSortBy(field) {
  if (oppBSortField === field) {
    oppBSortDir *= -1;
  } else {
    oppBSortField = field;
    oppBSortDir = field === "ticker" || field === "company" ? 1 : -1;
  }
  renderOpportunitiesB();
}

let sectorStrength = {};

async function loadSectorStrength() {
  try {
    const res = await fetch("/api/sectors");
    const data = await res.json();
    sectorStrength = data.sectors || {};
  } catch (e) {
    sectorStrength = {};
  }
}

async function loadOpportunitiesB() {
  await loadSectorStrength();
  const res = await fetch("/api/opportunities-b");
  const data = await res.json();
  lastOppB = data.list || [];
  const status = document.getElementById("oppb-status");
  if (data.generated_at) {
    const d = new Date(data.generated_at);
    status.textContent =
      `${data.passed_filter} of ${data.universe_size} passed · top ${lastOppB.length} shown · ` +
      `${d.toLocaleDateString("de-DE")} ${d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}`;
  } else {
    status.textContent = "Not generated yet";
  }
  renderOpportunitiesB();
}

function sectorCell(sector) {
  if (!sector) return "—";
  const s = sectorStrength[sector];
  if (!s || !s.rank) return sector;
  const cls = s.rank <= s.total / 3 ? "price-up" : s.rank > (2 * s.total) / 3 ? "price-down" : "";
  return `${sector} <span class="${cls}">#${s.rank}</span>`;
}

// Her rule: AI when more than half of sales are AI; "Supplier" when at least a third come from AI or
// data-centre buyers (02.12.2026). The figure behind each answer is on hover,
// so a "No" on a company like ADI (about a fifth AI) doesn't read as "nothing to do with AI".
function aiBusinessCell(a) {
  if (!a) return `<span class="subtitle" title="Not checked yet">?</span>`;
  const title = `${a.note} Checked ${a.checked.split("-").reverse().join(".")}.`;
  return `<span title="${escapeHtml(title)}">${a.ai ? "<strong>Yes</strong>" : a.supplier ? "Supplier" : "No"}</span>`;
}

// The watch list's version: a small tag beside the ticker, only where it says something.
// "AI" when her rule counts it, "AI?" when nobody has read the company's reports yet, and
// nothing for a company checked and found not AI — a "No" on every row would be noise.
// Business only. An "AI(!)" tag for price moving with her AI holdings was removed on
// 02.12.2026, her words: "we are mixing moving together and biz". How the price moves is
// said once, on the rules line under the row ("moves with X, N% of your holdings").
function watchAiTag(a) {
  if (!a) return ` <span class="ai-tag unchecked" title="Not checked yet: is more than half of its sales from AI?">AI?</span>`;
  const checked = `Checked ${a.checked.split("-").reverse().join(".")}.`;
  if (a.ai) return ` <span class="ai-tag" title="${escapeHtml(`${a.note} ${checked}`)}">AI</span>`;
  // Her second kind (02.12.2026): not AI itself, but at least a third of sales come from AI
  // or data-centre buyers, so an AI slowdown would hit it hard (APH).
  if (a.supplier) return ` <span class="ai-tag" title="${escapeHtml(`${a.note} ${checked}`)}">AI supplier</span>`;
  return "";
}

function renderOpportunitiesB() {
  const body = document.getElementById("opportunities-b-body");
  const rows = [...lastOppB];
  rows.sort((a, b) => {
    let av = a[oppBSortField];
    let bv = b[oppBSortField];
    if (typeof av === "string") {
      av = av.toLowerCase();
      bv = bv.toLowerCase();
    }
    if (av < bv) return -1 * oppBSortDir;
    if (av > bv) return 1 * oppBSortDir;
    return 0;
  });

  for (const f of ["ticker", "company", "composite", "conviction", "drift", "move_1w", "move_3m"]) {
    const el = document.getElementById(`oppb-arrow-${f}`);
    if (el) el.textContent = f === oppBSortField ? (oppBSortDir === 1 ? "▲" : "▼") : "";
  }

  body.innerHTML = "";
  document.getElementById("oppb-empty-msg").style.display = rows.length ? "none" : "block";
  for (const r of rows) {
    const tr = document.createElement("tr");
    const driftCls = r.drift > 0 ? "price-up" : r.drift < 0 ? "price-down" : "";
    const driftSym = r.drift > 0 ? "▲ improving" : r.drift < 0 ? "▼ cooling" : "flat";
    tr.innerHTML = `
      <td><span class="ticker-name" onclick="showConsensusForB('${r.ticker}')">${r.ticker}</span></td>
      <td>${r.company || "—"}</td>
      <td>${sectorCell(r.sector)}</td>
      <td>${aiBusinessCell(r.ai_business)}</td>
      <td><strong>${Math.round(r.composite * 100)}</strong></td>
      <td>${consensusLabel(r.consensus_avg)} <span class="subtitle">(${r.consensus.strongBuy} SB / ${r.n})</span></td>
      <td>${r.beats != null ? r.beats + "/" + r.beats_total : "—"}</td>
      <td class="${driftCls}">${driftSym}</td>
      <td>${coloredPct(r.move_1w)}</td>
      <td>${coloredPct(r.move_3m)}</td>
      <td>${r.also_zacks_1 ? '<span class="zacks-rank-1">✓</span>' : "—"}</td>
      <td><button class="secondary" onclick="analyzeTicker('${r.ticker}')">Analyze</button></td>
    `;
    body.appendChild(tr);
  }
}

function showConsensusForB(ticker) {
  const r = lastOppB.find((x) => x.ticker === ticker);
  const c = r
    ? {
        period: r.period,
        strong_buy: r.consensus.strongBuy,
        buy: r.consensus.buy,
        hold: r.consensus.hold,
        sell: r.consensus.sell,
        strong_sell: r.consensus.strongSell,
        average: r.consensus_avg,
      }
    : null;
  renderConsensusModal(ticker, c, "No consensus data.");
}

async function refreshSectors() {
  if (!confirm("This pulls 3-month history for the 11 sector ETFs (~2.5 min, throttled for Alpha Vantage). Start now?")) return;
  const btn = document.getElementById("sectors-refresh-btn");
  btn.disabled = true;
  btn.textContent = "Refreshing sectors…";
  try {
    const res = await fetch("/api/sectors/refresh", { method: "POST" });
    if (!res.ok) {
      const err = await res.json();
      alert(err.detail || "Failed to refresh sectors.");
      return;
    }
    const data = await res.json();
    await loadSectorStrength();
    renderOpportunitiesB();
    const n = Object.keys(data.sectors || {}).length;
    alert(`Sector strength updated — ${n} of 11 sectors ranked${n < 11 ? " (Alpha Vantage daily cap may have limited the rest — try again tomorrow)" : ""}.`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh sectors (~2.5 min)";
  }
}

async function refreshOpportunitiesB() {
  if (!confirm("This scans all ~500 S&P 500 names (one analyst-rating call each) and takes about 10 minutes. Start now?")) return;
  const btn = document.getElementById("oppb-refresh-btn");
  btn.disabled = true;
  btn.textContent = "Scanning… (~10 min)";
  try {
    const res = await fetch("/api/opportunities-b/refresh", { method: "POST" });
    if (!res.ok) {
      const err = await res.json();
      alert(err.detail || "Failed to refresh Opportunities B.");
      return;
    }
    const data = await res.json();
    await loadOpportunitiesB();
    alert(`Opportunities B updated — ${data.passed_filter} names passed the filter, top ${data.list.length} shown.`);
  } finally {
    btn.disabled = false;
    btn.textContent = "Refresh (~10 min)";
  }
}

function parseEuNumber(str) {
  if (typeof str !== "string") return NaN;
  str = str.trim();
  if (!str) return NaN;
  const commaCount = (str.match(/,/g) || []).length;
  const dotCount = (str.match(/\./g) || []).length;

  // Two or more separators: the LAST one is the decimal point and everything
  // before it is thousands grouping. Covers EU "2.345,67", US "2,345.67", and the
  // malformed-but-common all-one-separator forms "2,345,67" / "2.345.67" -> 3640.76.
  // Exception: if the separators are all the same character AND the final group is
  // a full 3-digit block, it's pure grouping with no decimals ("1.234.567" -> 1234567).
  if (commaCount + dotCount >= 2) {
    const lastSep = Math.max(str.lastIndexOf(","), str.lastIndexOf("."));
    const mixed = commaCount > 0 && dotCount > 0;
    const lastGroupLen = str.length - lastSep - 1;
    if (!mixed && lastGroupLen === 3) {
      return parseFloat(str.replace(/[.,]/g, ""));
    }
    const intPart = str.slice(0, lastSep).replace(/[.,]/g, "");
    const decPart = str.slice(lastSep + 1).replace(/[.,]/g, "");
    return parseFloat(intPart + "." + decPart);
  }

  // Single comma → decimal separator.
  if (commaCount === 1) {
    return parseFloat(str.replace(",", "."));
  }
  // Single dot followed by exactly 3 digits is almost certainly EU thousands
  // grouping typed without cents ("3.155" meaning 3155), not three decimal places.
  if (dotCount === 1) {
    const parts = str.split(".");
    if (parts[1].length === 3) return parseFloat(parts.join(""));
  }
  return parseFloat(str);
}

let sellingId = null;

// Refresh a single holding's price without rendering flags or firing the
// mismatch/manual prompts — used to freshen the price behind sell/edit so the
// sanity check compares against a current figure. Returns the latest holding.
async function refreshHoldingPriceQuiet(id) {
  try {
    await fetch(`${API}/${id}/refresh`, { method: "POST" });
  } catch (e) {
    /* keep last known price on any failure */
  }
  const holdings = await fetchHoldings();
  lastHoldings = holdings;
  return holdings.find((x) => x.id === id);
}

async function sellHolding(id) {
  let h = lastHoldings.find((x) => x.id === id);
  if (!h) return;
  sellingId = id;
  document.getElementById("sell-modal-title").textContent = `Sell ${h.ticker}`;
  document.getElementById("sell-shares").value = toEuInput(h.shares);
  document.getElementById("sell-total").value = "";
  const now = new Date();
  document.getElementById("sell-date").value = now.toISOString().slice(0, 10);
  document.getElementById("sell-time").value = now.toTimeString().slice(0, 5);
  document.getElementById("sell-preview").textContent = "";
  ["sell-gain", "sell-tax-paid", "sell-cash", "sell-allow", "sell-pot", "sell-other"].forEach(
    (f) => (document.getElementById(f).value = "")
  );
  document.getElementById("sell-checks").innerHTML = "";
  document.getElementById("sell-done").innerHTML = "";
  document.getElementById("sell-form").style.display = "";
  // Trade Republic's screens and cash only; another bank's figures are typed.
  const onTR = isMainBroker(h);
  document.getElementById("sell-cash-box").style.display = onTR ? "" : "none";
  document.getElementById("sell-screens").style.display = onTR ? "" : "none";
  if (onTR) mountScreens("sell-screens", "sale", fillSellFromScreens);
  sellBefore = await figuresBefore(h);
  const ref = document.getElementById("sell-ref-price");
  ref.textContent = h.manual_price
    ? `Current price: ${fmt(h.current_price)} (manual)`
    : `Current price: ${fmt(h.current_price)} — refreshing…`;
  document.getElementById("sell-modal").style.display = "flex";

  if (!h.manual_price) {
    const fresh = await refreshHoldingPriceQuiet(id);
    // only apply if this modal is still the one open for this holding
    if (fresh && sellingId === id) {
      h = fresh;
      ref.textContent = `Current price: ${fmt(fresh.current_price)}`;
      updateSellPreview();
    }
  }
}

function closeSellModal() {
  document.getElementById("sell-modal").style.display = "none";
  sellingId = null;
}

// ---- Trade Republic's screens: drop them in, Claude reads the numbers, nothing saves until
// Confirm. See screens.py. ----
const MAIN_BROKER = "Trade Republic";
const SCREEN_SLOTS = {
  sale: [
    { key: "sale", label: "The sale" },
    { key: "sale_tax", label: "Its Tax screen (tap Tax on the sale)" },
    { key: "cash", label: "Cash" },
    { key: "tax_overview", label: "Tax overview (Profile, then Tax)", cut: true },
  ],
  buy: [
    { key: "buy", label: "The purchase" },
    { key: "cash", label: "Cash" },
  ],
};
// The Tax overview has the tax ID in this top part, with the figures below it. The browser
// removes it, so it never reaches the server, and the preview shows what will be sent.
const SCREEN_CUT_TOP = 0.33;
const SCREEN_MAX_EDGE = 1568;
// The Tax overview put under another label is sent uncut, tax ID and all (25.11.2026: it was,
// under "Its Tax screen"). So each image is compared here, in the browser, with the Tax overview
// of this sale and with the last one that was read. Only a 24 × 48 grey blur of its lower part
// is remembered, too small to read. The bottom is left out: many screens share black buttons there.
const SCREEN_SIG = { w: 24, h: 48, from: 0.42, to: 0.85, key: "taxOverviewSig" };
const SCREEN_SAME = 0.6; // measured 25.11: the same screen with other amounts 0,87, other screens at most 0,16
const screenState = {};
let sellBefore = { cash: null, tax: null };

function isMainBroker(h) {
  return !h || !h.broker || h.broker === MAIN_BROKER;
}

async function figuresBefore(h) {
  try {
    const [cash, tax] = await Promise.all([
      fetch("/api/cash").then((r) => r.json()),
      fetch("/api/tax-settings").then((r) => r.json()),
    ]);
    return { cash: cash.entered ? cash.amount : null, tax: (tax && h && tax[h.broker || MAIN_BROKER]) || null };
  } catch (e) {
    return { cash: null, tax: null };
  }
}

// A set with a cut image keeps its button: that pause is the chance to check the tax ID is gone
// before anything leaves the machine. Any other set reads itself once every screen is in.
function screensReadThemselves(kind) {
  return !SCREEN_SLOTS[kind].some((s) => s.cut);
}

function renderReadButton(panelId) {
  const state = screenState[panelId];
  const box = document.getElementById(`${panelId}-read`);
  if (screensReadThemselves(state.kind)) return;
  const cutAdded = SCREEN_SLOTS[state.kind].some((s) => s.cut && state.blobs[s.key]);
  // A plain button with the check as its own line: worded as a question, the button was missed.
  box.innerHTML =
    (cutAdded ? `<div class="subtitle">Check your tax ID isn't showing in the Tax overview above.</div>` : "") +
    `<button onclick="readScreens('${panelId}')">Send to Anthropic and read</button>`;
}

function mountScreens(panelId, kind, onRead) {
  screenState[panelId] = { kind, blobs: {}, taken: {}, sigs: {}, allowed: {}, read: null, onRead, readToken: 0 };
  const intro = screensReadThemselves(kind)
    ? "Add these screens from Trade Republic. As soon as all of them are in, they're <strong>sent to Anthropic</strong>, where Claude reads the numbers."
    : "Add these screens from Trade Republic. The button <strong>sends them to Anthropic</strong>, where Claude reads the numbers.";
  const slots = SCREEN_SLOTS[kind]
    .map(
      (s) => `<div class="screen-slot">
        <label>${escapeHtml(s.label)}</label>
        <input type="file" accept="image/*" onchange="pickScreen('${panelId}', '${s.key}', this)" />
        <div id="${panelId}-${s.key}-guard"></div>
        <div id="${panelId}-${s.key}-note"></div>
      </div>`
    )
    .join("");
  document.getElementById(panelId).innerHTML = `<div class="screen-panel">
    <p class="subtitle">${intro} The tool saves nothing until you confirm, and doesn't keep the images.</p>
    <div class="screen-slots">${slots}</div>
    <div id="${panelId}-read"></div>
    <div id="${panelId}-status"></div>
  </div>`;
  renderReadButton(panelId);
}

function afterScreenChange(panelId) {
  const state = screenState[panelId];
  renderReadButton(panelId);
  const stopped = guardScreens(panelId);
  if (stopped.length) {
    // Also cancels a read still running for the set as it was before this change.
    state.readToken++;
    document.getElementById(`${panelId}-status`).innerHTML = GUARD_STATUS;
    return;
  }
  if (!screensReadThemselves(state.kind)) {
    const status = document.getElementById(`${panelId}-status`);
    if (status.innerHTML === GUARD_STATUS) status.innerHTML = "";
    return;
  }
  const missing = SCREEN_SLOTS[state.kind].filter((s) => !state.blobs[s.key]).map((s) => s.label);
  if (!missing.length) {
    readScreens(panelId);
    return;
  }
  // Also cancels a read still running for the set as it was before this change.
  state.readToken++;
  document.getElementById(`${panelId}-status`).innerHTML = Object.keys(state.blobs).length
    ? `<div class="subtitle">Still needed: ${escapeHtml(missing.join(", "))}.</div>`
    : "";
}

const GUARD_STATUS = `<div class="sell-warn">Nothing was sent. Check the screen marked ⚠ above first.</div>`;

function storedTaxSig() {
  try {
    const sig = JSON.parse(localStorage.getItem(SCREEN_SIG.key));
    return Array.isArray(sig) && sig.length === SCREEN_SIG.w * SCREEN_SIG.h ? sig : null;
  } catch (e) {
    return null;
  }
}

function rememberTaxSig(state) {
  const overview = state.read && state.read.tax_overview;
  if (!state.sigs.tax_overview || !overview || !has(overview.pot_stocks)) return;
  try {
    localStorage.setItem(SCREEN_SIG.key, JSON.stringify(state.sigs.tax_overview));
  } catch (e) {
    // Only this session's comparison works then.
  }
}

// The lower part of the screen as a tiny grey picture, used to tell one kind of screen from another.
function screenSig(bitmap) {
  const canvas = document.createElement("canvas");
  canvas.width = SCREEN_SIG.w;
  canvas.height = SCREEN_SIG.h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.imageSmoothingQuality = "high";
  const top = bitmap.height * SCREEN_SIG.from;
  ctx.drawImage(bitmap, 0, top, bitmap.width, bitmap.height * SCREEN_SIG.to - top, 0, 0, SCREEN_SIG.w, SCREEN_SIG.h);
  const d = ctx.getImageData(0, 0, SCREEN_SIG.w, SCREEN_SIG.h).data;
  const out = [];
  for (let i = 0; i < d.length; i += 4) out.push(Math.round((d[i] + d[i + 1] + d[i + 2]) / 3));
  return out;
}

function sigMatch(a, b) {
  const mean = (x) => x.reduce((t, v) => t + v, 0) / x.length;
  const ma = mean(a);
  const mb = mean(b);
  let ab = 0, aa = 0, bb = 0;
  a.forEach((v, i) => {
    ab += (v - ma) * (b[i] - mb);
    aa += (v - ma) ** 2;
    bb += (b[i] - mb) ** 2;
  });
  return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
}

// Which images look like the Tax overview under a label that isn't cut. Runs before every send.
function guardScreens(panelId) {
  const state = screenState[panelId];
  const known = [state.sigs.tax_overview, storedTaxSig()].filter(Boolean);
  const hasOwnPlace = SCREEN_SLOTS[state.kind].some((s) => s.cut);
  return SCREEN_SLOTS[state.kind].filter((s) => {
    const sig = state.sigs[s.key];
    const stop = !s.cut && sig && !state.allowed[s.key] && known.some((k) => sigMatch(sig, k) >= SCREEN_SAME);
    document.getElementById(`${panelId}-${s.key}-guard`).innerHTML = stop
      ? `<div class="sell-warn">⚠ This looks like your Tax overview, which shows your tax ID. Choose ${
          hasOwnPlace ? "the right screen here; the overview goes last" : "another screen"
        }. <button class="secondary" onclick="allowScreen('${panelId}', '${s.key}')">It's a different screen</button></div>`
      : "";
    return stop;
  });
}

function allowScreen(panelId, key) {
  screenState[panelId].allowed[key] = true;
  afterScreenChange(panelId);
}

async function pickScreen(panelId, key, input) {
  const state = screenState[panelId];
  const slot = SCREEN_SLOTS[state.kind].find((s) => s.key === key);
  const note = document.getElementById(`${panelId}-${key}-note`);
  delete state.blobs[key];
  delete state.taken[key];
  delete state.sigs[key];
  delete state.allowed[key];
  note.innerHTML = "";
  const file = input.files[0];
  if (file) {
    try {
      const { blob, sig } = await prepareScreen(file, slot.cut ? SCREEN_CUT_TOP : 0);
      state.blobs[key] = blob;
      state.sigs[key] = sig;
      // The file keeps the moment the screenshot was taken, so a screen saying "Today" and
      // uploaded the next morning is dated the day it was taken (TTWO, 13.11). Local date parts.
      if (file.lastModified) {
        const d = new Date(file.lastModified);
        state.taken[key] = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      }
      note.innerHTML = `<img src="${URL.createObjectURL(blob)}" alt="" />${
        slot.cut ? `<div class="subtitle">Top cut off. Check your tax ID isn't showing.</div>` : ""
      }`;
    } catch (e) {
      note.innerHTML = `<div class="sell-warn">This image can't be opened here. Try a PNG or JPEG.</div>`;
    }
  }
  // The window may have been closed and reopened while the image was being prepared.
  if (screenState[panelId] === state) afterScreenChange(panelId);
}

async function prepareScreen(file, cutTop) {
  const bitmap = await createImageBitmap(file);
  const top = Math.round(bitmap.height * cutTop);
  const height = bitmap.height - top;
  const scale = Math.min(1, SCREEN_MAX_EDGE / Math.max(bitmap.width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(height * scale);
  canvas.getContext("2d").drawImage(bitmap, 0, top, bitmap.width, height, 0, 0, canvas.width, canvas.height);
  const sig = screenSig(bitmap);
  bitmap.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve({ blob: b, sig }) : reject(new Error("no image"))), "image/jpeg", 0.92)
  );
}

async function readScreens(panelId) {
  const state = screenState[panelId];
  const status = document.getElementById(`${panelId}-status`);
  const keys = Object.keys(state.blobs);
  if (!keys.length) {
    status.innerHTML = `<div class="sell-warn">Add at least one screen first.</div>`;
    return;
  }
  if (guardScreens(panelId).length) {
    status.innerHTML = GUARD_STATUS;
    return;
  }
  const form = new FormData();
  keys.forEach((k) => form.append(k, state.blobs[k], `${k}.jpg`));
  form.append("taken", JSON.stringify(state.taken));
  status.innerHTML = `<div class="subtitle">Sending to Anthropic and reading…</div>`;
  // A slower reply for screens since replaced, or for a window since reopened, must not fill the form.
  const token = ++state.readToken;
  const stale = () => screenState[panelId] !== state || token !== state.readToken;
  // A set that reads itself has no button, so a failed read needs its own way to try again.
  const retry = screensReadThemselves(state.kind)
    ? ` <button class="secondary" onclick="readScreens('${panelId}')">Try again</button>`
    : "";
  try {
    const res = await fetch("/api/screens/read", { method: "POST", body: form });
    const body = await res.json().catch(() => ({}));
    if (stale()) return;
    if (!res.ok) {
      status.innerHTML = `<div class="sell-warn">${escapeHtml(
        typeof body.detail === "string" ? body.detail : "The screens couldn't be read. You can type the numbers."
      )}${retry}</div>`;
      return;
    }
    state.read = body;
    rememberTaxSig(state);
    const missing = SCREEN_SLOTS[state.kind].filter((s) => !state.blobs[s.key]).map((s) => s.label);
    status.innerHTML =
      `<div class="subtitle">Read. Check the numbers below before you confirm.</div>` +
      (body.problems || []).map((p) => `<div class="sell-warn">⚠ ${escapeHtml(p)}</div>`).join("") +
      (missing.length ? `<div class="subtitle">Not added: ${escapeHtml(missing.join(", "))}.</div>` : "");
    state.onRead(body);
  } catch (e) {
    if (stale()) return;
    status.innerHTML = `<div class="sell-warn">The screens couldn't be read. You can type the numbers.${retry}</div>`;
  }
}

function sameCompany(asset, h) {
  if (!asset || !h) return true;
  const a = asset.trim().toLowerCase();
  if (a === h.ticker.toLowerCase()) return true;
  // A ticker outside the S&P 500 file has no company name to compare with.
  if (!h.company || h.company === h.ticker) return true;
  const first = (name) => companyWords(name)[0];
  if (first(a) && first(a) === first(h.company)) return true;
  // The S&P 500 file turns some names around: "Lilly (Eli)" where Trade Republic says
  // "Eli Lilly & Co". The same words in another order are the same company.
  const x = companyWords(a);
  const y = companyWords(h.company);
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length > 1 && short.every((w) => long.includes(w));
}

const COMPANY_FILLER = ["the", "co", "company", "inc", "corp", "corporation", "plc", "ltd", "and", "class", "a", "b", "c"];
function companyWords(name) {
  const words = name.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const kept = words.filter((w) => !COMPANY_FILLER.includes(w));
  return kept.length ? kept : words;
}

const near = (a, b, within) => Math.abs(a - b) <= within;
const has = (n) => n !== null && n !== undefined && !isNaN(n);
const SALE_GAIN_TOLERANCE = 5; // purchase fees: the bank counts them as cost, older lots here don't
const SCREEN_CENTS_TOLERANCE = 1;
// Only a disagreement inside the trade itself asks again on Confirm. Cash, pots and the ISIN
// stay a line on the form: they have ordinary explanations, and a popup repeating a line the
// form already shows was the "so many warnings" complaint (TTWO, 14.11).
const stopsConfirm = (c) => !c.ok && !c.soft;

// Every number on the form checked against the others, so a typing slip or a misread digit
// shows up before it is saved. Real case: NBIS was recorded after tax, and nothing noticed for
// two weeks. Warnings only; there are real reasons for a difference, and she decides.
function saleChecks(i) {
  const out = [];
  const read = i.read || {};
  const assets = [read.sale && read.sale.asset].filter(Boolean);
  if (i.h && assets.length && !sameCompany(assets[0], i.h)) {
    out.push({ ok: false, text: `This screen is for ${assets[0]}, but you're selling ${i.h.ticker}.` });
  }
  if (i.h && has(i.shares) && i.shares > i.h.shares + 1e-6) {
    out.push({ ok: false, text: `${fmtShares(i.shares)} shares is more than the ${fmtShares(i.h.shares)} you hold.` });
  }

  const toolGain = has(i.total) && has(i.toolCost) ? i.total - i.toolCost : null;
  if (has(i.gain) && has(toolGain)) {
    // A loss typed without its minus is still the same loss.
    const bankGain = i.gain > 0 && toolGain < 0 ? -i.gain : i.gain;
    if (near(bankGain, toolGain, SALE_GAIN_TOLERANCE)) {
      out.push({ ok: true, text: `Profit matches: your bank ${fmt(bankGain)}, the tool ${fmt(toolGain)}.` });
    } else if (has(i.taxPaid) && i.taxPaid > 0 && near(bankGain - toolGain, i.taxPaid, SALE_GAIN_TOLERANCE)) {
      out.push({
        ok: false,
        text: `The total looks like the amount after tax. With the tax added it would be ${fmt(i.total + i.taxPaid)}. It should be shares × price − fee.`,
      });
    } else {
      out.push({ ok: false, text: `Your bank's profit is ${fmt(bankGain)}, the tool's is ${fmt(toolGain)}. Check the shares and the total.` });
    }
  } else if (!has(i.gain) && has(toolGain) && read.sale && has(read.sale.performance)) {
    // No Tax screen: the sale screen's Performance, which leaves out the sale fee (WST, 14.12).
    const fee = has(read.sale.fee) ? read.sale.fee : 1;
    const screenGain = read.sale.performance - fee;
    out.push(
      near(screenGain, toolGain, SALE_GAIN_TOLERANCE)
        ? { ok: true, text: `Profit matches the sale screen: Performance ${fmt(read.sale.performance)} minus the ${fmt(fee)} fee is ${fmt(screenGain)}, the tool ${fmt(toolGain)}.` }
        : { ok: false, text: `The sale screen's Performance minus the fee is ${fmt(screenGain)}, the tool's profit is ${fmt(toolGain)}. Check the shares and the total.` }
    );
  }

  const taxScreen = read.sale_tax;
  if (taxScreen && has(taxScreen.gross_gain) && has(taxScreen.tax_base) && taxScreen.gross_gain > 0) {
    const used = (taxScreen.pot_stocks_used || 0) + (taxScreen.pot_other_used || 0) + (taxScreen.exemption_used || 0);
    if (!near(taxScreen.gross_gain - used, taxScreen.tax_base, SCREEN_CENTS_TOLERANCE)) {
      out.push({ ok: false, text: `The Tax screen doesn't add up as read: ${fmt(taxScreen.gross_gain)} minus ${fmt(used)} isn't ${fmt(taxScreen.tax_base)}. A digit may be misread.` });
    }
  }

  // What reached the cash account, when the Cash screen's top row is this sale.
  const top = read.cash;
  if (top && has(top.top_amount) && has(i.total) && has(i.taxPaid) && assets.length && top.top_name
      && top.top_name.trim().toLowerCase().split(/\s+/)[0] === assets[0].trim().toLowerCase().split(/\s+/)[0]) {
    const received = i.total - i.taxPaid;
    out.push(
      near(received, top.top_amount, SCREEN_CENTS_TOLERANCE)
        ? { ok: true, text: `Tax matches: total minus tax is the ${fmt(top.top_amount)} that reached your cash.` }
        : { ok: false, text: `Total minus tax is ${fmt(received)}, but ${fmt(top.top_amount)} reached your cash. Check the total and the tax.` }
    );
  }

  if (has(i.cashNow) && has(i.total) && has(i.before && i.before.cash)) {
    const expected = i.before.cash + i.total - (i.taxPaid || 0);
    out.push(
      near(expected, i.cashNow, SCREEN_CENTS_TOLERANCE)
        ? { ok: true, text: `Cash matches: ${fmt(i.before.cash)} plus the money received is ${fmt(i.cashNow)}.` }
        : { ok: false, soft: true, text: `The tool expected ${fmt(expected)} of cash, and the screen shows ${fmt(i.cashNow)}. A dividend, interest, a tax correction or an unrecorded trade could explain it. The screen's figure is saved.` }
    );
  }

  // A profit can only use up what was there. Only for profits: a loss also pays back earlier tax.
  const old = i.before && i.before.tax;
  const usedRead = taxScreen && has(taxScreen.gross_gain) && taxScreen.gross_gain > 0
    ? (taxScreen.pot_stocks_used || 0) + (taxScreen.pot_other_used || 0) + (taxScreen.exemption_used || 0)
    : null;
  if (old && has(usedRead) && has(i.allowance) && has(i.pot) && has(i.other)) {
    const was = (old.allowance_left || 0) + (old.share_loss_pot || 0) + (old.other_loss_pot || 0);
    const now = i.allowance + i.pot + i.other;
    if (!near(was - usedRead, now, SCREEN_CENTS_TOLERANCE)) {
      out.push({ ok: false, soft: true, text: `Losses and allowance: the tool expected ${fmt(was - usedRead)} left, and the screen shows ${fmt(now)}. After a tax correction this screen can be behind, so check it again later.` });
    }
  }
  return out;
}

// Without an ISIN a holding is priced from Finnhub's US quote converted to EUR, not from
// Lang & Schwarz, and nothing on screen says so. The trade screens never show the ISIN, so a
// purchase recorded from them leaves it empty unless she types it (LLY and MSFT, 2026-11-09).
const NO_ISIN_TEXT =
  "No ISIN, so its price will come from a US source converted to EUR, which is less exact than Lang & Schwarz. Trade Republic shows the ISIN in the stock's details.";

function buyChecks(i) {
  const out = [];
  const read = i.read || {};
  if (i.isinMissing) out.push({ ok: false, soft: true, text: NO_ISIN_TEXT });
  if (i.h && read.buy && read.buy.asset && !sameCompany(read.buy.asset, i.h)) {
    out.push({ ok: false, text: `This screen is for ${read.buy.asset}, but you're adding to ${i.h.ticker}.` });
  }
  if (read.buy && has(read.buy.fee) && read.buy.fee > 0 && has(read.buy.total)) {
    out.push({ ok: true, text: `Buy in includes the ${fmt(read.buy.fee)} fee, because your bank counts it as cost.` });
  }
  if (has(i.cashNow) && has(i.spent) && has(i.before && i.before.cash)) {
    const expected = i.before.cash - i.spent;
    out.push(
      near(expected, i.cashNow, SCREEN_CENTS_TOLERANCE)
        ? { ok: true, text: `Cash matches: ${fmt(i.before.cash)} minus ${fmt(i.spent)} is ${fmt(i.cashNow)}.` }
        : { ok: false, soft: true, text: `The tool expected ${fmt(expected)} of cash, and the screen shows ${fmt(i.cashNow)}. A deposit, a dividend, interest or an unrecorded trade could explain it. The screen's figure is saved.` }
    );
  }
  return out;
}

// The two places a purchase is entered: the lots window and the Add holding form.
const BUY_FORMS = {
  lot: { panel: "lot-screens", checks: "lot-checks", shares: "lot-shares", cost: "lot-cost", date: "lot-date", cash: "lot-cash" },
  add: { panel: "add-screens", checks: "add-checks", shares: "f-shares", cost: "f-cost", date: "f-date", cash: "f-cash" },
};
const buyBefore = { lot: { cash: null, tax: null }, add: { cash: null, tax: null } };

function buyInputs(form) {
  const f = BUY_FORMS[form];
  const shares = parseEuNumber(document.getElementById(f.shares).value);
  const cost = parseEuNumber(document.getElementById(f.cost).value);
  const h = form === "lot" ? lastHoldings.find((x) => x.id === lotsHoldingId) : null;
  return {
    h,
    isinMissing: form === "lot" ? !!h && !h.isin : !document.getElementById("f-isin").value.trim(),
    spent: !isNaN(shares) && !isNaN(cost) ? shares * cost : null,
    cashNow: optionalNumber(f.cash),
    read: screenState[f.panel] ? screenState[f.panel].read : null,
    before: buyBefore[form],
  };
}

function renderBuyChecks(form) {
  renderChecks(BUY_FORMS[form].checks, buyChecks(buyInputs(form)));
}

async function startBuyForm(form) {
  const f = BUY_FORMS[form];
  mountScreens(f.panel, "buy", (r) => {
    const buy = r.buy || {};
    if (has(buy.shares)) document.getElementById(f.shares).value = toEuInput(buy.shares);
    // Total over shares, so the fee is in the cost exactly as the bank taxes it.
    if (has(buy.total) && has(buy.shares) && buy.shares > 0) {
      const cost = Math.round((buy.total / buy.shares) * 1e6) / 1e6;
      document.getElementById(f.cost).value = toEuInput(cost);
    }
    if (buy.date) document.getElementById(f.date).value = buy.date;
    if (r.cash && has(r.cash.available)) document.getElementById(f.cash).value = toEuInput(r.cash.available);
    if (form === "add") applyStopDefault();
    renderBuyChecks(form);
  });
  document.getElementById(f.cash).value = "";
  document.getElementById(f.checks).innerHTML = "";
  // Typing the ISIN after the screens were read should clear the warning straight away.
  if (form === "add") {
    document.getElementById("f-isin").oninput = refreshAddChecks;
  }
  buyBefore[form] = await figuresBefore(form === "lot" ? lastHoldings.find((x) => x.id === lotsHoldingId) : { broker: MAIN_BROKER });
}

async function saveCashLine(amount) {
  if (amount === null) {
    return `<span class="sell-warn">Cash not updated, so the tool shows an estimate until you enter it.</span>`;
  }
  try {
    const res = await fetch("/api/cash", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount }),
    });
    if (!res.ok) throw new Error();
    await renderCash();
    return `Uninvested money saved: ${fmt(amount)}.`;
  } catch (e) {
    return `<span class="sell-warn">The cash figure couldn't be saved. Click the number next to the holdings total to enter it.</span>`;
  }
}

async function saveTaxLine(broker, i) {
  if (!i) return `<span class="sell-warn">Allowance and loss pots not updated, so tax estimates may be off. You can enter them in the History tab.</span>`;
  try {
    const res = await fetch(`/api/tax-settings/${encodeURIComponent(broker)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      // No date: the server stamps this moment, so the sale just saved isn't counted again.
      body: JSON.stringify({ allowance_left: i.allowance, share_loss_pot: i.pot, other_loss_pot: i.other }),
    });
    if (!res.ok) throw new Error();
    return `Allowance left ${fmt(i.allowance)}, losses ${fmt(i.pot + i.other)} saved.`;
  } catch (e) {
    return `<span class="sell-warn">Allowance and loss pots couldn't be saved. You can enter them in the History tab.</span>`;
  }
}

let lotsHoldingId = null;
let editingLotIndex = null;

let riskTicker = null;

function openRiskModal(id) {
  const w = watchlist.find((x) => x.id === id);
  if (!w || w.current_price == null) return;
  riskTicker = w;
  document.getElementById("risk-modal-title").textContent = `${w.ticker} — before you buy`;
  document.getElementById("risk-why").value = w.why || "";
  document.getElementById("risk-tradeoff").value = w.tradeoff || "";
  document.getElementById("risk-drawdown").value = w.drawdown || "";
  riskStops = null;
  renderRiskStops();
  renderRiskContext();
  loadRiskStops(false);
  checkOverlap(false);
  document.getElementById("risk-modal").style.display = "flex";
  markRiskViewed(w);
}

// How often a trailing stop of each width would have sold this stock recently. Came out of
// HPE (2026-08): a default 10% stop fired five days after buying, on a stock whose ordinary
// week moves about that much. Filled by the overlap Check (same cached prices), so the width is
// chosen knowing how this stock behaves — a description, not a suggested level.
let riskStops = null;

async function loadRiskStops(spend) {
  const host = document.getElementById("risk-stops");
  if (!host || !riskTicker) return;
  const ticker = riskTicker.ticker;
  if (spend) host.innerHTML = `<p class="subtitle">Checking…</p>`;
  try {
    const res = await fetch(`/api/risk/stops/${ticker}${spend ? "" : "?cached_only=true"}`);
    const d = await res.json();
    if (!riskTicker || riskTicker.ticker !== ticker) return;
    if (!res.ok || d.error) {
      host.innerHTML = `<p class="subtitle">Couldn't check how it swings: ${escapeHtml(d.detail || d.error)}</p>`;
      return;
    }
    riskStops = d.cached ? d : null;
    renderRiskStops();
  } catch (e) {
    host.innerHTML = `<p class="subtitle">Couldn't check how it swings: ${escapeHtml(e.message || String(e))}</p>`;
  }
}

function renderRiskStops() {
  const host = document.getElementById("risk-stops");
  if (!host || !riskTicker) return;
  if (!riskStops) {
    host.innerHTML = "";
    return;
  }
  const times = (n) => (n === 0 ? "never" : n === 1 ? "once" : `${n} times`);
  const parts = Object.entries(riskStops.fires).map(([w, n]) => `${w}% — ${times(n)}`);
  const movesLine = riskStops.typical_moves
    ? typicalMovesText(riskStops.typical_moves)
    : `On a typical day it moves ${fmtPct(riskStops.typical_daily_move_pct / 100)}.`;
  host.innerHTML = `<p>${movesLine} Over the last ${riskStops.days} trading days, a stop following the price up would have sold you out: ${parts.join(
    " · "
  )}.</p><p class="subtitle">Counted on each day's low, since a stop order fires during the day. How it has swung, not how it will.</p>`;
}

function closeRiskModal() {
  document.getElementById("risk-modal").style.display = "none";
  riskTicker = null;
}

// The static half of the pre-buy checklist. These three questions don't change per stock —
// which is exactly why they belong in the interface rather than in a conversation you have to
// remember to start. The adaptive questions ("this is a recovery thesis, so ask about the
// multiple") can't be pre-written and stay a conversation with Claude.
async function saveChecklist() {
  if (!riskTicker) return;
  const patch = {
    why: document.getElementById("risk-why").value,
    tradeoff: document.getElementById("risk-tradeoff").value,
    drawdown: document.getElementById("risk-drawdown").value,
  };
  const res = await fetch(`/api/watchlist/${riskTicker.id}/meta`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    alert((await res.json()).detail || "Could not save.");
    return;
  }
  Object.assign(riskTicker, await res.json());
  await loadWatchlist();
  closeRiskModal();
}

// Answers the tool can supply, so the checklist doesn't ask what it already knows. No
// pass/fail: a tick would read as approval, and this is context, not a verdict.
function renderRiskContext() {
  const host = document.getElementById("risk-context");
  if (!host || !riskTicker) return;
  // Every line here must be about *this* stock. Earlier versions opened with the portfolio's
  // largest bloc and the market's breadth figure, which were identical on every ticker — they
  // read as facts about the stock while being facts about the portfolio, and the Check button
  // already reports both stock-specifically (naming the bloc, and giving the breadth share as
  // the denominator for where this one sits).
  const bits = [];

  // Uses move_3m rather than the momentum object — watch-list rows stopped carrying one when
  // the Momentum column was replaced by 1D/1W/3M.
  if (typeof riskTicker.move_3m === "number" && riskTicker.move_3m <= -20) {
    bits.push(
      `<li>${riskTicker.ticker} is down ${fmtPct(
        Math.abs(riskTicker.move_3m) / 100
      )} over 3 months — buying now is a bet on a turn, not on continuation.</li>`
    );
  }
  for (const tag of watchHashtags(riskTicker)) {
    const peers = watchlist.filter((w) => w.id !== riskTicker.id && watchHashtags(w).includes(tag));
    if (!peers.length) continue;
    const line = moversLine(peers);
    if (line) {
      bits.push(`<li>You tagged it <strong>${escapeHtml(tag)}</strong>, with ${line} over the last 3 months.</li>`);
    }
  }
  if (riskTicker.price_at_add != null && riskTicker.current_price != null) {
    const move = (riskTicker.current_price / riskTicker.price_at_add - 1) * 100;
    bits.push(
      `<li>It has moved ${coloredPct(move)} since you put it on the list on ${riskTicker.added_date}.</li>`
    );
  }
  bits.push(
    `<li id="overlap-slot">Where does it sit, does it move with what you already hold, and how often would a stop have sold it? <button class="secondary" onclick="checkOverlap()">Check</button> <span class="subtitle">uses one Alpha Vantage call the first time each day</span></li>`
  );
  host.innerHTML = `<ul class="checklist-context">${bits.join("")}</ul>`;
}

// Answers the overlap question rather than asking it. Kept behind a button because it spends
// from the 25/day Alpha Vantage budget the first time a ticker is checked on a given day.
// spend=false is the free read on open: it shows a Check that already ran today and leaves
// the button in place otherwise.
async function checkOverlap(spend = true) {
  const slot = document.getElementById("overlap-slot");
  if (!slot || !riskTicker) return;
  const ticker = riskTicker.ticker;
  if (spend) slot.innerHTML = "Checking…";
  try {
    const q = spend ? "" : "?cached_only=true";
    // Both reads share alpha_vantage's per-ticker-per-day cache, so this is one call.
    const [res, posRes] = await Promise.all([
      fetch(`/api/concentration/compare/${ticker}${q}`),
      fetch(`/api/breadth/position/${ticker}${q}`),
    ]);
    const d = await res.json();
    const pos = await posRes.json();
    // The modal may have moved on to another stock while this was loading.
    if (!riskTicker || riskTicker.ticker !== ticker) return;
    if (!spend && (d.cached === false || !res.ok || d.error)) return;
    // Same cached price history, so the stop count is free once this has run.
    if (!riskStops) loadRiskStops(false);
    if (!res.ok || d.error) {
      slot.innerHTML = `<span class="subtitle">Couldn't check: ${d.detail || d.error}</span>`;
      return;
    }
    const top = d.pairs.slice(0, 3).map((p) => `${p.ticker} ${fmt(p.correlation)}`).join(" · ");
    const verdict = d.joins_group
      ? `<span class="price-down">It moves with your ${d.joins_group.join(" · ")} bloc</span>, which would take that group past ${fmtPct(
          d.joins_group_weight_pct / 100
        )} of the portfolio.`
      : d.linked && d.linked.length
      ? `<span>It moves with ${d.linked.join(" · ")}, which you own</span>, but not with a whole group.`
      : d.pairs[0].correlation >= 0.35
      ? `<span>It leans towards your existing holdings without clearly joining them.</span>`
      : `<span class="price-up">It moves largely on its own</span> relative to what you hold.`;
    // Places the stock inside the market figure shown just above, using the same measure.
    let place = "";
    if (posRes.ok && !pos.error && pos.cached !== false && lastBreadth) {
      place = pos.above
        ? `<br /><span class="price-up">It is one of the ${fmtPct(
            lastBreadth.above_50d / 100
          )} that are rising</span> — ${fmtPct(pos.distance_pct / 100)} above its own 50-day average.`
        : `<br /><span class="price-down">It is one of the ${fmtPct(
            1 - lastBreadth.above_50d / 100
          )} that are not rising</span> — ${fmtPct(
            Math.abs(pos.distance_pct) / 100
          )} below its own 50-day average.`;
    }
    const fromCloses = d.source === "closes";
    const src = fromCloses
      ? " of closing prices in euros, the same measure as Move together"
      : d.source === "recorded"
      ? " from prices this tool recorded itself"
      : " from Alpha Vantage (this tool's own recorded prices will replace it once enough days build up)";
    // Calm-day correlation is the easy test; what matters is whether it still holds up on the
    // days your holdings fall together. Raw returns, so the market's own fall counts.
    const dd = d.down_days;
    const down = dd
      ? `<br />On your holdings' ${dd.days_used} worst days (they averaged ${fmtPct(dd.portfolio_avg_pct / 100)}), it averaged ${coloredPct(
          dd.avg_return_pct
        )} and fell on ${dd.fell_on} of ${dd.of_days}.`
      : "";
    slot.innerHTML = `${verdict}${down}${place}<br /><span class="subtitle">Closest: ${top}. Based on ${d.days} shared days${src}${
      d.market_adjusted ? ", with the market's own move subtracted so this measures shared exposure rather than \"both are stocks\"" : ""
    }${fromCloses ? "." : " — a short run, and your holdings are valued in EUR while this is priced in USD, so a little currency movement leaks in."}</span>`;
  } catch (e) {
    if (spend) slot.innerHTML = `<span class="subtitle">Couldn't check: ${e.message || e}</span>`;
  }
}

let thesisHoldingId = null;

// The note is the most valuable thing in this tool and it used to be the least readable:
// on the Watch List it lived in a single-line <input>, which by 13.09.2026 held six-paragraph
// entries. One click into that box and a few keystrokes would have replaced the lot, saving
// on blur, with no undo. So both lists now use this modal, and reading is separated from
// editing — these get read far more often than written, and dropping straight into a textarea
// is how a long note gets accidentally truncated.
//
// Notes are **newest-first**, feed style (the user's call, 13.09.2026). That matters for more
// than reading order: the row preview shows the opening line, so with oldest-first the preview
// showed the oldest thinking forever — TSM's preview would have read "zacks report #ai bubble"
// from 09.08, five entries later.
let thesisTarget = null; // {kind: "holding" | "watch" | "archive", id}

function thesisRecord(target) {
  if (target.kind === "watch") return watchlist.find((x) => x.id === target.id);
  if (target.kind === "archive") return watchArchive.find((x) => x.id === target.id);
  return lastHoldings.find((x) => x.id === target.id);
}

// Each list gets its own title and its own opening line. The intro used to be a fixed string
// about owning a stock, which was already slightly wrong on a watch item and would be plainly
// wrong on an archived one — that note is finished, and telling her to write it is nonsense.
const THESIS_COPY = {
  holding: {
    title: "why you own it",
    intro:
      "Why you own this, and what would tell you the reasoning stopped holding. A year from now the numbers will still be here — this won't be, unless you write it.",
  },
  watch: {
    title: "why you're watching it",
    intro:
      "Why this is worth watching, and what would tell you the reasoning stopped holding. A year from now the numbers will still be here — this won't be, unless you write it.",
  },
  archive: {
    title: "what you wrote while watching it",
    intro:
      "Kept from when this was on your watch list. Read-only: an archived note is a record of what you thought at the time, so it stops changing when the ticker leaves the list.",
  },
};

function openThesisModal(id, kind = "holding") {
  thesisTarget = { kind, id };
  const r = thesisRecord(thesisTarget);
  if (!r) return;
  const copy = THESIS_COPY[kind] || THESIS_COPY.holding;
  document.getElementById("thesis-modal-title").textContent = `${r.ticker} — ${copy.title}`;
  document.getElementById("thesis-intro").textContent = copy.intro;
  document.getElementById("thesis-read-actions").style.display = kind === "archive" ? "none" : "";
  document.getElementById("thesis-url").value = r.source_url || "";
  renderThesisRead(r);
  thesisShowRead();
  document.getElementById("thesis-modal").style.display = "flex";
}

// An entry starts at a paragraph opening with a date (13.09.2026 — …) or a #tag plus a date
// (#screen — added 11.09.2026 …). A date mid-sentence or in brackets is a reference, not a new
// entry. Same rule as the one-off migration that reversed these notes to newest-first, and it
// has to stay in sync with it: entries run to several paragraphs, so splitting on paragraphs
// alone would cut them in half.
const THESIS_ENTRY_START = /^(?:#[\w-]+\s*[—-]\s*)?(?:added\s+)?\d{2}\.\d{2}\.\d{4}\b/;

function splitThesisEntries(text) {
  const entries = [];
  let cur = [];
  for (const para of text.split(/\n\n+/)) {
    if (THESIS_ENTRY_START.test(para.trim()) && cur.length) {
      entries.push(cur);
      cur = [para];
    } else {
      cur.push(para);
    }
  }
  if (cur.length) entries.push(cur);
  return entries;
}

// Escape first, then turn **bold** into real bold — the same order as renderAnalysisText. The
// escape is what keeps this safe: it is the user's own prose, but prose with markdown written
// into it, and raw asterisks throughout make a note harder to read than the emphasis makes it
// easier.
function appendThesisParas(host, paras) {
  for (const para of paras) {
    const el = document.createElement("p");
    el.innerHTML = escapeHtml(para).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    host.appendChild(el);
  }
}

// Only the newest entry is shown; the rest collapse behind a button. These notes are append-only
// and the user predicted the obvious end state — "if we don't trim they will keep growing to the
// point that I can't read it". Collapsing rather than trimming keeps every past decision while
// the note stays as short on screen as the newest entry, however many there are.
function renderThesisRead(r) {
  const host = document.getElementById("thesis-read-body");
  host.innerHTML = "";
  const text = (r.why || "").trim();
  if (!text) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Nothing written down yet.";
    host.appendChild(empty);
    return;
  }

  const entries = splitThesisEntries(text);
  appendThesisParas(host, entries[0]);
  if (entries.length === 1) return;

  const older = document.createElement("div");
  older.style.display = "none";
  for (const e of entries.slice(1)) {
    const rule = document.createElement("hr");
    rule.className = "thesis-entry-rule";
    older.appendChild(rule);
    appendThesisParas(older, e);
  }

  const toggle = document.createElement("button");
  toggle.className = "secondary thesis-older-toggle";
  const n = entries.length - 1;
  toggle.textContent = `Show ${n} older ${n === 1 ? "entry" : "entries"}`;
  toggle.onclick = () => {
    const open = older.style.display !== "none";
    older.style.display = open ? "none" : "";
    toggle.textContent = open
      ? `Show ${n} older ${n === 1 ? "entry" : "entries"}`
      : `Hide older ${n === 1 ? "entry" : "entries"}`;
  };
  host.appendChild(toggle);
  host.appendChild(older);
}

function thesisShowRead() {
  document.getElementById("thesis-read").style.display = "";
  document.getElementById("thesis-edit").style.display = "none";
}

// Adding an entry opens an EMPTY box and prepends on save, so the existing note is never in a
// textarea that could be cleared by accident. Editing the whole thing is still possible, just
// not the default path.
let thesisMode = "append";

function thesisAddEntry() {
  thesisMode = "append";
  const d = new Date();
  const stamp = `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}.${d.getFullYear()}`;
  document.getElementById("thesis-edit-label").textContent = "New entry — it goes to the top of the note";
  const box = document.getElementById("thesis-why");
  box.value = `${stamp} — `;
  document.getElementById("thesis-read").style.display = "none";
  document.getElementById("thesis-edit").style.display = "";
  box.focus();
  box.setSelectionRange(box.value.length, box.value.length);
}

function thesisEditAll() {
  thesisMode = "replace";
  const r = thesisRecord(thesisTarget);
  document.getElementById("thesis-edit-label").textContent = "Editing the whole note";
  document.getElementById("thesis-why").value = (r && r.why) || "";
  document.getElementById("thesis-read").style.display = "none";
  document.getElementById("thesis-edit").style.display = "";
}

function thesisCancelEdit() {
  thesisShowRead();
}

function closeThesisModal() {
  document.getElementById("thesis-modal").style.display = "none";
  thesisTarget = null;
}

async function saveThesis() {
  if (!thesisTarget) return;
  const r = thesisRecord(thesisTarget);
  const typed = document.getElementById("thesis-why").value.trim();
  const existing = ((r && r.why) || "").trim();
  const why =
    thesisMode === "append" ? (typed && existing ? `${typed}\n\n${existing}` : typed || existing) : typed;

  const url = thesisTarget.kind === "watch"
    ? `/api/watchlist/${thesisTarget.id}/meta`
    : `/api/holdings/${thesisTarget.id}/thesis`;
  const res = await fetch(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ why, source_url: document.getElementById("thesis-url").value.trim() }),
  });
  if (!res.ok) {
    const err = await res.json();
    alert(err.detail || "Could not save.");
    return;
  }
  if (thesisTarget.kind === "watch") {
    await loadWatchlist();
    const updated = thesisRecord(thesisTarget);
    if (updated) renderThesisRead(updated);
    thesisShowRead();
  } else {
    closeThesisModal();
    await render();
  }
}

function openLotsModal(id) {
  const h = lastHoldings.find((x) => x.id === id);
  if (!h) return;
  lotsHoldingId = id;
  editingLotIndex = null;
  renderLotsModalBody(h);
  document.getElementById("lot-shares").value = "";
  document.getElementById("lot-cost").value = "";
  document.getElementById("lot-date").value = new Date().toISOString().slice(0, 10);
  document.getElementById("lot-done").innerHTML = "";
  document.getElementById("lots-modal").style.display = "flex";
  startBuyForm("lot");
}

function renderLotsModalBody(h) {
  document.getElementById("lots-modal-title").textContent = `${h.ticker} — purchases (${h.lots.length} lot${h.lots.length > 1 ? "s" : ""})`;
  const rows = h.lots
    .map((lot, i) => {
      if (i === editingLotIndex) {
        return `<tr>
          <td><input id="lot-e-shares-${i}" type="text" inputmode="decimal" value="${toEuInput(lot.shares)}" style="width:110px" /></td>
          <td><input id="lot-e-cost-${i}" type="text" inputmode="decimal" value="${toEuInput(lot.cost_basis)}" style="width:90px" /></td>
          <td><input id="lot-e-date-${i}" type="date" value="${lot.purchase_date}" /></td>
          <td>${fmt(lot.shares * h.current_price)}</td>
          <td><button onclick="saveLot(${i})">Save</button> <button class="secondary" onclick="cancelEditLot()">Cancel</button></td>
        </tr>`;
      }
      return `<tr>
        <td>${fmtShares(lot.shares)}</td>
        <td>${fmt(lot.cost_basis)}</td>
        <td>${lot.purchase_date}</td>
        <td>${fmt(lot.shares * h.current_price)}</td>
        <td>
          <button class="secondary" onclick="editLot(${i})">Edit</button>
          ${h.lots.length > 1 ? `<button class="danger" onclick="removeLot(${i})">Remove</button>` : ""}
        </td>
      </tr>`;
    })
    .join("");
  document.getElementById("lots-modal-body").innerHTML = `
    <p class="subtitle">Oldest lot is sold first (FIFO). Aggregate: <strong>${fmtShares(h.shares)}</strong> shares · avg buy-in <strong>${fmt(h.cost_basis)}</strong>.</p>
    <table class="consensus-table">
      <tr><th>Shares</th><th>Buy in</th><th>Date</th><th>Value now</th><th></th></tr>
      ${rows}
    </table>`;
}

// The lots window, opened at its "Add a purchase" form. Same window as clicking the share
// count, which is for looking; this button names the action so buying more stays findable.
function boughtMore(id) {
  openLotsModal(id);
  document.getElementById("lot-shares")?.focus();
}

function editLot(i) {
  editingLotIndex = i;
  renderLotsModalBody(lastHoldings.find((x) => x.id === lotsHoldingId));
}
function cancelEditLot() {
  editingLotIndex = null;
  renderLotsModalBody(lastHoldings.find((x) => x.id === lotsHoldingId));
}

async function refreshLotsModal() {
  await render();
  const h = lastHoldings.find((x) => x.id === lotsHoldingId);
  if (!h) return closeLotsModal();
  renderLotsModalBody(h);
}

async function saveLot(i) {
  const shares = parseEuNumber(document.getElementById(`lot-e-shares-${i}`).value);
  const cost_basis = parseEuNumber(document.getElementById(`lot-e-cost-${i}`).value);
  const purchase_date = document.getElementById(`lot-e-date-${i}`).value;
  if (isNaN(shares) || shares <= 0 || isNaN(cost_basis) || !purchase_date) {
    alert("Fill in shares, buy-in, and date.");
    return;
  }
  const res = await fetch(`${API}/${lotsHoldingId}/lots/${i}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ shares, cost_basis, purchase_date }),
  });
  if (!res.ok) {
    alert((await res.json()).detail || "Failed to save lot.");
    return;
  }
  editingLotIndex = null;
  await refreshLotsModal();
}

async function removeLot(i) {
  if (!confirm("Remove this lot? Use this only to fix a data-entry mistake — it does NOT record a sale.")) return;
  const res = await fetch(`${API}/${lotsHoldingId}/lots/${i}`, { method: "DELETE" });
  if (!res.ok) {
    alert((await res.json()).detail || "Failed to remove lot.");
    return;
  }
  await refreshLotsModal();
}

async function submitAddLot() {
  const shares = parseEuNumber(document.getElementById("lot-shares").value);
  const cost_basis = parseEuNumber(document.getElementById("lot-cost").value);
  const purchase_date = document.getElementById("lot-date").value;
  if (isNaN(shares) || shares <= 0 || isNaN(cost_basis) || !purchase_date) {
    alert("Fill in shares bought, buy-in, and date.");
    return;
  }
  const cashNow = optionalNumber("lot-cash");
  if (cashNow !== null && isNaN(cashNow)) {
    alert("The cash amount isn't a number. For example: 1.234,56");
    return;
  }
  const buyWarnings = buyChecks(buyInputs("lot")).filter(stopsConfirm).map((c) => c.text);
  if (buyWarnings.length && !confirm(`${buyWarnings.join("\n\n")}\n\nAdd the purchase anyway?`)) return;
  const res = await fetch(`${API}/${lotsHoldingId}/lots`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ shares, cost_basis, purchase_date }),
  });
  if (!res.ok) {
    alert((await res.json()).detail || "Failed to add lot.");
    return;
  }
  document.getElementById("lot-shares").value = "";
  document.getElementById("lot-cost").value = "";
  const spent = shares * cost_basis;
  const cashLine = isMainBroker(lastHoldings.find((x) => x.id === lotsHoldingId)) ? await saveCashLine(cashNow) : "";
  await refreshLotsModal();
  document.getElementById("lot-done").innerHTML = `Purchase added: ${fmt(spent)}.${cashLine ? "<br>" + cashLine : ""}`;
  startBuyForm("lot");
}

function closeLotsModal() {
  document.getElementById("lots-modal").style.display = "none";
  lotsHoldingId = null;
  editingLotIndex = null;
}

// FIFO cost of selling `sharesToSell`, walking oldest lots first — mirrors the
// backend so the preview gain matches what will actually be recorded.
function fifoCost(lots, sharesToSell) {
  const sorted = [...(lots || [])].sort((a, b) => (a.purchase_date < b.purchase_date ? -1 : 1));
  let remaining = sharesToSell;
  let spend = 0;
  for (const lot of sorted) {
    if (remaining <= 1e-9) break;
    const take = Math.min(lot.shares, remaining);
    spend += take * lot.cost_basis;
    remaining -= take;
  }
  return spend;
}

function updateSellPreview() {
  renderSellChecks();
  const preview = document.getElementById("sell-preview");
  const shares = parseEuNumber(document.getElementById("sell-shares").value);
  const total = parseEuNumber(document.getElementById("sell-total").value);

  if (isNaN(shares) || shares <= 0 || isNaN(total)) {
    preview.innerHTML = "";
    return;
  }

  const salePrice = total / shares;
  let line = `= ${fmt(total)} EUR total · ${fmt(salePrice)} EUR/share`;

  const h = lastHoldings.find((x) => x.id === sellingId);
  if (h) {
    const gain = total - fifoCost(h.lots, shares); // FIFO: oldest lots first
    const multi = h.lots && h.lots.length > 1 ? " (FIFO)" : "";
    line += ` · ${gain >= 0 ? "gain" : "loss"} ${fmt(Math.abs(gain))} EUR${multi}`;
  }

  // Soft warning: if the implied per-share price is far from the live price, the
  // Shares sold field is probably wrong (e.g. left at the full holding on a partial
  // sale). Non-blocking — the 10x hard block doesn't catch these smaller mismatches.
  let warn = "";
  if (h && h.current_price && (salePrice > h.current_price * 1.5 || salePrice < h.current_price / 1.5)) {
    warn = `<div class="sell-warn">⚠ ${fmt(salePrice)}/share is far from the current ${fmt(h.current_price)} — check "Shares sold" (did you sell only part of the position?).</div>`;
  }
  preview.innerHTML = `<div>${line}</div>${warn}<div id="sell-tax"></div>`;

  // Tax for exactly what was typed, after a short pause so each keystroke isn't a request.
  // Once the real tax is in the form, an estimate beside it only adds a second number.
  if (!h || document.getElementById("sell-tax-paid").value.trim()) return;
  const token = ++sellTaxToken;
  clearTimeout(sellTaxTimer);
  sellTaxTimer = setTimeout(async () => {
    try {
      const res = await fetch(`/api/holdings/${h.id}/sale-tax?shares=${shares}&total=${total}`);
      const r = res.ok ? await res.json() : null;
      const slot = document.getElementById("sell-tax");
      if (slot && token === sellTaxToken) slot.innerHTML = saleTaxBlock(r, "This sale");
    } catch (e) {
      /* the preview above still stands */
    }
  }, 400);
}
let sellTaxTimer = null;
let sellTaxToken = 0;

function optionalNumber(id) {
  const raw = document.getElementById(id).value.trim();
  return raw ? parseEuNumber(raw) : null;
}

// What the form holds now, read fresh each time because every field can be corrected by hand.
function sellInputs() {
  const h = lastHoldings.find((x) => x.id === sellingId);
  const shares = parseEuNumber(document.getElementById("sell-shares").value);
  return {
    h,
    shares,
    total: parseEuNumber(document.getElementById("sell-total").value),
    toolCost: h && !isNaN(shares) ? fifoCost(h.lots, shares) : null,
    gain: optionalNumber("sell-gain"),
    taxPaid: optionalNumber("sell-tax-paid"),
    cashNow: optionalNumber("sell-cash"),
    allowance: optionalNumber("sell-allow"),
    pot: optionalNumber("sell-pot"),
    other: optionalNumber("sell-other"),
    read: screenState["sell-screens"] ? screenState["sell-screens"].read : null,
    before: sellBefore,
  };
}

function renderSellChecks() {
  renderChecks("sell-checks", saleChecks(sellInputs()));
}

function renderChecks(id, checks) {
  document.getElementById(id).innerHTML = checks
    .map((c) => `<div class="${c.ok ? "screen-ok" : "sell-warn"}">${c.ok ? "✓" : "⚠"} ${escapeHtml(c.text)}</div>`)
    .join("");
}

function fillSellFromScreens(r) {
  const set = (id, v) => {
    if (v != null) document.getElementById(id).value = toEuInput(v);
  };
  const sale = r.sale || {};
  const taxScreen = r.sale_tax || {};
  const overview = r.tax_overview || {};
  set("sell-shares", sale.shares);
  // Not the screen's Total: once the sale screen has a Tax row, that Total is after tax (AMD,
  // 06.11), and before it has one, it is before tax (MU, 05.11). This is before tax either way.
  const total = has(sale.shares) && has(sale.price) && has(sale.fee)
    ? Math.round((sale.shares * sale.price - sale.fee) * 100) / 100
    : null;
  document.getElementById("sell-total").value = total === null ? "" : toEuInput(total);
  if (total === null && r.sale) {
    document.getElementById("sell-screens-status").insertAdjacentHTML(
      "beforeend",
      `<div class="sell-warn">The shares, price or fee couldn't be read, so type the total yourself: shares × price − fee.</div>`
    );
  }
  if (sale.date) document.getElementById("sell-date").value = sale.date;
  if (sale.time) document.getElementById("sell-time").value = sale.time;
  set("sell-gain", taxScreen.gross_gain);
  set("sell-tax-paid", taxScreen.tax_paid);
  set("sell-cash", r.cash && r.cash.available);
  set("sell-allow", overview.allowance_left);
  set("sell-pot", overview.pot_stocks);
  set("sell-other", overview.pot_other);
  updateSellPreview();
}

async function submitSell(overridePriceCheck = false) {
  const shares_sold = parseEuNumber(document.getElementById("sell-shares").value);
  const total_sum = parseEuNumber(document.getElementById("sell-total").value);
  const sell_date = document.getElementById("sell-date").value;
  const sell_time = document.getElementById("sell-time").value;

  if (isNaN(shares_sold) || shares_sold <= 0 || isNaN(total_sum) || total_sum < 0 || !sell_date) {
    alert("Enter shares sold, the sale total before tax, and a sell date.");
    return;
  }
  const i = sellInputs();
  const typed = [i.gain, i.taxPaid, i.cashNow, i.allowance, i.pot, i.other];
  if (typed.some((n) => n !== null && isNaN(n))) {
    alert("One of the amounts isn't a number. For example: 1.234,56");
    return;
  }
  const taxFigures = [i.allowance, i.pot, i.other];
  const someTax = taxFigures.some((n) => n !== null);
  if (someTax && taxFigures.some((n) => n === null)) {
    alert("Enter all three: allowance left, loss pot stocks and loss pot other. Use 0 for an empty one.");
    return;
  }

  if (!overridePriceCheck) {
    const checks = saleChecks(i);
    const warnings = checks.filter(stopsConfirm).map((c) => c.text);
    // With no gross gain, the sale screen's Performance is the check, when it could be read.
    const checkedByScreen = checks.some((c) => c.text.includes("Performance"));
    if (i.gain === null && !checkedByScreen) {
      warnings.push(
        i.read && i.read.sale && !i.read.sale_tax
          ? "The sale screen's Performance couldn't be read and there is no Tax screen (Trade Republic takes a while to show it), so the tool can't check this sale's profit against your bank."
          : "The gross gain or loss field is empty, so the tool can't check this sale's profit against your bank."
      );
    }
    if (warnings.length && !confirm(`${warnings.join("\n\n")}\n\nRecord the sale anyway?`)) return;
  }

  const res = await fetch(`${API}/${sellingId}/sell`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      shares_sold,
      total_sum,
      sell_date,
      sell_time: sell_time || null,
      override_price_check: overridePriceCheck,
      broker_gain: i.gain,
      tax_paid: i.taxPaid,
    }),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const detail = err.detail;
    if (detail && typeof detail === "object" && detail.code === "price_sanity") {
      const msg =
        `This works out to a sale price of ${fmt(detail.sale_price)} EUR/share, ` +
        `but ${detail.ticker} was last around ${fmt(detail.ref_price)} EUR/share — ` +
        `off by more than ${detail.factor}×, which usually means the total sum was mistyped ` +
        `(a comma/period mixup). Record it anyway?`;
      if (confirm(msg)) await submitSell(true);
      return;
    }
    alert(`Failed to record sale: ${typeof detail === "string" ? detail : res.statusText}`);
    return;
  }

  // The sale is saved, so the rest reports what happened rather than stopping.
  const entry = await res.json();
  const lines = [`${entry.ticker} sale recorded: ${fmt(total_sum)} before tax.`];
  if (isMainBroker(i.h)) lines.push(await saveCashLine(i.cashNow));
  lines.push(await saveTaxLine(entry.broker, someTax ? i : null));
  document.getElementById("sell-form").style.display = "none";
  document.getElementById("sell-done").innerHTML = lines.join("<br>");
  await render();
}

function fmtSellDatetime(s) {
  const d = new Date(s);
  if (isNaN(d.getTime())) return s;
  return `${d.toLocaleDateString("de-DE")} ${d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}`;
}

// The allowance is typed in from the bank with a date, and every dividend after that date
// uses part of it. Showing the entered figure, the dividends and what is left keeps the
// subtraction visible, so a figure that moved on its own is never a mystery.
function allowanceRows(b) {
  const d = b.dividends;
  if (!d || !d.paid_eur) return `<tr><td>Allowance left at this bank</td><td>${fmt(b.allowance)} EUR</td></tr>`;
  return `<tr><td>Allowance you entered on ${fmtDate(d.since)}</td><td>${fmt(b.allowance_entered)} EUR</td></tr>
    <tr><td>Dividends paid since (before tax)</td><td class="price-down">−${fmt(d.paid_eur)} EUR</td></tr>
    <tr><td><strong>Allowance left now</strong></td><td><strong>${fmt(b.allowance)} EUR</strong></td></tr>`;
}

// Dividends only change the tax on a sale where there is an allowance to use up, so this
// line appears only at such a bank. It answers the question for a sale planned later in the
// year: how much allowance will still be there by then.
function dividendLine(b) {
  const d = b.dividends;
  if (!d) return "";
  const parts = [];
  if (d.allowance_last_year) {
    parts.push(`The allowance figure is from ${fmtDate(d.since)}. It resets on 1 January — enter this year's from the bank.`);
  }
  if (d.paid.length) {
    parts.push(`Paid since ${fmtDate(d.since)}: ${d.paid.map((x) => `${escapeHtml(x.ticker)} ${fmtDate(x.payment_date)} (${fmt(x.eur)} EUR)`).join(", ")}.`);
  }
  // The subtraction is an estimate (today's dollar rate); the bank's figure is exact. The
  // note goes away by itself once the figure is re-entered with a later date.
  const update = d.paid.length
    ? `<p><strong>Update your allowance:</strong> a dividend has been paid since your figure. Read "allowance left" in the bank's app and enter it under <em>Figures only your bank knows</em>, with today's date.</p>`
    : "";
  if (d.expected.length) {
    const left = b.allowance - d.expected_eur;
    const list = d.expected
      .map((x) => `${escapeHtml(x.ticker)} ${x.estimated ? "around " : ""}${fmtDate(x.payment_date)}`)
      .join(", ");
    parts.push(
      `Still to come this year: about <strong>${fmt(d.expected_eur)} EUR</strong> in dividends (${list}). ${
        left > 0
          ? `A sale after those dates would find about ${fmt(left)} EUR of the allowance left`
          : `They would use up the rest of the allowance — a sale after them gets none`
      }${
        // A sale's profit meets the loss pot first; the allowance only counts past it.
        b.carry_forward > 0 ? `, which only matters once a sale's profit here is bigger than the ${fmt(b.carry_forward)} EUR loss pot.` : "."
      }`
    );
  }
  if (d.missing.length) {
    parts.push(`No dividend data for ${d.missing.map(escapeHtml).join(", ")} — left out of these figures.`);
  }
  if (!parts.length) return "";
  const estimated = d.expected.some((x) => x.estimated)
    ? ` Dates marked "around" are last year's payment dates a year on, until the company announces them.`
    : "";
  return `${update}<p class="subtitle">${parts.join(" ")}${estimated} Amounts before tax, at today's dollar rate.</p>`;
}

// German capital-gains tax nets losses against gains within the year, so a per-sale figure
// is not an estimate of anything — it is the gain taxed as if no loss had happened. The
// column that did that showed hundreds of euros of tax in a year that was a net loss.
function renderSalesSummary(s, settings) {
  const box = document.getElementById("sales-summary");
  if (!box) return;
  if (!s || !s.banks || !s.banks.length) {
    box.innerHTML = "";
    return;
  }
  const allowanceRule = euIntFormat.format(1000);
  const bankBlock = (b) => {
    const entered = settings && settings[b.broker];
    const pot =
      (b.pot_from === "bank"
        ? `<tr><td>Share loss pot the bank reported on ${fmtDate(b.pot_as_of)}</td><td class="price-down">−${fmt(b.share_pot)} EUR</td></tr>`
        : "") +
      (b.other_pot > 0
        ? `<tr><td>Other loss pot (also comes off share profit)</td><td class="price-down">−${fmt(b.other_pot)} EUR</td></tr>`
        : "");
    const rows = b.sales || pot
      ? `<table class="mini-table"><tbody>
          ${b.sales ? `<tr><td>Profit on sales that made money</td><td class="price-up">${fmt(b.gains)} EUR</td></tr>
          <tr><td>Loss on sales that lost money</td><td class="price-down">${fmt(b.losses)} EUR</td></tr>` : ""}
          ${pot}
          <tr><td><strong>Together</strong></td><td><strong>${fmt(b.net)} EUR</strong></td></tr>
          ${allowanceRows(b)}
        </tbody></table>`
      : "";
    const verdict = !entered && b.pot_from !== "bank" && !b.sales
      ? `<p class="subtitle">No sales recorded here and no figures entered yet — enter this bank's loss pot and allowance below.</p>`
      : b.estimated_tax > 0
      ? `<p>Selling here so far would mean roughly <strong>${fmt(b.estimated_tax)} EUR</strong> withheld by the bank.</p>`
      : b.carry_forward > 0
      ? `<p>No tax withheld here. This bank holds <strong>${fmt(b.carry_forward)} EUR</strong> of losses that come off the tax on future gains <em>at this bank</em>.</p>`
      : `<p>No tax withheld here — the gains are inside this bank's allowance.</p>`;
    return `<div class="bank-tax"><strong>${escapeHtml(b.broker)}</strong>${b.sales ? ` <span class="subtitle">· ${b.sales} sales in ${s.year}</span>` : ""}${rows}${verdict}${dividendLine(b)}</div>`;
  };

  const c = s.combined;
  const across = s.banks.length > 1
    ? `<p><strong>After your tax return:</strong> ${
        c.estimated_tax > 0
          ? `all banks together come to ${fmt(c.net)} EUR, roughly <strong>${fmt(c.estimated_tax)} EUR</strong> of tax after the ${allowanceRule} EUR allowance.`
          : c.carry_forward > 0
          ? `all banks together are a net loss of ${fmt(c.carry_forward)} EUR — no tax.`
          : `all banks together are inside the ${allowanceRule} EUR allowance — no tax.`
      } Each bank only nets its own losses when it withholds tax. A loss at one bank reduces tax on gains at another only through the yearly tax return, and only if you ask the bank holding the losses for a <em>Verlustbescheinigung</em> by <strong>15 December</strong> — it then closes its pot instead of carrying it forward.</p>`
    : "";

  const form = s.banks
    .map((b) => {
      const e = (settings && settings[b.broker]) || {};
      const id = b.broker.replace(/[^a-z0-9]/gi, "_");
      return `<div class="add-form bank-tax-form">
        <div><label>${escapeHtml(b.broker)} — allowance left</label><input id="tx-allow-${id}" type="text" inputmode="decimal" value="${
          e.allowance_left != null ? toEuInput(e.allowance_left) : ""
        }" placeholder="0" /></div>
        <div><label>Share-loss pot (leave empty to use this tool's sales)</label><input id="tx-pot-${id}" type="text" inputmode="decimal" value="${
          e.share_loss_pot != null ? toEuInput(e.share_loss_pot) : ""
        }" /></div>
        <div><label>Other loss pot (if the bank shows one)</label><input id="tx-other-${id}" type="text" inputmode="decimal" value="${
          e.other_loss_pot != null ? toEuInput(e.other_loss_pot) : ""
        }" placeholder="0" /></div>
        <div><label>Date you read these</label><input id="tx-asof-${id}" type="date" value="${(e.as_of || "").slice(0, 10)}" /></div>
        <button class="secondary" onclick="saveBankTax('${escapeHtml(b.broker)}', '${id}')">Save</button>
      </div>`;
    })
    .join("");

  box.innerHTML = `
    <div class="tensions">
      <strong>${s.year} — tax by bank</strong>
      ${s.banks.map(bankBlock).join("")}
      ${across}
      <p class="subtitle">An estimate at 26,375% (tax plus Soli, no church tax). Each bank settles the real figure with the Finanzamt itself. Dividends use up the allowance before any sale does.</p>
      <details class="bank-tax-settings"><summary>Figures only your bank knows</summary>
        <p class="subtitle">From each bank's tax overview: the allowance still left this year (Freistellungsauftrag), and the share-loss pot (Aktienverluste). Dividends paid after the date are taken off the allowance automatically.</p>
        ${form}
      </details>
    </div>`;
}

async function saveBankTax(broker, id) {
  const allow = parseEuNumber(document.getElementById(`tx-allow-${id}`).value || "0");
  const potRaw = document.getElementById(`tx-pot-${id}`).value.trim();
  const pot = potRaw ? Math.abs(parseEuNumber(potRaw)) : null;
  const otherRaw = document.getElementById(`tx-other-${id}`).value.trim();
  const other = otherRaw ? Math.abs(parseEuNumber(otherRaw)) : null;
  if (isNaN(allow) || (potRaw && isNaN(pot)) || (otherRaw && isNaN(other))) {
    alert("Enter the amounts as numbers.");
    return;
  }
  const res = await fetch(`/api/tax-settings/${encodeURIComponent(broker)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      allowance_left: allow,
      share_loss_pot: pot,
      other_loss_pot: other,
      as_of: document.getElementById(`tx-asof-${id}`).value || null,
    }),
  });
  if (!res.ok) {
    alert((await res.json()).detail || "Could not save.");
    return;
  }
  await loadHistory();
}

async function loadHistory() {
  const res = await fetch("/api/sales-history");
  const entries = await res.json();
  try {
    const [sres, tres] = await Promise.all([fetch("/api/sales-summary"), fetch("/api/tax-settings")]);
    renderSalesSummary(await sres.json(), await tres.json());
  } catch (e) {
    /* the table is the point; a missing summary must not empty it */
  }
  const body = document.getElementById("history-body");
  const emptyMsg = document.getElementById("history-empty-msg");
  body.innerHTML = "";
  emptyMsg.style.display = entries.length === 0 ? "block" : "none";

  for (const e of entries) {
    const tr = document.createElement("tr");
    const gainClass = e.realized_gain > 0 ? "price-up" : e.realized_gain < 0 ? "price-down" : "";
    tr.innerHTML = `
      <td>${e.ticker}</td>
      <td>${fmtShares(e.shares_sold)}</td>
      <td>${fmt(e.cost_basis)}</td>
      <td>${fmt(e.total_spend)}</td>
      <td>${fmt(e.sale_price)}</td>
      <td>${fmt(e.total_sum)} <span class="subtitle">→</span> <span class="${gainClass}">${fmt(e.realized_gain)}</span></td>
      <td>${fmtSellDatetime(e.sell_datetime)}</td>
      <td><button class="danger" onclick="removeSalesEntry('${e.id}')">Remove</button></td>
    `;
    body.appendChild(tr);
  }
}

async function removeSalesEntry(id) {
  if (!confirm("Remove this history entry? This cannot be undone.")) return;
  await fetch(`/api/sales-history/${id}`, { method: "DELETE" });
  await loadHistory();
}

initInfoTooltips();
restoreSubView();
startBuyForm("add");
loadZacksStatus().then(() => render()).then(() => refreshAllPrices()).then(() => loadPortfolioChart()).then(() => loadConcentration()).then(() => loadBreadth()).then(() => loadMarketCompare());

// "Next year" tab (2026-11-24, her design): the profit-per-share estimates that used to sit in
// the line under each row, as one table. Read now and then, so it lives with the other
// occasional views rather than on the daily surface. From the Zacks Growth export, overlaid
// onto each holding by GET /api/holdings.
function renderNextYear(holdings) {
  const host = document.getElementById("next-year");
  if (!host) return;
  const usd = (v) => (v == null ? "—" : `$${fmt(v)}`);
  const withEst = holdings.filter((h) => h.this_fy_est != null && h.next_fy_est != null);
  const missing = holdings.filter((h) => h.this_fy_est == null || h.next_fy_est == null).map((h) => h.ticker);
  withEst.sort((a, b) => (b.growth_next_year_pct ?? -1e9) - (a.growth_next_year_pct ?? -1e9));
  const rows = withEst
    .map((h) => {
      const g = h.growth_next_year_pct;
      const change =
        g == null
          ? `<span class="subtitle" title="This year's estimate is zero or a loss, so there is no % to give.">—</span>`
          : `${g > 0 ? "+" : ""}${fmtPct(g / 100)}`;
      return `<tr><td>${escapeHtml(h.ticker)}</td><td>${usd(h.this_fy_est)}</td><td>${usd(h.next_fy_est)}</td><td>${change}</td><td>${
        h.next_report_date ? fmtDate(h.next_report_date) : "—"
      }</td><td class="subtitle">${h.growth_as_of ? fmtDate(h.growth_as_of) : "—"}</td></tr>`;
    })
    .join("");
  host.innerHTML = withEst.length
    ? `<p class="subtitle">What analysts expect each company to earn per share, this year and next. In dollars, as Zacks reports them. Biggest expected rise first.</p>
      <div class="table-scroll"><table>
        <thead><tr><th>Ticker</th><th>This year</th><th>Next year</th><th>Change</th><th>Next report</th><th>Estimate from</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>${
        missing.length ? `<p class="subtitle">Not in your last Zacks Growth export: ${escapeHtml(missing.join(" · "))}.</p>` : ""
      }`
    : `<p class="empty">No estimates yet. Import a Zacks Growth export to fill this in.</p>`;
}

// "Stop loss" tab (2026-11-24, her design): each stop and how far today's price is from it,
// closest first, plus how the stop has moved since the tool started recording it daily
// (data/stop_history.json, from 24.11.2026: changes before that were never recorded).
async function renderStopTab(holdings) {
  const host = document.getElementById("stop-tab");
  if (!host) return;
  let history = [];
  try {
    history = await (await fetch("/api/stop-history")).json();
  } catch (e) {
    history = [];
  }
  const byTicker = {};
  for (const p of history) (byTicker[p.ticker] = byTicker[p.ticker] || []).push(p);
  const rows = holdings
    .filter((h) => h.stop_price)
    .map((h) => ({ h, above: h.current_price / h.stop_price - 1 }))
    .sort((a, b) => a.above - b.above)
    .map(({ h, above }) => {
      const pts = (byTicker[h.ticker] || []).sort((a, b) => (a.date < b.date ? -1 : 1));
      let moved = `<span class="subtitle">recording starts with the next refresh</span>`;
      if (pts.length) {
        const first = pts[0];
        const steps = pts.slice(1).map((p, i) => p.stop_price - pts[i].stop_price);
        const raises = steps.filter((d) => d > 1e-9).length;
        const lowers = steps.filter((d) => d < -1e-9).length;
        moved =
          raises || lowers || Math.abs(first.stop_price - h.stop_price) > 1e-9
            ? `${fmt(first.stop_price)} → ${fmt(h.stop_price)} since ${fmtDate(first.date)}${raises ? ` · raised ${raises}×` : ""}${
                lowers ? ` · lowered ${lowers}×` : ""
              }`
            : `<span class="subtitle">unchanged since ${fmtDate(first.date)}</span>`;
      }
      return `<tr><td>${escapeHtml(h.ticker)}</td><td>${fmt(h.stop_price)}</td><td>${fmt(h.current_price)}</td><td class="${
        above < 0 ? "price-down" : ""
      }">${above < 0 ? "below by " + fmtPct(-above) : fmtPct(above)}</td><td>${h.reference_high ? fmt(h.reference_high) : "—"}</td><td>${
        h.trailing_pct != null ? fmtPct(h.trailing_pct) : "—"
      }</td><td>${moved}</td></tr>`;
    })
    .join("");
  host.innerHTML = rows
    ? `<p class="subtitle">Closest to its stop loss first. A stop loss trails the highest price since it was set: it moves up with the price, never down by itself.</p>
      <div class="table-scroll"><table>
        <thead><tr><th>Ticker</th><th>Stop loss</th><th>Price today</th><th>Above stop loss</th><th>High it trails</th><th>Stop below high</th><th>How it moved</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`
    : `<p class="empty">No stop losses set.</p>`;
}
