import { openPerson, $, $$, esc, api, poll, ago, fmtUsd, short, chartOptions, candleOptions, volumeColor, chartLegend, connectedWallet, hydratePeople, identity, knownIdentity, markets, navigate, person, tick, toast, logo, MARKET_LOGOS } from "../app.js";
import { isFollowing, toggleFollow } from "../follows.js";
import { balances, refreshBalances } from "../balance.js";
import { isWatching, toggleWatching } from "../discover.js";
import { togglePicker } from "../picker.js";
import { bookHTML, readBook } from "../orderbook.js";
import { MAJORS, hyperliquid, noteMarkets, onLive, perpLimits, perpMarket, perpPrice, perpRatio } from "../live.js";
import { mountPositions } from "../positions.js";
import { isUnlocked } from "../session.js";
import { Refused, openPerp } from "../trading.js";
import { chartMode, lineColors, modeButtons, priceSeries, seriesData, seriesPoint, setChartMode, showLatest } from "../chartmode.js";

const NAMES = { BTC: "Bitcoin", ETH: "Ethereum", SOL: "Solana" };
const SPANS = { day: "Today", week: "This week", month: "This month" };
const BARS = [["1m", 60], ["5m", 300], ["15m", 900], ["1h", 3600], ["4h", 14400], ["1d", 86400]];
const QUICK = [10, 25, 50, 100];
const BAR_KEY = "desk.web.perpbar";
const FACES_KEY = "desk.web.perpfaces";
/// How many traders are drawn on the candles at once, largest positions first.
const FACES_MAX = 16;
/// Jupiter's open fee (0.06%) and its usual price impact at these sizes (0.01%), as the app shows.
const FEE_RATE = 0.0007;
const local = (seconds) => seconds - new Date(seconds * 1000).getTimezoneOffset() * 60;
const price = (n) => (n == null ? "—" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: n < 100 ? 3 : 2 }));
/// Round leverages to mark under the slider, at their place along it.
const levTicks = (min, max) => {
  const marks = [min];
  for (const t of [5, 10, 20, 50, 100]) if (t < max && (t - marks.at(-1)) / (max - min) >= 0.15 && (max - t) / (max - min) >= 0.15) marks.push(t);
  return [...marks, max];
};
const icon = (id) => `<svg aria-hidden="true"><use href="#${id}"/></svg>`;

