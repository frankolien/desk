import { openPerson, $, $$, esc, api, poll, fmtUsd, markets, navigate, chartOptions, candleOptions, volumeColor, chartLegend, connectedWallet, hydratePeople, person, toast, logo } from "../app.js";
import { isFollowing, toggleFollow } from "../follows.js";
import { balances, refreshBalances } from "../balance.js";
import { isWatching, toggleWatching } from "../discover.js";
import { mountPositions } from "../positions.js";
import { isUnlocked } from "../session.js";
import { Refused, closePhoenix, openPhoenix } from "../trading.js";
import { togglePicker } from "../picker.js";
import { chartMode, lineColors, modeButtons, priceSeries, seriesData, seriesPoint, setChartMode } from "../chartmode.js";

// A Phoenix perps market: the phone's PerpMarketHost for venue .phoenix. Every trade is an
// isolated position, its steps signed in the browser with the passkey (trading.js).

const BARS = [["1m", 60], ["5m", 300], ["15m", 900], ["1h", 3600], ["4h", 14400], ["1d", 86400]];
const QUICK = [10, 25, 50, 100];
const BAR_KEY = "desk.web.perpbar";
const SPANS = { day: "Today", week: "This week", month: "This month" };
const local = (seconds) => seconds - new Date(seconds * 1000).getTimezoneOffset() * 60;
const icon = (id) => `<svg aria-hidden="true"><use href="#${id}"/></svg>`;
const digits = (n) => (n >= 1000 ? 2 : n >= 1 ? 3 : n >= 0.01 ? 5 : 7);
const price = (n) => (n == null || !Number.isFinite(Number(n)) ? "—" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: digits(Math.abs(Number(n))) }));
const levTicks = (min, max) => {
  const marks = [min];
  for (const t of [2, 3, 5, 10, 20, 50, 100]) if (t < max && (t - marks.at(-1)) / Math.max(1, max - min) >= 0.15 && (max - t) / Math.max(1, max - min) >= 0.15) marks.push(t);
  return max > min ? [...marks, max] : marks;
};
const levText = (x) => `${Number(x) >= 10 ? Math.round(Number(x)) : Number(Number(x).toFixed(1))}×`;

/// What a trade buys and where Phoenix would liquidate it, as the phone's PhoenixMarket.quote
/// and the server's quote work it out: filled at the worst price the order allows.
function quote(m, long, usd, leverage) {
  if (!(m?.price > 0) || !(usd > 0) || !(leverage > 0)) return null;
  const lots = 10 ** (m.baseDecimals ?? 0);
  const quantity = Math.floor((usd * leverage / m.price) * lots) / lots;
  if (!(quantity > 0)) return null;
  const worst = m.price * (long ? 1.02 : 0.98);
  const liquidation = long ? (quantity * worst - usd) / (quantity * (1 - m.maintenance)) : (usd + quantity * worst) / (quantity * (1 + m.maintenance));
  const size = quantity * m.price;
  return { quantity, size, liquidation: liquidation > 0 ? liquidation : null, fee: size * ((m.takerFee ?? 0) + (m.builderFee ?? 0)) };
}

export default async function mount(el, params) {
  const symbol = String(params?.market ?? "SOL").toUpperCase();
  const query = params?.query ?? {};
  let savedBar = "15m";
  try { savedBar = localStorage.getItem(BAR_KEY) ?? "15m"; } catch {}
  const state = {
    mode: chartMode(),
    market: null, detail: null, missing: false, side: query.side === "short" ? "short" : "long", leverage: Number(query.leverage) || 5,
    bar: BARS.some(([b]) => b === savedBar) ? savedBar : "15m", account: null, traders: null, tab: "leaders", stab: "book", book: null, fills: null,
    chart: null, series: null, volume: null, legend: null, bars: [], lines: [], loads: 0,
    working: false, closing: false, problem: "", progress: "",
    covers: query.cover != null, offer: null, coverProblem: "", span: null, offerFor: "",
  };
  const owner = () => connectedWallet()?.solana ?? null;
  const mine = () => (state.account?.positions ?? []).filter((p) => p.symbol === symbol && p.isolated);
  const maxLev = () => state.market?.maxLeverage ?? 10;
    const minimum = () => state.detail?.minimum ?? 5;

  el.innerHTML = `<div class="term pro">
    <div class="term-main">
      <header class="ahead">
        <div class="ahead-id">
          <button class="pick" type="button" data-pick aria-haspopup="dialog" aria-expanded="false" title="All markets"><span data-logo>${logo(null, symbol, 36)}</span>
            <span class="ahead-name"><b><span>${esc(symbol)}-PERP</span><svg class="pick-caret" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></b>
            <small data-name>Perpetual · Phoenix</small></span>
          </button>
          <button class="ahead-act" type="button" data-star aria-label="Add to your watchlist" aria-pressed="${isWatching(`perp:${symbol}`)}">${icon("i-star")}</button>
          <button class="ahead-act" type="button" data-copy aria-label="Copy a link to this page">${icon("i-link")}</button>
        </div>
        <div class="ahead-stats">
          <div class="astat lead"><span>Mark</span><b data-price>—</b></div>
          <div class="astat"><span>24H change</span><b data-change>—</b></div>
          <div class="astat"><span>24H volume</span><b data-volume>—</b></div>
          <div class="astat"><span>Open interest</span><b data-oi>—</b></div>
          <div class="astat"><span>Funding / 8h</span><b data-funding>—</b></div>
          <div class="astat"><span>Max leverage</span><b data-max>—</b></div>
        </div>
      </header>
      <section class="pane cpane" data-pane>
        <div class="cbar">
          ${BARS.map(([b]) => `<button type="button" data-bar="${b}" aria-selected="${b === state.bar}">${b}</button>`).join("")}
          <span class="gap"></span>
          ${modeButtons(state.mode)}
          <button type="button" data-full aria-label="Full screen" title="Full screen">${icon("i-expand")}</button>
        </div>
        <div class="cbody"><div class="cchart" data-chart><div class="lw" data-lw></div><div class="cnote" data-chart-note>Loading the chart…</div></div></div>
      </section>
      <section class="pane spane">
        <div class="bhead" role="tablist">
          <button type="button" data-stab="book" aria-selected="true">Order book</button>
          <button type="button" data-stab="trades" aria-selected="false">Trades</button>
        </div>
        <div class="sbody" data-sbody></div>
      </section>
      <section class="pane bpane">
        <div class="bhead" role="tablist">
          <button type="button" data-tab="leaders" aria-selected="true">Top traders</button>
          <button type="button" data-tab="position" aria-selected="false">Position</button>
          <button type="button" data-tab="positions" aria-selected="false">All positions</button>
          <button type="button" data-tab="about" aria-selected="false">About</button>
          <span class="gap"></span><span class="hint" data-hint></span>
        </div>
        <div class="bbody" data-mine hidden></div>
        <div class="bbody" data-table></div>
      </section>
    </div>
    <aside class="term-side">
      <section class="pane tix pro">
        <div class="tix-types"><button type="button" aria-selected="true">Market</button><span class="gap"></span><span class="tix-mode" title="Each position carries its own margin">Isolated</span></div>
        <div class="tix-sides big"><button class="rise" type="button" data-side="long"><b>Long</b><small>Buy ${esc(symbol)}</small></button><button class="fall" type="button" data-side="short"><b>Short</b><small>Sell ${esc(symbol)}</small></button></div>
        <div class="tix-mark"><div><span>Mark price</span><b data-mark>—</b></div><div><span>Current position</span><b data-current>—</b></div></div>
        <label class="tix-field"><span>Margin</span><input data-usd inputmode="decimal" autocomplete="off" value="10" aria-label="How much you put in, in dollars"><em>USD</em></label>
        <div class="tix-quick" data-quick>${QUICK.map((v) => `<button type="button" data-amount="${v}">$${v}</button>`).join("")}</div>
        <div class="tix-line"><span>Leverage</span><b data-levv>—</b></div>
        <input class="tix-range" type="range" data-levr min="1" max="10" step="1" value="${state.leverage}" aria-label="Leverage">
        <div class="tix-ticks" data-ticks></div>
        <div class="tix-cover">
          <span>Cover</span>
          <select data-span aria-label="How long the cover lasts" hidden></select>
          <span class="gap"></span>
          <button class="tix-switch" type="button" role="switch" aria-checked="false" aria-label="Cover this trade" data-cover></button>
        </div>
        <div class="tix-say" data-cover-say hidden></div>
        <button class="tix-go" type="button" data-open></button>
        <div class="tix-progress" data-progress></div>
        <div class="tix-problem" data-problem></div>
        <div class="tix-rows">
          <div><span>Est. liquidation</span><b data-liq>—</b></div>
          <div><span>Order value</span><b data-size>—</b></div>
          <div><span>Entry price</span><b data-entry>—</b></div>
          <div><span>Margin required</span><b data-margin>—</b></div>
          <div><span>Fees</span><b data-fee>—</b></div>
          <div><span>Available</span><b data-balance>—</b></div>
        </div>
        <div class="tix-say" data-say></div>
      </section>
      <section class="pane mfacts">
        <div class="mfacts-grid">
          <div><b data-f-mark>—</b><span>Mark</span></div>
          <div><b data-f-change>—</b><span>24H change</span></div>
          <div><b data-f-volume>—</b><span>24H volume</span></div>
          <div><b data-f-oi>—</b><span>Open interest</span></div>
          <div><b data-f-funding>—</b><span>Funding / 8h</span></div>
          <div><b data-f-max>—</b><span>Max leverage</span></div>
        </div>
        <div class="mfacts-list">
          <div><span>Venue</span><b>Phoenix</b></div>
          <div><span>Pricing</span><b>Order book</b></div>
          <div><span>Settlement</span><b>USDC</b></div>
          <div><span>Fees</span><b data-f-fees>—</b></div>
        </div>
      </section>
    </aside>
  </div>`;

  const q = (selector) => $(selector, el);
  const stake = () => { const n = Number(q("[data-usd]").value); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0; };

  function paintHeader() {
    const m = state.market;
    if (state.missing) { q("[data-name]").textContent = "Not listed on Phoenix"; return; }
    if (!m) return;
    if (!q("[data-logo]").dataset.done) { q("[data-logo]").innerHTML = logo(m.logo, symbol, 36); q("[data-logo]").dataset.done = "1"; }
    q("[data-max]").textContent = q("[data-f-max]").textContent = levText(m.maxLeverage);
    q("[data-name]").textContent = `${m.name} · Phoenix${m.afterHours ? " · after hours" : ""}`;
    q("[data-price]").textContent = q("[data-mark]").textContent = q("[data-f-mark]").textContent = price(m.price);
    const text = m.change == null ? "—" : `${m.change >= 0 ? "+" : "−"}${Math.abs(m.change).toFixed(2)}%`;
    for (const change of [q("[data-change]"), q("[data-f-change]")]) { change.textContent = text; change.className = m.change > 0 ? "up" : m.change < 0 ? "down" : ""; }
    q("[data-volume]").textContent = q("[data-f-volume]").textContent = m.volume ? fmtUsd(m.volume, { compact: true }) : "—";
    q("[data-oi]").textContent = q("[data-f-oi]").textContent = m.openInterest ? fmtUsd(m.openInterest, { compact: true }) : "—";
    q("[data-funding]").textContent = q("[data-f-funding]").textContent = m.funding == null ? "—" : `${m.funding >= 0 ? "" : "−"}${Math.abs(m.funding).toFixed(4)}%`;
    const d = state.detail;
    if (d) q("[data-f-fees]").textContent = `${((d.takerFee ?? 0) * 100).toFixed(3)}% + ${((d.deskFee ?? 0) * 100).toFixed(2)}% Desk`;
  }

  function paintTicket() {
    const max = Math.max(1, Math.floor(maxLev()));
    state.leverage = Math.min(max, Math.max(1, Math.round(state.leverage)));
    const range = q("[data-levr]");
    if (Number(range.max) !== max) range.max = String(max);
    if (Number(range.value) !== state.leverage) range.value = String(state.leverage);
    range.style.setProperty("--fill", `${((state.leverage - 1) / Math.max(1, max - 1)) * 100}%`);
    q("[data-levv]").textContent = levText(state.leverage);
    const tickHTML = levTicks(1, max).map((t) => `<button type="button" data-lev="${t}" style="left:${((t - 1) / Math.max(1, max - 1)) * 100}%">${t}×</button>`).join("");
    if (q("[data-ticks]").innerHTML !== tickHTML) q("[data-ticks]").innerHTML = tickHTML;
    q("[data-current]").innerHTML = mine().length ? mine().map((p) => `<span class="${p.side === "long" ? "up" : "down"}">${p.side === "long" ? "Long" : "Short"} ${p.value == null ? "" : fmtUsd(p.value, { compact: true })}</span>`).join(" · ") : "—";
    $$("[data-side]", el).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.side === state.side)));
    const usd = stake(), long = state.side === "long", m = state.market;
    $$("[data-amount]", el).forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.amount) === usd)));
    const qt = quote(m, long, usd, state.leverage);
    q("[data-size]").textContent = qt ? `${fmtUsd(qt.size)} · ${qt.quantity.toLocaleString("en-US", { maximumFractionDigits: m.baseDecimals ?? 4 })} ${symbol}` : "—";
    q("[data-margin]").textContent = usd > 0 ? fmtUsd(usd) : "—";
    q("[data-entry]").textContent = m?.price ? `≈ ${price(m.price)}` : "—";
    q("[data-liq]").textContent = qt?.liquidation ? `≈ ${price(qt.liquidation)}` : "—";
    q("[data-fee]").textContent = qt ? fmtUsd(qt.fee) : "—";
    const say = qt?.liquidation ? `You put in <b>$${usd}</b>. If ${esc(symbol)} ${long ? "falls" : "rises"} to <b>${price(qt.liquidation)}</b>, Phoenix closes the trade and that <b>$${usd}</b> is lost.` : "";
    if (q("[data-say]").innerHTML !== say) q("[data-say]").innerHTML = say;

    const offer = coverOffer(), covering = state.covers && offer?.worth === true && usd > 0;
    const cost = offer ? coverCost(offer, usd) : 0;
    q("[data-cover]").setAttribute("aria-checked", String(state.covers));
    const spans = state.covers ? state.offer?.spans ?? [] : [];
    const picker = q("[data-span]");
    picker.hidden = spans.length < 2;
    const options = spans.map((s) => `<option value="${s.span}">${SPANS[s.span] ?? s.span}</option>`).join("");
    if (picker.dataset.for !== options) { picker.innerHTML = options; picker.dataset.for = options; }
    if (offer) picker.value = offer.span;
    const coverSay = q("[data-cover-say]");
    coverSay.hidden = !state.covers;
    let terms = state.coverProblem || "Checking what cover is listed…";
    if (offer) {
      const at = `<b>${price(offer.level)}</b>`, by = coverEnd(offer);
      if (!offer.worth) terms = `${esc(symbol)} is close to ${at}, so cover to ${by} costs more than half of what it pays. Lower leverage is cheaper to cover.`;
      else if (!(usd > 0)) terms = `Pays if ${esc(symbol)} touches ${at} by ${by}, just before this trade is liquidated.`;
      else terms = `Costs <b>${fmtUsd(cost)}</b>. Pays <b>${fmtUsd(cost * offer.pays)}</b> if ${esc(symbol)} touches ${at} by ${by}, just before this trade is liquidated. If it never gets there, the ${fmtUsd(cost)} is spent.`;
    }
    if (state.covers && coverSay.innerHTML !== terms) coverSay.innerHTML = terms;

    const wallet = connectedWallet();
    const have = balances().spendable;
    const balance = wallet && have != null ? fmtUsd(have) : "—";
    if (q("[data-balance]").textContent !== balance) q("[data-balance]").textContent = balance;
    const total = usd + (covering ? cost : 0);
    const short = wallet?.via === "passkey" && have != null && total > have + 0.005;
    const button = q("[data-open]");
    let label, tone = long ? "rise" : "fall", disabled = state.working || state.closing;
    if (state.working) label = "Working…";
    else if (state.missing) { label = `${symbol} isn't on Phoenix`; tone = ""; disabled = true; }
    else if (!m) { label = "Loading…"; tone = ""; disabled = true; }
    else if (m.open === false) { label = "This market is closed right now"; tone = ""; disabled = true; }
    else if (usd < minimum()) { label = `The smallest trade is $${minimum()}`; tone = ""; disabled = true; }
    else if (!qt) { label = "Too small for this market"; tone = ""; disabled = true; }
    else if (!wallet) label = `Sign in to ${state.side} ${symbol}`;
    else if (wallet.via !== "passkey") { label = "Sign in with your passkey to trade"; tone = "plain"; }
    else if (short) { label = `Not enough balance · ${fmtUsd(total - have)} short`; tone = ""; disabled = true; }
    else if (!isUnlocked()) label = `Unlock to ${state.side} ${symbol}`;
    else label = `${long ? "Long" : "Short"} ${symbol} ${levText(state.leverage)} · $${usd}${covering ? " + cover" : ""}`;
    button.className = `tix-go ${tone}`;
    button.disabled = disabled;
    if (button.textContent !== label) button.textContent = label;
    q("[data-progress]").textContent = state.progress;
    q("[data-problem]").textContent = state.problem;
  }

  // ---------- the chart ----------

  const barSeconds = () => BARS.find(([b]) => b === state.bar)[1];

  function buildChart() {
    const LW = window.LightweightCharts;
    if (!LW || state.chart) return;
    const host = q("[data-lw]");
    const p = state.market?.price ?? 1, precision = Math.min(6, digits(p));
    state.format = { type: "price", precision, minMove: 10 ** -precision };
    state.chart = LW.createChart(host, chartOptions(LW, { autoSize: true }));
    const add = (kind, legacy, options) => (state.chart.addSeries ? state.chart.addSeries(LW[kind], options) : state.chart[legacy](options));
    state.series = priceSeries(state.chart, LW, state.mode, state.format, state.bars);
    state.volume = add("HistogramSeries", "addHistogramSeries", { priceFormat: { type: "volume" }, priceScaleId: "", lastValueVisible: false, priceLineVisible: false });
    state.chart.priceScale("").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    state.legend = chartLegend(q("[data-chart]"), { title: state.market?.name ?? symbol, bar: state.bar, format: (n) => price(n).slice(1) });
    state.chart.subscribeCrosshairMove((move) => {
      const at = move?.time != null ? state.bars.findIndex((b) => b.time === move.time) : -1;
      const index = at >= 0 ? at : state.bars.length - 1;
      state.legend.update(state.bars[index], state.bars[index - 1], state.bar);
    });
  }

  async function loadCandles() {
    if (!state.market) return;
    buildChart();
    const bar = state.bar, load = ++state.loads;
    const note = q("[data-chart-note]");
    try {
      const out = await api(`/api/market-snapshot?view=phx-candles&symbol=${encodeURIComponent(symbol)}&interval=${bar}&count=300`, { ttl: 10_000 });
      if (load !== state.loads || !state.series) return;
      state.bars = (out.candles ?? []).map((c) => ({ time: local(c.t), open: c.o, high: c.h, low: c.l, close: c.c, volume: Number(c.v ?? 0) }));
      state.series.setData(seriesData(state.bars, state.mode));
      state.volume.setData(state.bars.map((b) => ({ time: b.time, value: b.volume, color: volumeColor(b.close >= b.open) })));
      state.legend.update(state.bars.at(-1), state.bars.at(-2), bar);
      note.hidden = state.bars.length > 0;
      if (!state.bars.length) note.textContent = "No chart for this market right now.";
    } catch {
      if (load === state.loads && !state.bars.length) { note.hidden = false; note.textContent = "The chart couldn't be loaded. Trying again…"; }
    }
    drawLines();
  }

  function tickCandle() {
    const live = state.market?.price, last = state.bars.at(-1);
    if (!live || !last || !state.series) return;
    const bucket = local(Math.floor(Date.now() / 1000 / barSeconds()) * barSeconds());
    if (bucket > last.time) state.bars.push({ time: bucket, open: last.close, high: Math.max(last.close, live), low: Math.min(last.close, live), close: live, volume: 0 });
    else { last.close = live; last.high = Math.max(last.high, live); last.low = Math.min(last.low, live); }
    state.series.update(seriesPoint(state.bars.at(-1), state.mode));
  }

  function drawLines() {
    if (!state.series) return;
    for (const line of state.lines) state.series.removePriceLine(line);
    state.lines = [];
    for (const p of mine()) {
      if (p.entry) state.lines.push(state.series.createPriceLine({ price: p.entry, color: "rgba(255,255,255,0.6)", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: `${p.side === "long" ? "Long" : "Short"} entry` }));
      if (p.liquidation) state.lines.push(state.series.createPriceLine({ price: p.liquidation, color: "#d8919a", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "Liquidation" }));
    }
  }

  // ---------- the table under the chart ----------

  function paintTable() {
    $$("[data-tab]", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === state.tab)));
    const host = q("[data-table]"), hint = q("[data-hint]");
    hint.textContent = "";
    q("[data-mine]").hidden = state.tab !== "positions";
    host.hidden = state.tab === "positions";
    if (state.tab === "positions") return;
    if (state.tab === "position") {
      if (!owner()) { host.innerHTML = `<div class="bnote">Sign in to see your ${esc(symbol)} position.</div>`; return; }
      if (!state.account) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
      const rows = mine();
      if (!rows.length) { host.innerHTML = `<div class="bnote">No open ${esc(symbol)} position. Pick a side on the right to open one.</div>`; return; }
      host.innerHTML = `<table class="table rows-tall"><thead><tr><th class="left">Position</th><th>Value</th><th>Profit</th><th>Entry</th><th>Mark</th><th>Liquidation</th><th></th></tr></thead><tbody>${rows.map((p) => `<tr>
        <td class="left"><i class="badge-side ${p.side}">${p.leverage ? levText(p.leverage) + " " : ""}${p.side === "long" ? "Long" : "Short"}</i><small>${Number(p.size).toLocaleString("en-US", { maximumFractionDigits: 6 })} ${esc(symbol)}</small></td>
        <td>${p.value == null ? "—" : fmtUsd(p.value)}</td>
        <td class="${p.pnl > 0 ? "up" : p.pnl < 0 ? "down" : "muted"}">${fmtUsd(p.pnl, { sign: true })}<small class="${p.pnl > 0 ? "up" : p.pnl < 0 ? "down" : "muted"}">${p.pnlPercent == null ? "" : `${p.pnlPercent >= 0 ? "▲" : "▼"} ${Math.abs(p.pnlPercent).toFixed(2)}%`}</small></td>
        <td>${price(p.entry)}</td><td>${price(state.market?.price ?? p.mark)}</td><td class="down">${price(p.liquidation)}</td>
        <td><button class="btn btn-ghost btn-xs" type="button" data-close ${state.closing || state.working ? "disabled" : ""}>${state.closing ? "Closing…" : "Close"}</button></td></tr>`).join("")}</tbody></table>`;
      return;
    }
    if (state.tab === "leaders") {
      hint.textContent = "This week on Phoenix";
      const rows = state.traders;
      if (!rows) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
      if (!rows.length) { host.innerHTML = `<div class="bnote">Phoenix's best ${esc(symbol)} traders this week are still being worked out. Check back in a minute.</div>`; return; }
      host.innerHTML = `<table class="table"><thead><tr><th class="rank">#</th><th class="left">Trader</th><th>Profit</th><th>Volume</th><th></th></tr></thead><tbody>${rows.map((t, i) => `<tr class="link" data-who="${esc(t.owner)}">
        <td class="rank">${i + 1}</td><td class="left">${person(t.owner, undefined, { size: 28, via: false })}</td>
        <td class="${t.pnl > 0 ? "up" : t.pnl < 0 ? "down" : ""}">${fmtUsd(t.pnl, { sign: true })}</td><td>${fmtUsd(t.volume, { compact: true })}</td>
        <td><button class="btn btn-ghost btn-xs" type="button" data-follow="${esc(t.owner)}">${isFollowing(t.owner) ? "Following" : "Follow"}</button></td></tr>`).join("")}</tbody></table>`;
      hydratePeople(host);
      return;
    }
    const d = state.detail;
    if (!d) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
    const row = (label, value) => `<div><span>${label}</span><b>${value}</b></div>`;
    host.innerHTML = `<div class="about">
      ${d.description ? `<p>${esc(d.description)}</p>` : ""}
      ${d.pricing ? `<p class="muted">${esc(d.pricing)}</p>` : ""}
      <div class="tix-rows">
        ${row("Max leverage", levText(d.maxLeverage))}
        ${row("Smallest trade", fmtUsd(d.minimum ?? 5))}
        ${row("Funding", d.funding ? `${(d.funding.eightHours ?? 0).toFixed(4)}% / 8h · ${(d.funding.yearly ?? 0).toFixed(1)}% a year` : "—")}
        ${row("Open interest", d.openInterest ? `${fmtUsd(d.openInterest, { compact: true })}${d.openInterestCap ? ` of ${fmtUsd(d.openInterestCap, { compact: true })}` : ""}` : "—")}
        ${row("Fees", `${((d.takerFee ?? 0) * 100).toFixed(3)}% Phoenix + ${((d.deskFee ?? 0) * 100).toFixed(2)}% Desk`)}
        ${row("Maintenance margin", `${((d.maintenance ?? 0) * 100).toFixed(2)}%`)}
        ${d.nextSession ? row("Next session", esc(String(d.nextSession))) : ""}
      </div></div>`;
  }

  // ---------- the order book and trades beside the chart ----------

  /// Phoenix's book and fills, read straight from Phoenix (it answers browsers): ten levels a
  /// side with their running totals, and the latest fills.
  const ROWS = 11;
  const amount = (n) => Number(n).toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 0 : n >= 1 ? 2 : 4 });

  function paintSide() {
    $$("[data-stab]", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.stab === state.stab)));
    const host = q("[data-sbody]");
    if (state.stab === "book") {
      const book = state.book;
      if (!book) { host.innerHTML = `<div class="bnote pulse">Reading the book…</div>`; return; }
      const asks = (book.asks ?? []).slice(0, ROWS), bids = (book.bids ?? []).slice(0, ROWS);
      if (!asks.length && !bids.length) { host.innerHTML = `<div class="bnote">The book is empty right now.</div>`; return; }
      let run = 0;
      const askRows = asks.map(([p, sz]) => ({ p, sz, total: (run += sz) }));
      run = 0;
      const bidRows = bids.map(([p, sz]) => ({ p, sz, total: (run += sz) }));
      const most = Math.max(askRows.at(-1)?.total ?? 0, bidRows.at(-1)?.total ?? 0) || 1;
      const line = (r, kind) => `<div class="book2-row ${kind}"><i style="width:${((r.total / most) * 100).toFixed(1)}%"></i><span>${price(r.p).slice(1)}</span><span>${amount(r.sz)}</span><span>${amount(r.total)}</span></div>`;
      const best = asks[0]?.[0], bid = bids[0]?.[0];
      const spread = best != null && bid != null ? best - bid : null;
      host.innerHTML = `<div class="book2">
        <div class="book2-head"><span>Price</span><span>Size (${esc(symbol)})</span><span>Total</span></div>
        <div class="book2-side asks">${askRows.reverse().map((r) => line(r, "ask")).join("")}</div>
        <div class="book2-mid"><b>${price(state.market?.price ?? (best + bid) / 2)}</b><span>${spread == null ? "" : `Spread ${price(spread).slice(1)} (${((spread / ((best + bid) / 2)) * 100).toFixed(3)}%)`}</span></div>
        <div class="book2-side bids">${bidRows.map((r) => line(r, "bid")).join("")}</div>
      </div>`;
      return;
    }
    const fills = state.fills;
    if (!fills) { host.innerHTML = `<div class="bnote pulse">Reading trades…</div>`; return; }
    if (!fills.length) { host.innerHTML = `<div class="bnote">No trades yet today.</div>`; return; }
    host.innerHTML = `<div class="tape"><div class="tape-head"><span>Price</span><span>Size (${esc(symbol)})</span><span>Time</span></div>${fills.map((f) => `<div class="tape-row">
      <span class="${f.buy ? "up" : "down"}">${price(f.price).slice(1)}</span><span>${amount(f.size)}</span><span class="muted">${new Date(f.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })}</span></div>`).join("")}</div>`;
  }

  async function loadBook() {
    if (state.stab !== "book" || document.hidden) return;
    try {
      const response = await fetch(`https://perp-api.phoenix.trade/v1/view/orderbook/${encodeURIComponent(symbol)}`, { cache: "no-store" });
      if (response.ok) state.book = await response.json();
    } catch {}
    if (state.stab === "book") paintSide();
  }

  async function loadFills() {
    if (state.stab !== "trades" || document.hidden) return;
    try {
      const response = await fetch(`https://perp-api.phoenix.trade/v1/trades/${encodeURIComponent(symbol)}/fills?limit=60`, { cache: "no-store" });
      if (response.ok) {
        const body = await response.json();
        // A taker's fill against several makers arrives as one row each; one trade is one line.
        state.fills = (body.data ?? []).map((f) => ({ price: Number(f.price), size: Math.abs(Number(f.baseQty)), buy: Number(f.baseQty) > 0, at: Date.parse(f.timestamp) })).filter((f) => f.price > 0 && f.size > 0);
      }
    } catch {}
    if (state.stab === "trades") paintSide();
  }

  // ---------- reads ----------

  async function loadMarkets() {
    try {
      const out = await api(`/api/market-snapshot?view=phx-markets`, { ttl: 4_000 });
      const m = (out.markets ?? []).find((x) => x.symbol === symbol);
      state.missing = !m && (out.markets ?? []).length > 0;
      // Not on Phoenix but on Perpl: that market's own page.
      if (state.missing && markets().some((x) => x.name === symbol)) { navigate(`/app/trade/${symbol}`, { replace: true }); return; }
      const first = !state.market && m;
      if (m) state.market = m;
      if (first) { loadCandles(); }
      else tickCandle();
    } catch {}
    paintHeader();
    if (!state.working) paintTicket();
  }
  async function loadDetail() {
    try { state.detail = await api(`/api/market-snapshot?view=phx-market&symbol=${encodeURIComponent(symbol)}`, { ttl: 60_000 }); } catch {}
    if (state.tab === "about") paintTable();
    paintHeader();
    if (!state.working) paintTicket();
  }
  async function loadTraders() {
    try {
      const out = await api(`/api/market-snapshot?view=phx-market-traders&symbol=${encodeURIComponent(symbol)}`, { ttl: 30_000 });
      state.traders = out.building && !out.traders?.length ? [] : out.traders ?? [];
    } catch { state.traders ??= []; }
    if (state.tab === "leaders") paintTable();
  }
  async function loadAccount() {
    const who = owner();
    if (!who) { state.account = null; paintTable(); return; }
    try {
      const response = await fetch(`/api/market-snapshot?view=phx-account&owner=${who}`, { cache: "no-store" });
      if (response.ok) state.account = await response.json();
    } catch {}
    if (state.tab === "position") paintTable();
    drawLines();
  }

  const coverOffer = () => (state.offer ? state.offer.spans?.find((s) => s.span === state.span) ?? state.offer : null);
  const coverCost = (offer, usd) => Math.max(offer.minimum, Math.ceil(usd / offer.pays * 100) / 100);
  const coverEnd = (offer) => new Date(offer.end * 1000).toLocaleDateString("en-US", { weekday: "short", day: "numeric", month: "short" });

  async function loadCover() {
    if (!state.covers) return;
    const usd = stake() || 10;
    const key = `${state.side}:${state.leverage}`;
    if (state.offerFor !== key) { state.offer = null; state.coverProblem = ""; state.offerFor = key; paintTicket(); }
    try {
      const response = await fetch(`/api/market-snapshot?view=phx-cover&symbol=${encodeURIComponent(symbol)}&side=${state.side}&usd=${usd}&leverage=${state.leverage}`, { cache: "no-store" });
      const body = await response.json();
      if (state.offerFor !== key) return;
      if (response.ok) { state.offer = body; state.coverProblem = ""; }
      else { state.offer = null; state.coverProblem = body.error ?? "Cover isn't listed for this market right now."; }
    } catch {}
    if (!state.working) paintTicket();
  }

  // ---------- trading ----------

  const settle = () => setTimeout(() => { loadAccount(); refreshBalances(); document.dispatchEvent(new CustomEvent("positions")); }, 3_000);

  async function open() {
    const wallet = connectedWallet();
    if (wallet && wallet.via !== "passkey") { $("#connect")?.click(); return; }
    if (!wallet || !isUnlocked()) { document.dispatchEvent(new CustomEvent("desk:unlock")); return; }
    const usd = stake(), side = state.side, leverage = state.leverage;
    state.working = true; state.problem = ""; state.progress = "";
    paintTicket();
    try {
      const offer = coverOffer();
      const cover = state.covers && offer?.worth && state.offerFor === `${side}:${leverage}`
        ? { event: offer.event, market: offer.market, side: offer.side, price: offer.price, usd: coverCost(offer, usd) } : null;
      const trade = await openPhoenix({ symbol, side, usd, leverage, cover, progress: (text) => { state.progress = text; paintTicket(); } });
      const liq = trade.quote?.liquidation ? ` · liq. ${price(trade.quote.liquidation)}` : "";
      toast({ title: `${side === "long" ? "Long" : "Short"} ${symbol} ${levText(leverage)}`, sub: `$${usd} in on Phoenix${liq}${trade.covered ? " · covered" : ""}`, amount: fmtUsd(trade.quote?.size ?? usd * leverage) });
      if (trade.covered === false) state.problem = "The cover didn't go through. The trade is open without it.";
      state.tab = "position"; paintTable();
      settle();
    } catch (error) {
      state.problem = error instanceof Refused ? error.message : "That didn't go through. Nothing was spent.";
    } finally {
      state.working = false; state.progress = "";
      paintTicket();
    }
  }

  async function close() {
    if (!isUnlocked()) { document.dispatchEvent(new CustomEvent("desk:unlock")); return; }
    state.closing = true; state.problem = "";
    paintTable(); paintTicket();
    try {
      const back = await closePhoenix({ symbol, progress: (text) => { state.progress = text; paintTicket(); } });
      toast({ title: `Closed ${symbol}`, sub: back != null ? `About ${fmtUsd(back)} back in your balance` : "Back in your balance" });
      settle();
    } catch (error) {
      state.problem = error instanceof Refused ? error.message : "The close didn't go through. The position is still open.";
    } finally {
      state.closing = false; state.progress = "";
      paintTable(); paintTicket();
    }
  }

  el.addEventListener("click", (event) => {
    const side = event.target.closest("[data-side]");
    if (side) { state.side = side.dataset.side; paintTicket(); loadCover(); return; }
    const lev = event.target.closest("[data-lev]");
    if (lev) { state.leverage = Number(lev.dataset.lev); paintTicket(); loadCover(); return; }
    const pick = event.target.closest("[data-pick]");
    if (pick) { togglePicker(pick, { current: symbol }); return; }
    const stab = event.target.closest("[data-stab]");
    if (stab) { state.stab = stab.dataset.stab; paintSide(); if (state.stab === "book") loadBook(); else loadFills(); return; }
    if (event.target.closest("[data-cover]")) { state.covers = !state.covers; paintTicket(); loadCover(); return; }
    const amount = event.target.closest("[data-amount]");
    if (amount) { q("[data-usd]").value = amount.dataset.amount; paintTicket(); return; }
    if (event.target.closest("[data-open]")) { event.stopPropagation(); open(); return; }
    if (event.target.closest("[data-close]")) { event.stopPropagation(); close(); return; }
    const mode = event.target.closest("[data-mode]");
    if (mode) {
      if (mode.dataset.mode === state.mode) return;
      state.mode = mode.dataset.mode;
      setChartMode(state.mode);
      $$("[data-mode]", el).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === state.mode)));
      if (state.chart && state.series) {
        state.chart.removeSeries(state.series);
        state.lines = [];
        state.series = priceSeries(state.chart, window.LightweightCharts, state.mode, state.format, state.bars);
        state.series.setData(seriesData(state.bars, state.mode));
        drawLines();
      }
      return;
    }
    const bar = event.target.closest("[data-bar]");
    if (bar) {
      state.bar = bar.dataset.bar;
      try { localStorage.setItem(BAR_KEY, state.bar); } catch {}
      $$("[data-bar]", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.bar === state.bar)));
      state.bars = [];
      loadCandles().then(() => state.chart?.timeScale().scrollToRealTime());
      return;
    }
    const tab = event.target.closest("[data-tab]");
    if (tab) { state.tab = tab.dataset.tab; q("[data-table]").scrollTop = 0; paintTable(); return; }
    const row = event.target.closest("tr.link[data-who]");
    if (row && !event.target.closest("a, button")) { openPerson(row.dataset.who); return; }
    const follow = event.target.closest("[data-follow]");
    if (follow) { toggleFollow(follow.dataset.follow, null); follow.textContent = isFollowing(follow.dataset.follow) ? "Following" : "Follow"; return; }
    const star = event.target.closest("[data-star]");
    if (star) { star.setAttribute("aria-pressed", String(toggleWatching(`perp:${symbol}`, { symbol, name: state.market?.name ?? symbol }))); return; }
    if (event.target.closest("[data-copy]")) { navigator.clipboard?.writeText(location.href).then(() => toast({ title: "Link copied" })).catch(() => {}); return; }
    if (event.target.closest("[data-full]")) {
      if (document.fullscreenElement) document.exitFullscreen?.(); else q("[data-pane]").requestFullscreen?.().catch(() => {});
    }
  });
  let coverTimer = null;
  el.addEventListener("input", (event) => {
    if (event.target.closest("[data-levr]")) { state.leverage = Number(event.target.value); paintTicket(); return; }
    if (!event.target.closest("[data-usd]")) return;
    paintTicket();
    clearTimeout(coverTimer); coverTimer = setTimeout(loadCover, 500);
  });
  el.addEventListener("change", (event) => {
    if (event.target.closest("[data-span]")) { state.span = event.target.value; paintTicket(); }
    if (event.target.closest("[data-levr]")) loadCover();
  });

  const onKey = (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.target && (event.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName))) return;
    const key = event.key.toLowerCase();
    if (key === "l" || key === "s") { state.side = key === "l" ? "long" : "short"; paintTicket(); loadCover(); event.preventDefault(); }
  };
  document.addEventListener("keydown", onKey);

  paintHeader(); paintTicket(); paintTable(); paintSide();
  const stopPositions = mountPositions(q("[data-mine]"));
  const stops = [poll(loadMarkets, 5_000), poll(loadDetail, 60_000), poll(loadTraders, 60_000), poll(loadAccount, 10_000), poll(loadCandles, 60_000), poll(loadCover, 15_000), poll(loadBook, 2_000), poll(loadFills, 4_000)];
  const onWallet = () => { loadAccount(); paintTicket(); };
  const onBalances = () => paintTicket();
  document.addEventListener("wallet", onWallet);
  document.addEventListener("session", onWallet);
  document.addEventListener("balances", onBalances);
  // New candle colours: the volume bars and the line follow; candles recolour themselves.
  const onColors = () => {
    if (!state.series || !state.volume) return;
    if (state.mode === "line") state.series.applyOptions(lineColors(state.bars));
    state.volume.setData(state.bars.map((b) => ({ time: b.time, value: b.volume, color: volumeColor(b.close >= b.open) })));
  };
  document.addEventListener("candlecolors", onColors);
  return () => {
    document.removeEventListener("candlecolors", onColors);
    stops.forEach((stop) => stop()); stopPositions(); clearTimeout(coverTimer);
    document.removeEventListener("wallet", onWallet); document.removeEventListener("session", onWallet);
    document.removeEventListener("balances", onBalances); document.removeEventListener("keydown", onKey);
    state.legend?.remove(); state.chart?.remove(); state.chart = null;
  };
}