export default async function mount(el, params) {
  const query = params?.query ?? {};
  const asked = String(params?.market ?? query.market ?? "BTC").toUpperCase();
  // A market that isn't one of the majors trades on its own page.
  if (!MAJORS.includes(asked)) {
    navigate(`/app/phoenix/${asked}`, { replace: true });
    return () => {};
  }
  if (!params?.market) history.replaceState({}, "", `/app/perps/${asked}`);
  const symbol = asked;
  let savedBar = "15m";
  try { savedBar = localStorage.getItem(BAR_KEY) ?? "15m"; } catch {}
  const state = {
    mode: chartMode(),
    side: query.side === "short" ? "short" : "long", leverage: Math.min(perpLimits().maxLeverage, Math.max(2, Math.round(Number(query.leverage)) || 5)), bar: BARS.some(([b]) => b === savedBar) ? savedBar : "15m",
    positions: [], usdc: null, pool: null, leaders: null, trades: null, tab: "holders", stab: "book", book: null, holders: null, faces: true,
    chart: null, series: null, volume: null, legend: null, bars: [], lines: [], last: null, working: false, problem: "", progress: "", loads: 0,
    // Liquidation cover: whether it is on, what the server offers for this side and leverage
    // (or why it can't), and the span picked.
    covers: query.cover != null, offer: null, coverProblem: "", span: null, offerFor: "",
  };
  try { state.faces = localStorage.getItem(FACES_KEY) !== "off"; } catch {}
  const owner = () => connectedWallet()?.solana ?? null;
  const now = () => perpPrice(symbol);

  el.innerHTML = `<div class="term pro">
    <div class="term-main">
      <header class="ahead">
        <div class="ahead-id">
          <button class="pick" type="button" data-pick aria-haspopup="dialog" aria-expanded="false" title="All markets">${logo(MARKET_LOGOS[symbol], symbol, 36)}
            <span class="ahead-name"><b><span>${symbol}-PERP</span><svg class="pick-caret" viewBox="0 0 12 12" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></b>
            <small>${NAMES[symbol]} · Jupiter Perps</small></span>
          </button>
          <button class="ahead-act" type="button" data-star aria-label="Add to your watchlist" aria-pressed="${isWatching(`perp:${symbol}`)}">${icon("i-star")}</button>
          <button class="ahead-act" type="button" data-copy aria-label="Copy a link to this page">${icon("i-link")}</button>
        </div>
        <div class="ahead-stats">
          <div class="astat lead"><span>Mark</span><b data-price>—</b></div>
          <div class="astat"><span>24H change</span><b data-change>—</b></div>
          <div class="astat"><span>24H high</span><b data-high>—</b></div>
          <div class="astat"><span>24H low</span><b data-low>—</b></div>
          <div class="astat"><span>24H volume</span><b data-volume>—</b></div>
          <div class="astat"><span>Open interest</span><b data-oi>—</b></div>
          <div class="astat"><span>Long / short</span><b data-skew>—</b></div>
          <div class="astat"><span>Max leverage</span><b data-max>${perpLimits().maxLeverage}×</b></div>
        </div>
      </header>
      <section class="pane cpane" data-pane>
        <div class="cbar">
          ${BARS.map(([b]) => `<button type="button" data-bar="${b}" aria-selected="${b === state.bar}">${b}</button>`).join("")}
          <span class="gap"></span>
          ${modeButtons(state.mode)}
          <button type="button" data-faces aria-pressed="${state.faces}" title="Show traders where they opened, on the candles">Traders</button>
          <button type="button" data-full aria-label="Full screen" title="Full screen">${icon("i-expand")}</button>
        </div>
        <div class="cbody"><div class="cchart" data-chart><div class="lw" data-lw></div><div class="cfaces" data-faces-layer></div><div class="ctip" data-tip hidden></div><div class="cnote" data-chart-note>Loading the chart…</div></div></div>
      </section>
      <section class="pane spane">
        <div class="bhead" role="tablist">
          <button type="button" data-stab="book" aria-selected="true">Order book</button>
          <button type="button" data-stab="pool" aria-selected="false">Pool</button>
          <button type="button" data-stab="latest" aria-selected="false">Latest</button>
        </div>
        <div class="sbody" data-sbody></div>
      </section>
      <section class="pane bpane">
        <div class="bhead" role="tablist">
          <button type="button" data-tab="holders" aria-selected="true">Holders<i data-holders-count></i></button>
          <button type="button" data-tab="leaders" aria-selected="false">Top traders</button>
          <button type="button" data-tab="positions" aria-selected="false">Positions</button>
          <button type="button" data-tab="trades" aria-selected="false">Trade history</button>
          <span class="gap"></span><span class="hint" data-hint></span>
        </div>
        <div class="bbody" data-mine hidden></div>
        <div class="bbody" data-table></div>
      </section>
    </div>
    <aside class="term-side">
      <section class="pane tix pro">
        <div class="tix-types"><button type="button" aria-selected="true">Market</button><span class="gap"></span><span class="tix-mode" title="Each position carries its own margin">Isolated</span></div>
        <div class="tix-sides big"><button class="rise" type="button" data-side="long"><b>Long</b><small>Buy ${symbol}</small></button><button class="fall" type="button" data-side="short"><b>Short</b><small>Sell ${symbol}</small></button></div>
        <div class="tix-mark"><div><span>Mark price</span><b data-mark>—</b></div><div><span>Current position</span><b data-current>—</b></div></div>
        <label class="tix-field"><span>Margin</span><input data-usd inputmode="decimal" autocomplete="off" value="20" aria-label="How much you put in, in dollars"><em>USD</em></label>
        <div class="tix-quick" data-quick>${QUICK.map((v) => `<button type="button" data-amount="${v}">$${v}</button>`).join("")}</div>
        <div class="tix-line"><span>Leverage</span><b data-levv>${state.leverage}×</b></div>
        <input class="tix-range" type="range" data-levr min="2" max="${perpLimits().maxLeverage}" step="1" value="${state.leverage}" aria-label="Leverage">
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
          <div><b data-f-borrow>—</b><span>Borrow / hour</span></div>
          <div><b data-f-max>${perpLimits().maxLeverage}×</b><span>Max leverage</span></div>
        </div>
        <div class="mfacts-list">
          <div><span>Venue</span><b>Jupiter Perps</b></div>
          <div><span>Pricing</span><b>Oracle, no order book</b></div>
          <div><span>Settlement</span><b>USDC</b></div>
          <div><span>Fees</span><b>0.06% to open and close</b></div>
        </div>
      </section>
    </aside>
  </div>`;

  const q = (selector) => $(selector, el);
  const stake = () => { const n = Number(q("[data-usd]").value); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0; };

  function paintHeader() {
    const m = perpMarket(symbol);
    const live = now();
    const dir = live != null && state.last != null ? Math.sign(live - state.last) : 0;
    tick(q("[data-price]"), price(live), dir);
    tick(q("[data-mark]"), price(live), dir);
    q("[data-f-mark]").textContent = price(live);
    state.last = live;
    q("[data-max]").textContent = q("[data-f-max]").textContent = `${perpLimits().maxLeverage}×`;
    if (!m) return;
    const text = m.change == null ? "—" : `${m.change >= 0 ? "+" : "−"}${Math.abs(m.change).toFixed(2)}%`;
    for (const change of [q("[data-change]"), q("[data-f-change]")]) { change.textContent = text; change.className = m.change > 0 ? "up" : m.change < 0 ? "down" : ""; }
    q("[data-high]").textContent = price(m.high);
    q("[data-low]").textContent = price(m.low);
    q("[data-volume]").textContent = q("[data-f-volume]").textContent = fmtUsd(m.volume, { compact: true });
  }

  function paintPool() {
    const pool = state.pool;
    if (!pool) return;
    const total = (pool.long ?? 0) + (pool.short ?? 0);
    q("[data-oi]").textContent = q("[data-f-oi]").textContent = total > 0 ? fmtUsd(total, { compact: true }) : "—";
    q("[data-skew]").innerHTML = total > 0 ? `<span class="up">${Math.round((pool.long / total) * 100)}%</span> / <span class="down">${Math.round((pool.short / total) * 100)}%</span>` : "—";
    q("[data-f-borrow]").textContent = pool.borrowLong == null ? "—" : `${Number(pool.borrowLong).toFixed(4)}%`;
    if (state.stab === "pool") paintSide();
  }

  // ---------- the column beside the chart ----------

  /// Jupiter has no book, so the column shows Phoenix's for the same asset, read every 2 seconds
  /// while it's on screen.
  async function loadBook() {
    if (state.stab !== "book" || document.hidden) return;
    try { state.book = await readBook(symbol); } catch {}
    if (state.stab === "book") paintSide();
  }

  /// Jupiter Perps has no order book: a trade fills at the oracle price against the pool. The
  /// column shows that pool, and the newest positions the week's top traders opened.
  function paintSide() {
    $$("[data-stab]", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.stab === state.stab)));
    const host = q("[data-sbody]");
    if (state.stab === "book") {
      if (!state.book) { host.innerHTML = `<div class="bnote pulse">Reading the book…</div>`; return; }
      host.innerHTML = bookHTML(state.book, symbol, { note: `Phoenix's ${symbol} book. A trade here fills on Jupiter at the oracle price, ${price(now())}.` });
      return;
    }
    if (state.stab === "pool") {
      const pool = state.pool;
      if (!pool) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
      const total = (pool.long ?? 0) + (pool.short ?? 0);
      const longShare = total > 0 ? (pool.long / total) * 100 : 50;
      const row = (label, value, cls = "") => `<div class="srow"><span>${label}</span><b class="${cls}">${value}</b></div>`;
      host.innerHTML = `<div class="spool">
        <div class="sbar"><i style="width:${longShare.toFixed(1)}%"></i></div>
        <div class="srow"><span class="up">Longs ${fmtUsd(pool.long, { compact: true })}</span><span class="down">Shorts ${fmtUsd(pool.short, { compact: true })}</span></div>
        ${row("Pool liquidity", fmtUsd(pool.liquidity, { compact: true }))}
        ${row("Utilization", pool.utilization == null ? "—" : `${Number(pool.utilization).toFixed(1)}%`)}
        ${row("Borrow, longs", pool.borrowLong == null ? "—" : `${Number(pool.borrowLong).toFixed(4)}% / h`)}
        ${row("Borrow, shorts", pool.borrowShort == null ? "—" : `${Number(pool.borrowShort).toFixed(4)}% / h`)}
        ${row("Open / close fee", pool.openFee == null ? "—" : `${Number(pool.openFee).toFixed(2)}%`)}
        ${row("Fill time", pool.fillSeconds ? `about ${pool.fillSeconds}s` : "—")}
        <p class="snote">${symbol} on Jupiter Perps fills at the oracle price against a shared pool, so there is no order book to read. Size moves the price only by the pool's impact fee.</p>
      </div>`;
      return;
    }
    const all = state.holders?.rows;
    if (!all) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
    const rows = [...all].sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0)).slice(0, 40);
    if (!rows.length) { host.innerHTML = `<div class="bnote">No open positions from this week's top traders.</div>`; return; }
    host.innerHTML = `<div class="tape"><div class="tape-head"><span>Price</span><span>Size</span><span>Opened</span></div>${rows.map((h) => `<a class="tape-row" href="${esc(positionPath(h))}" data-link>
      <span class="${h.side === "long" ? "up" : "down"}">${price(Number(h.entry))}</span><span>${fmtUsd(Number(h.size), { compact: true })}</span><span class="muted">${h.openedAt ? ago(h.openedAt, { suffix: false }) : "—"}</span></a>`).join("")}</div>`;
  }

  function paintTicket() {
    $$("[data-side]", el).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.side === state.side)));
    const range = q("[data-levr]"), max = perpLimits().maxLeverage;
    if (Number(range.max) !== max) range.max = String(max);
    if (Number(range.value) !== state.leverage) range.value = String(state.leverage);
    range.style.setProperty("--fill", `${((state.leverage - 2) / Math.max(1, max - 2)) * 100}%`);
    q("[data-levv]").textContent = `${state.leverage}×`;
    const tickHTML = levTicks(2, max).map((t) => `<button type="button" data-lev="${t}" style="left:${((t - 2) / Math.max(1, max - 2)) * 100}%">${t}×</button>`).join("");
    if (q("[data-ticks]").innerHTML !== tickHTML) q("[data-ticks]").innerHTML = tickHTML;
    const usd = stake(), size = usd * state.leverage, entry = now();
    const held = state.positions.filter((p) => p.market === symbol);
    q("[data-current]").innerHTML = held.length ? held.map((p) => `<span class="${p.side === "long" ? "up" : "down"}">${p.side === "long" ? "Long" : "Short"} ${fmtUsd(p.size, { compact: true })}</span>`).join(" · ") : "—";
    const long = state.side === "long";
    $$("[data-amount]", el).forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.amount) === usd)));
    const liq = entry ? (long ? entry * (1 - 1 / state.leverage + 0.0027) : entry * (1 + 1 / state.leverage - 0.0027)) : null;
    q("[data-size]").textContent = usd > 0 ? `${fmtUsd(size)}${entry ? ` · ${(size / entry).toLocaleString("en-US", { maximumFractionDigits: entry > 1000 ? 5 : 3 })} ${symbol}` : ""}` : "—";
    q("[data-margin]").textContent = usd > 0 ? fmtUsd(usd) : "—";
    q("[data-entry]").textContent = entry ? `≈ ${price(entry)}` : "—";
    q("[data-liq]").textContent = liq && usd > 0 ? `≈ ${price(liq)}` : "—";
    q("[data-fee]").textContent = usd > 0 ? fmtUsd(size * FEE_RATE) : "—";
    const say = liq && usd > 0 ? `You put in <b>$${usd}</b>. If ${symbol} ${long ? "falls" : "rises"} to <b>${price(liq)}</b>, the trade closes and that <b>$${usd}</b> is lost.` : "";
    if (q("[data-say]").innerHTML !== say) q("[data-say]").innerHTML = say;

    // Cover: the market that pays if the coin touches this trade's liquidation price.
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
      if (!offer.worth) terms = `${symbol} is close to ${at}, so cover to ${by} costs more than half of what it pays. Lower leverage is cheaper to cover.`;
      else if (!(usd > 0)) terms = `Pays if ${symbol} touches ${at} by ${by}, just before this trade is liquidated.`;
      else terms = `Costs <b>${fmtUsd(cost)}</b>. Pays <b>${fmtUsd(cost * offer.pays)}</b> if ${symbol} touches ${at} by ${by}, just before this trade is liquidated. If it never gets there, the ${fmtUsd(cost)} is spent.`;
    }
    if (state.covers && coverSay.innerHTML !== terms) coverSay.innerHTML = terms;

    const wallet = connectedWallet();
    const have = balances().spendable;
    const balance = wallet && have != null ? fmtUsd(have) : "—";
    if (q("[data-balance]").textContent !== balance) q("[data-balance]").textContent = balance;
    const minimum = perpLimits().minimum;
    const total = usd + (covering ? cost : 0);
    const short = wallet?.via === "passkey" && have != null && total > have + 0.005;
    const button = q("[data-open]");
    let label, tone = state.side === "long" ? "rise" : "fall", disabled = state.working;
    if (state.working) label = "Working…";
    else if (usd < minimum) { label = `The smallest trade is $${minimum}`; tone = ""; disabled = true; }
    else if (!wallet) label = `Sign in to ${state.side} ${symbol}`;
    else if (wallet.via !== "passkey") { label = "Sign in with your passkey to trade"; tone = "plain"; }
    else if (short) { label = `Not enough balance · ${fmtUsd(total - have)} short`; tone = ""; disabled = true; }
    else if (!isUnlocked()) label = `Unlock to ${state.side} ${symbol}`;
    else label = `${long ? "Long" : "Short"} ${symbol} ${state.leverage}× · $${usd}${covering ? " + cover" : ""}`;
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
    state.chart = LW.createChart(host, chartOptions(LW, { autoSize: true }));
    const add = (kind, legacy, options) => (state.chart.addSeries ? state.chart.addSeries(LW[kind], options) : state.chart[legacy](options));
    state.series = priceSeries(state.chart, LW, state.mode, { type: "price", precision: symbol === "SOL" ? 3 : 2, minMove: symbol === "SOL" ? 0.001 : 0.01 }, state.bars);
    state.volume = add("HistogramSeries", "addHistogramSeries", { priceFormat: { type: "volume" }, priceScaleId: "", lastValueVisible: false, priceLineVisible: false });
    state.chart.priceScale("").applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    state.legend = chartLegend(q("[data-chart]"), { title: NAMES[symbol], bar: state.bar, format: (n) => price(n).slice(1) });
    state.chart.timeScale().subscribeVisibleLogicalRangeChange(() => placeFaces());
    new ResizeObserver(() => placeFaces()).observe(host);
    state.chart.subscribeCrosshairMove((move) => {
      const at = move?.time != null ? state.bars.findIndex((b) => b.time === move.time) : -1;
      const index = at >= 0 ? at : state.bars.length - 1;
      state.legend.update(state.bars[index], state.bars[index - 1], state.bar);
    });
  }

  async function loadCandles() {
    buildChart();
    const bar = state.bar, load = ++state.loads;
    const note = q("[data-chart-note]");
    try {
      const end = Date.now();
      const rows = await hyperliquid({ type: "candleSnapshot", req: { coin: symbol, interval: bar, startTime: end - barSeconds() * 1000 * 320, endTime: end } });
      if (load !== state.loads || !state.series) return;
      const ratio = perpRatio(symbol);
      state.bars = (rows ?? []).map((c) => ({ time: local(Math.floor(c.t / 1000)), open: c.o * ratio, high: c.h * ratio, low: c.l * ratio, close: c.c * ratio, volume: Number(c.v) }));
      state.series.setData(seriesData(state.bars, state.mode));
      state.volume.setData(state.bars.map((b) => ({ time: b.time, value: b.volume, color: volumeColor(b.close >= b.open) })));
      state.legend.update(state.bars.at(-1), state.bars.at(-2), bar);
      note.hidden = state.bars.length > 0;
      if (!state.bars.length) note.textContent = "No chart for this market right now.";
    } catch {
      if (load === state.loads && !state.bars.length) { note.hidden = false; note.textContent = "The chart couldn't be loaded. Trying again…"; }
    }
    drawLines();
    placeFaces();
  }

  /// The price on screen moves the last candle, and starts the next one when its time comes.
  function tickCandle() {
    const live = now();
    const last = state.bars.at(-1);
    if (!live || !last || !state.series) return;
    const bucket = local(Math.floor(Date.now() / 1000 / barSeconds()) * barSeconds());
    if (bucket > last.time) state.bars.push({ time: bucket, open: last.close, high: Math.max(last.close, live), low: Math.min(last.close, live), close: live, volume: 0 });
    else { last.close = live; last.high = Math.max(last.high, live); last.low = Math.min(last.low, live); }
    state.series.update(seriesPoint(state.bars.at(-1), state.mode));
    placeFaces();
  }

  function drawLines() {
    if (!state.series) return;
    for (const line of state.lines) state.series.removePriceLine(line);
    state.lines = [];
    for (const p of state.positions.filter((x) => x.market === symbol)) {
      if (p.entry) state.lines.push(state.series.createPriceLine({ price: p.entry, color: "rgba(255,255,255,0.6)", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: `${p.side === "long" ? "Long" : "Short"} entry` }));
      if (p.liquidation) state.lines.push(state.series.createPriceLine({ price: p.liquidation, color: "#d8919a", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "Liquidation" }));
    }
  }

  // ---------- the people in the trade ----------

  /// A holder's position, as its own page.
  const positionPath = (h) => `/app/position/${h.address}/jupiter/${symbol}?side=${h.side}`;
  const lev = (x) => (Number.isFinite(Number(x)) ? `${Number(x) >= 10 ? Math.round(Number(x)) : Number(Number(x).toFixed(1))}×` : "");

  /// A trader's picture when they have one; otherwise the side as an arrow, so the dot says
  /// long or short on its own.
  function faceHTML(address, side) {
    const id = knownIdentity(address);
    return id?.avatar ? `<img src="${esc(id.avatar)}" alt="" referrerpolicy="no-referrer" data-fallback>` : `<span class="cface-arrow">${side === "long" ? "▲" : "▼"}</span>`;
  }
  /// How many of the largest positions carry a tag with their leverage, side and size.
  const TAGGED = 6;

  /// The largest open positions, each drawn at the candle and price it was opened at.
  function placeFaces() {
    const layer = q("[data-faces-layer]");
    if (!layer) return;
    const rows = state.faces && state.chart && state.bars.length ? state.holders?.rows ?? [] : [];
    const first = state.bars[0]?.time, seconds = barSeconds();
    const dots = [];
    for (const h of rows) {
      const at = h.openedAt;
      if (!at) continue;
      const time = local(Math.floor(at / 1000 / seconds) * seconds);
      if (first == null || time < first) continue;
      const x = state.chart.timeScale().timeToCoordinate(time);
      const y = state.series.priceToCoordinate(Number(h.entry));
      if (x == null || y == null || x < 10 || y < 10 || y > layer.clientHeight - 30) continue;
      // Two faces on the same spot would hide each other: the later one steps aside.
      const taken = dots.filter((d) => Math.abs(d.x - x) < 18 && Math.abs(d.y - y) < 18).length;
      if (taken > 2) continue;
      dots.push({ h, x, y: y + taken * 14 });
      if (dots.length >= FACES_MAX) break;
    }
    const signature = dots.map((d) => `${d.h.address}:${Math.round(d.x)}:${Math.round(d.y)}:${knownIdentity(d.h.address)?.avatar ? 1 : 0}`).join("|");
    if (layer.dataset.signature === signature) return;
    layer.dataset.signature = signature;
    // The dot grows with the position, against the largest one on screen.
    const largest = Math.max(...dots.map((d) => Number(d.h.size) || 0), 1);
    const sizeOf = (d) => Math.round(18 + 12 * Math.sqrt((Number(d.h.size) || 0) / largest));
    const labelOf = (d) => `${lev(d.h.leverage)} ${d.h.side === "long" ? "Long" : "Short"} · ${fmtUsd(Number(d.h.size), { compact: true })}`;
    // Tags go to the largest positions first. One that would cover a bigger one's tag is
    // left off, and near the price scale a tag sits on the dot's left instead.
    const TAG_W = 128, TAG_H = 20, edge = layer.clientWidth - 64;
    const tags = new Map(), boxes = [];
    for (const d of [...dots].sort((a, b) => Number(b.h.size) - Number(a.h.size))) {
      if (tags.size >= TAGGED) break;
      const r = sizeOf(d) / 2 + 5;
      const left = d.x + r + TAG_W > edge;
      const box = { x: left ? d.x - r - TAG_W : d.x + r, y: d.y - TAG_H / 2 };
      if (boxes.some((b) => Math.abs(b.x - box.x) < TAG_W && Math.abs(b.y - box.y) < TAG_H + 2)) continue;
      boxes.push(box);
      tags.set(d.h.address, { left, r });
    }
    layer.innerHTML = dots.map((d) => {
      const size = sizeOf(d), label = labelOf(d), tag = tags.get(d.h.address);
      const place = tag ? (tag.left ? `right:${(layer.clientWidth - d.x + tag.r).toFixed(1)}px` : `left:${(d.x + tag.r).toFixed(1)}px`) : "";
      return `<button class="cface ${d.h.side}" type="button" data-face="${esc(d.h.address)}" style="left:${d.x.toFixed(1)}px;top:${d.y.toFixed(1)}px;--d:${size}px" aria-label="${esc(label)}">${faceHTML(d.h.address, d.h.side)}</button>`
        + (tag ? `<span class="cface-tag ${d.h.side}" style="${place};top:${d.y.toFixed(1)}px">${esc(label)}</span>` : "");
    }).join("") + `<div class="cface-key"><span class="long">▲ Long</span><span class="short">▼ Short</span><span>${state.holders?.everyone ? "Largest open positions" : "Top traders' entries"} · bigger dot, bigger position</span></div>`;
  }

  function showTip(address, target) {
    const h = state.holders?.rows.find((x) => x.address === address);
    const tip = q("[data-tip]");
    if (!h || !tip) return;
    const pnl = Number(h.pnl), at = h.openedAt;
    tip.innerHTML = `<b>${esc(knownIdentity(address)?.name ?? short(address))}</b>
      <span><i class="badge-side ${h.side}">${lev(h.leverage)} ${h.side === "long" ? "Long" : "Short"}</i> ${fmtUsd(Number(h.size), { compact: true })}</span>
      <span class="muted">Opened at ${price(Number(h.entry))}${at ? ` · ${ago(at)}` : ""}</span>
      <span class="${pnl > 0 ? "up" : pnl < 0 ? "down" : "muted"}">${fmtUsd(pnl, { sign: true })}${h.pnlPercent == null ? "" : ` (${h.pnlPercent >= 0 ? "+" : ""}${Number(h.pnlPercent).toFixed(1)}%)`}</span>`;
    tip.hidden = false;
    const box = q("[data-chart]").getBoundingClientRect(), dot = target.getBoundingClientRect();
    const left = dot.left - box.left + 18, top = dot.top - box.top - 8;
    tip.style.left = `${Math.max(6, Math.min(box.width - tip.offsetWidth - 70, left))}px`;
    tip.style.top = `${Math.max(6, Math.min(box.height - tip.offsetHeight - 30, top))}px`;
  }

  async function loadHolders() {
    try {
      const out = await api(`/api/market-snapshot?view=perp-holders&market=${symbol}`, { ttl: 8_000 });
      const rows = (out.holders ?? []).filter((h) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(h.address ?? "")).sort((a, b) => Number(b.size) - Number(a.size));
      state.holders = { count: out.count ?? rows.length, rows, everyone: Boolean(out.everyone), longs: out.longs ?? null, shorts: out.shorts ?? null };
      // Names and pictures arrive a moment after the positions do.
      Promise.all(rows.slice(0, FACES_MAX + 8).map((h) => identity(h.address))).then(() => placeFaces());
    } catch { state.holders ??= { count: 0, rows: [] }; }
    q("[data-holders-count]").textContent = state.holders.count ? ` (${state.holders.count.toLocaleString("en-US")})` : "";
    if (state.tab === "holders") paintTable();
    if (state.stab === "latest") paintSide();
    placeFaces();
  }

  function holderRows(rows, latest) {
    return `<table class="table rows-tall"><thead><tr><th class="left">Trader</th><th class="left">Side</th><th>Position</th><th>Profit</th><th>Entry</th><th>${latest ? "Opened" : "Held for"}</th><th></th></tr></thead><tbody>${rows.map((h) => {
      const pnl = Number(h.pnl), at = h.openedAt;
      return `<tr class="link" data-who="${esc(h.address)}">
        <td class="left">${person(h.address, undefined, { size: 32, via: false })}</td>
        <td class="left"><i class="badge-side ${h.side}">${lev(h.leverage)} ${h.side === "long" ? "Long" : "Short"}</i></td>
        <td>${fmtUsd(Number(h.size))}<small>${h.units == null ? "" : `${Number(h.units).toLocaleString("en-US", { maximumFractionDigits: 4 })} ${symbol}`}</small></td>
        <td class="${pnl > 0 ? "up" : pnl < 0 ? "down" : "muted"}">${fmtUsd(pnl, { sign: true })}<small class="${pnl > 0 ? "up" : pnl < 0 ? "down" : "muted"}">${h.pnlPercent == null ? "" : `${h.pnlPercent >= 0 ? "▲" : "▼"} ${Math.abs(Number(h.pnlPercent)).toFixed(2)}%`}</small></td>
        <td>${price(Number(h.entry))}</td>
        <td class="muted">${at ? ago(at, { suffix: latest }) : "—"}</td>
        <td><a class="btn btn-ghost btn-xs" href="${esc(positionPath(h))}" data-link>Trades</a></td></tr>`;
    }).join("")}</tbody></table>`;
  }

  // ---------- the table under the chart ----------

  function paintTable() {
    $$("[data-tab]", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === state.tab)));
    const host = q("[data-table]");
    const hint = q("[data-hint]");
    q("[data-mine]").hidden = state.tab !== "positions";
    host.hidden = state.tab === "positions";
    if (state.tab === "positions") { hint.textContent = ""; return; }
    if (state.tab === "holders") {
      const latest = false;
      const h = state.holders;
      hint.textContent = h?.everyone
        ? `Everyone open on Jupiter · ${h.longs?.count?.toLocaleString("en-US") ?? "—"} long, ${h.shorts?.count?.toLocaleString("en-US") ?? "—"} short · largest ${Math.min(h.rows.length, 100)} shown`
        : "This week's top traders · open positions, largest first";
      const all = state.holders?.rows;
      if (!all) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
      if (!all.length) { host.innerHTML = `<div class="bnote">None of this week's top ${symbol} traders hold it right now.</div>`; return; }
      const rows = latest ? [...all].sort((a, b) => (b.openedAt ?? 0) - (a.openedAt ?? 0)).slice(0, 30) : all.slice(0, 100);
      const top = host.scrollTop;
      host.innerHTML = holderRows(rows, latest);
      host.scrollTop = top;
      hydratePeople(host);
      return;
    }
    if (state.tab === "leaders") {
      hint.textContent = "This week";
      const rows = state.leaders;
      if (!rows) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
      if (!rows.length) { host.innerHTML = `<div class="bnote">No one has traded ${symbol} here yet this week.</div>`; return; }
      host.innerHTML = `<table class="table rows-tall"><thead><tr><th class="rank">#</th><th class="left">Trader</th><th>Profit</th><th>Volume</th><th></th></tr></thead><tbody>${rows.map((t, i) => `<tr class="link" data-who="${esc(t.owner)}">
        <td class="rank">${i + 1}</td><td class="left">${person(t.owner, undefined, { size: 32, via: false })}</td>
        <td class="${t.pnl > 0 ? "up" : t.pnl < 0 ? "down" : ""}">${fmtUsd(t.pnl, { sign: true })}</td><td>${fmtUsd(t.volume, { compact: true })}</td>
        <td><button class="btn btn-ghost btn-xs" type="button" data-follow="${esc(t.owner)}">${isFollowing(t.owner) ? "Following" : "Follow"}</button></td></tr>`).join("")}</tbody></table>`;
      hydratePeople(host);
      Promise.all(rows.slice(0, 25).map((t) => identity(t.owner))).then(() => { if (state.tab === "leaders") hydratePeople(host); });
      return;
    }
    hint.textContent = "";
    if (!owner()) { host.innerHTML = `<div class="bnote">Sign in to see the trades you've made on ${symbol}.</div>`; return; }
    const rows = state.trades;
    if (!rows) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
    const mine = rows.filter((t) => t.market === symbol);
    if (!mine.length) { host.innerHTML = `<div class="bnote">You haven't traded ${symbol} here yet.</div>`; return; }
    host.innerHTML = `<table class="table"><thead><tr><th class="left">Trade</th><th>Size</th><th>Price</th><th>Profit</th><th>When</th></tr></thead><tbody>${mine.map((t) => `<tr>
      <td class="left"><span class="badge-side ${t.side}">${t.side === "long" ? "Long" : "Short"}</span> <span class="muted">${/increase|open/i.test(t.action) ? "Opened" : /liquidat/i.test(t.action) ? "Liquidated" : "Closed"}</span></td>
      <td>${fmtUsd(t.size, { compact: true })}</td><td>${price(t.price)}</td>
      <td class="${t.pnl > 0 ? "up" : t.pnl < 0 ? "down" : "muted"}">${t.pnl == null ? "—" : fmtUsd(t.pnl, { sign: true })}</td>
      <td class="muted">${t.at ? new Date(t.at * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : ""}</td></tr>`).join("")}</tbody></table>`;
  }

  // ---------- reads ----------

  async function loadOverview() {
    const who = owner();
    try {
      const out = await api(`/api/market-snapshot?view=perps${who ? `&owner=${who}` : ""}`);
      noteMarkets(out);
      state.positions = out.positions ?? [];
      state.usdc = out.usdc ?? null;
    } catch {}
    paintHeader(); paintTicket(); drawLines();
  }
  async function loadMarket() {
    try {
      const out = await api(`/api/market-snapshot?view=perp-market&market=${symbol}`, { ttl: 20_000 });
      state.pool = out.pool ?? null;
      state.leaders = out.traders ?? [];
    } catch { state.leaders ??= []; }
    paintPool();
    if (state.tab === "leaders") paintTable();
  }
  async function loadTrades() {
    const who = owner();
    if (!who) { state.trades = null; if (state.tab === "trades") paintTable(); return; }
    try { state.trades = (await api(`/api/market-snapshot?view=perp-trader&owner=${who}`, { ttl: 20_000 })).trades ?? []; } catch { state.trades ??= []; }
    if (state.tab === "trades") paintTable();
  }

  /// The cover on offer for the span picked, or the one the server put first.
  const coverOffer = () => (state.offer ? state.offer.spans?.find((s) => s.span === state.span) ?? state.offer : null);
  /// Enough shares to pay the stake back, and at least the smallest order the market takes.
  const coverCost = (offer, usd) => Math.max(offer.minimum, Math.ceil(usd / offer.pays * 100) / 100);
  const coverEnd = (offer) => new Date(offer.end * 1000).toLocaleDateString("en-US", { weekday: "short", day: "numeric", month: "short" });

  /// What cover is listed for the side and leverage on the ticket, read again every 15 seconds
  /// while it is on. A leverage nothing fits is the server's sentence, shown as it is.
  async function loadCover() {
    if (!state.covers) return;
    const key = `${state.side}:${state.leverage}`;
    if (state.offerFor !== key) { state.offer = null; state.coverProblem = ""; state.offerFor = key; paintTicket(); }
    try {
      const response = await fetch(`/api/market-snapshot?view=perp-protect&market=${symbol}&side=${state.side}&leverage=${state.leverage}`, { cache: "no-store" });
      const body = await response.json();
      if (state.offerFor !== key) return;
      if (response.ok) { state.offer = body; state.coverProblem = ""; }
      else if (body.reason === "leverage" || body.reason === "unlisted") { state.offer = null; state.coverProblem = body.error; }
    } catch {}
    if (!state.working) paintTicket();
  }

  /// Opens a position as the phone does; trading.js moves the AUSD across first if it has to
  /// and signs only a trade that calls the perps program and nothing else.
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
      const trade = await openPerp({ symbol, side, usd, leverage, cover, progress: (text) => { state.progress = text; paintTicket(); } });
      const covered = trade.covered ? ` · covered at ${price(offer.level)}, pays ${fmtUsd(trade.cover?.order?.shares > 0 ? trade.cover.order.shares : cover.usd * offer.pays)}` : "";
      toast({ title: `${side === "long" ? "Long" : "Short"} ${symbol} ${leverage}×`, sub: `$${usd} in · entry ≈ ${price(trade.quote?.entry ?? now())}${covered}`, amount: fmtUsd(usd * leverage) });
      if (trade.covered === false) state.problem = "The cover didn't go through. The trade is open without it.";
      setTimeout(() => { loadOverview(); loadTrades(); refreshBalances(); document.dispatchEvent(new CustomEvent("positions")); }, 4_000);
    } catch (error) {
      state.problem = error instanceof Refused ? error.message : "That didn't go through. Nothing was spent.";
    } finally {
      state.working = false; state.progress = "";
      paintTicket();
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
    if (stab) { state.stab = stab.dataset.stab; paintSide(); if (state.stab === "book") loadBook(); return; }
    if (event.target.closest("[data-cover]")) { state.covers = !state.covers; paintTicket(); loadCover(); return; }
    const amount = event.target.closest("[data-amount]");
    if (amount) { q("[data-usd]").value = amount.dataset.amount; paintTicket(); return; }
    if (event.target.closest("[data-open]")) { event.stopPropagation(); open(); return; }
    const mode = event.target.closest("[data-mode]");
    if (mode) {
      if (mode.dataset.mode === state.mode) return;
      state.mode = mode.dataset.mode;
      setChartMode(state.mode);
      $$("[data-mode]", el).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === state.mode)));
      if (state.chart && state.series) {
        state.chart.removeSeries(state.series);
        state.lines = [];
        state.series = priceSeries(state.chart, window.LightweightCharts, state.mode, { type: "price", precision: symbol === "SOL" ? 3 : 2, minMove: symbol === "SOL" ? 0.001 : 0.01 }, state.bars);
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
      loadCandles().then(() => showLatest(state.chart, state.bars.length));
      return;
    }
    const tab = event.target.closest("[data-tab]");
    if (tab) { state.tab = tab.dataset.tab; q("[data-table]").scrollTop = 0; paintTable(); if (state.tab === "trades") loadTrades(); return; }
    const follow = event.target.closest("[data-follow]");
    if (follow) { toggleFollow(follow.dataset.follow, knownIdentity(follow.dataset.follow)?.name ?? null); follow.textContent = isFollowing(follow.dataset.follow) ? "Following" : "Follow"; return; }
    const face = event.target.closest("[data-face]");
    if (face) { const h = state.holders?.rows.find((x) => x.address === face.dataset.face); if (h) navigate(positionPath(h)); return; }
    const row = event.target.closest("tr.link[data-who]");
    if (row && !event.target.closest("a, button")) { openPerson(row.dataset.who); return; }
    const faces = event.target.closest("[data-faces]");
    if (faces) {
      state.faces = !state.faces;
      try { localStorage.setItem(FACES_KEY, state.faces ? "on" : "off"); } catch {}
      faces.setAttribute("aria-pressed", String(state.faces));
      placeFaces();
      return;
    }
    const star = event.target.closest("[data-star]");
    if (star) { star.setAttribute("aria-pressed", String(toggleWatching(`perp:${symbol}`, { symbol, name: NAMES[symbol] }))); return; }
    if (event.target.closest("[data-copy]")) { navigator.clipboard?.writeText(location.href).then(() => toast({ title: "Link copied" })).catch(() => {}); return; }
    if (event.target.closest("[data-full]")) {
      if (document.fullscreenElement) document.exitFullscreen?.(); else q("[data-pane]").requestFullscreen?.().catch(() => {});
    }
  });
  el.addEventListener("input", (event) => {
    if (event.target.closest("[data-usd]")) paintTicket();
    if (event.target.closest("[data-levr]")) { state.leverage = Number(event.target.value); paintTicket(); }
  });
  el.addEventListener("change", (event) => {
    if (event.target.closest("[data-span]")) { state.span = event.target.value; paintTicket(); }
    if (event.target.closest("[data-levr]")) loadCover();
  });
  el.addEventListener("mouseover", (event) => { const face = event.target.closest("[data-face]"); if (face) showTip(face.dataset.face, face); });
  el.addEventListener("mouseout", (event) => { if (event.target.closest("[data-face]")) q("[data-tip]").hidden = true; });

  // L and S pick the side anywhere on the page except inside a field.
  const onKey = (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.target && (event.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName))) return;
    const key = event.key.toLowerCase();
    if (key === "l" || key === "s") { state.side = key === "l" ? "long" : "short"; paintTicket(); loadCover(); event.preventDefault(); }
  };
  document.addEventListener("keydown", onKey);

  paintHeader(); paintTicket(); paintTable(); paintSide();
  const stopPositions = mountPositions(q("[data-mine]"));
  const stops = [
    poll(loadOverview, 10_000), poll(loadMarket, 30_000), poll(loadCandles, 60_000), poll(loadHolders, 15_000), poll(loadCover, 15_000), poll(loadBook, 2_000),
    onLive(() => { paintHeader(); tickCandle(); if (!state.working) paintTicket(); }),
  ];
  const onWallet = () => { loadOverview(); loadTrades(); paintTicket(); };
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
    stops.forEach((stop) => stop()); stopPositions();
    document.removeEventListener("wallet", onWallet); document.removeEventListener("session", onWallet);
    document.removeEventListener("balances", onBalances); document.removeEventListener("keydown", onKey);
    state.legend?.remove(); state.chart?.remove(); state.chart = null; state.series = null;
  };
}
