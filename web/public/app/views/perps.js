import { $, $$, esc, api, poll, fmtUsd, chartOptions, candleOptions, connectedWallet, toast, MARKET_LOGOS } from "../app.js";
import { PERPS, Refused, postJSON, signSolana, topUpSolana } from "../bets.js";
import { deriveSolanaKey } from "../keys.js";
import { isUnlocked, session } from "../session.js";

const STYLE = `<style>
.pp-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 18px; }
.pp-head .sub { margin-top: 4px; }
.pp-grid { display: grid; grid-template-columns: minmax(0, 1fr) 360px; gap: 20px; align-items: start; }
@media (max-width: 1100px) { .pp-grid { grid-template-columns: 1fr; } }
.pp-main { padding: 20px; display: grid; gap: 16px; }
.pp-top { display: flex; align-items: center; gap: 14px; }
.pp-top img { width: 40px; height: 40px; border-radius: 50%; }
.pp-price { font: 800 32px/1.1 var(--mono); letter-spacing: -0.02em; transition: color .25s; }
.pp-price.tick-up { color: var(--rise); } .pp-price.tick-down { color: var(--fall); }
.pp-chart { height: 340px; }
.pp-ticket { padding: 18px; display: grid; gap: 14px; }
.pp-sides { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.pp-sides button { height: 40px; border-radius: 10px; border: 1px solid var(--line); background: var(--panel); color: var(--muted); font-weight: 800; cursor: pointer; }
.pp-sides button[aria-pressed="true"].long { background: var(--rise-soft); color: var(--rise); border-color: var(--rise); }
.pp-sides button[aria-pressed="true"].short { background: var(--fall-soft); color: var(--fall); border-color: var(--fall); }
.pp-field { display: grid; gap: 6px; font-size: 12px; color: var(--muted); }
.pp-field input { height: 40px; padding: 0 12px; border-radius: 10px; border: 1px solid var(--line-strong); background: var(--card); color: var(--text); font: 700 16px var(--mono); }
.pp-levs { display: flex; gap: 6px; flex-wrap: wrap; }
.pp-levs .chip[aria-pressed="true"] { background: var(--text); color: #000; }
.pp-lines { display: grid; gap: 6px; font-size: 13px; }
.pp-lines div { display: flex; justify-content: space-between; color: var(--muted); }
.pp-lines b { color: var(--text); font-variant-numeric: tabular-nums; }
.pp-open { height: 46px; font-size: 15px; font-weight: 800; color: #000; }
.pp-open.long { background: var(--rise); } .pp-open.short { background: var(--fall); }
.pp-progress { font-size: 13px; color: var(--muted); }
.pp-problem { font-size: 13px; color: var(--fall); }
.pp-row { display: flex; align-items: center; gap: 12px; padding: 12px 16px; border-bottom: 1px solid var(--line); font-size: 13px; }
.pp-row:last-child { border-bottom: 0; }
.pp-row .grow { flex: 1; min-width: 0; }
.pp-row .meta { font-size: 11px; color: var(--muted); }
.pp-row .pnl { text-align: right; font-weight: 800; font-variant-numeric: tabular-nums; }
.pp-note { padding: 14px 16px; font-size: 12px; color: var(--muted); }
</style>`;

const SYMBOLS = ["BTC", "ETH", "SOL"];
const LEVERAGES = [2, 5, 10, 20, 50];
const HL = "https://api.hyperliquid.xyz/info";
/// Jupiter's open fee (0.06%) and its usual price impact at these sizes (0.01%), as the app shows.
const FEE_RATE = 0.0007;
const local = (seconds) => seconds - new Date(seconds * 1000).getTimezoneOffset() * 60;
const price = (n) => (n == null ? "—" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: n < 100 ? 3 : 2 }));
const signed = (n) => `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`;

async function hyperliquid(body) {
  const response = await fetch(HL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

export default async function mount(el, params) {
  const query = params?.query ?? {};
  const state = {
    symbol: SYMBOLS.includes(String(query.market ?? "").toUpperCase()) ? String(query.market).toUpperCase() : "BTC",
    side: query.side === "short" ? "short" : "long", leverage: 5,
    markets: [], positions: [], usdc: null, ratio: {}, mids: {}, live: null, last: null,
    chart: null, series: null, lines: [], working: false,
  };
  const owner = () => connectedWallet()?.solana ?? (location.hostname === "localhost" ? query.owner ?? null : null);
  const market = () => state.markets.find((m) => m.symbol === state.symbol);

  el.innerHTML = `${STYLE}
    <div class="pp-head">
      <div><h1>Perps</h1><div class="sub">Long or short, up to 50×. Paid from your balance.</div></div>
      <div class="seg seg-sm" id="pp-markets">${SYMBOLS.map((s) => `<button data-market="${s}" aria-selected="${s === state.symbol}">${s}</button>`).join("")}</div>
    </div>
    <div class="pp-grid">
      <div style="display:grid;gap:20px">
        <div class="card pp-main">
          <div class="pp-top"><img data-logo alt=""><div><h2 data-name></h2><div class="sub" data-change></div></div><div style="margin-left:auto;text-align:right"><div class="pp-price" data-price>—</div><div class="sub">live</div></div></div>
          <div class="pp-chart" data-chart></div>
        </div>
        <div class="card" id="pp-positions"><div class="card-head"><h3>Your positions</h3></div><div class="pp-note">Reading…</div></div>
      </div>
      <div class="card pp-ticket">
        <div class="pp-sides"><button class="long" data-side="long">Long</button><button class="short" data-side="short">Short</button></div>
        <label class="pp-field">Margin (USD)<input data-usd inputmode="decimal" value="20"></label>
        <div class="pp-field">Leverage<div class="pp-levs">${LEVERAGES.map((l) => `<button class="chip" data-lev="${l}">${l}×</button>`).join("")}</div></div>
        <div class="pp-lines">
          <div><span>Position</span><b data-size>—</b></div>
          <div><span>Entry</span><b data-entry>—</b></div>
          <div><span>Liquidation</span><b data-liq class="down">—</b></div>
          <div><span>Est. fees</span><b data-fee>—</b></div>
        </div>
        <button class="btn pp-open" data-open></button>
        <div class="pp-progress" data-progress></div>
        <div class="pp-problem" data-problem></div>
      </div>
    </div>`;

  const stake = () => { const n = Number($("[data-usd]", el).value); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; };
  const livePrice = (symbol) => {
    const mid = state.mids[symbol], ratio = state.ratio[symbol];
    return mid && ratio ? mid * ratio : state.markets.find((m) => m.symbol === symbol)?.price ?? null;
  };

  function paintHeader() {
    const m = market();
    $("[data-logo]", el).src = MARKET_LOGOS?.[state.symbol] ?? "";
    $("[data-name]", el).textContent = `${state.symbol} perpetual`;
    $("[data-change]", el).innerHTML = m?.change != null ? `<span class="${m.change >= 0 ? "up" : "down"}">${m.change >= 0 ? "▲" : "▼"} ${Math.abs(m.change).toFixed(2)}%</span> 24h` : "";
    const now = livePrice(state.symbol);
    const el2 = $("[data-price]", el);
    if (now != null && state.last != null && now !== state.last) {
      el2.classList.remove("tick-up", "tick-down");
      el2.classList.add(now > state.last ? "tick-up" : "tick-down");
      clearTimeout(el2._fade);
      el2._fade = setTimeout(() => el2.classList.remove("tick-up", "tick-down"), 450);
    }
    state.last = now;
    el2.textContent = price(now);
  }

  function paintTicket() {
    $$("[data-side]", el).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.side === state.side)));
    $$("[data-lev]", el).forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.lev) === state.leverage)));
    const usd = stake(), size = usd * state.leverage, entry = livePrice(state.symbol);
    const long = state.side === "long";
    const liq = entry ? (long ? entry * (1 - 1 / state.leverage + 0.0027) : entry * (1 + 1 / state.leverage - 0.0027)) : null;
    $("[data-size]", el).textContent = usd > 0 ? fmtUsd(size) : "—";
    $("[data-entry]", el).textContent = entry ? `≈ ${price(entry)}` : "—";
    $("[data-liq]", el).textContent = liq && usd > 0 ? `≈ ${price(liq)}` : "—";
    $("[data-fee]", el).textContent = usd > 0 ? fmtUsd(size * FEE_RATE) : "—";
    const button = $("[data-open]", el);
    button.className = `btn pp-open ${state.side}`;
    button.disabled = state.working || usd < 10;
    button.textContent = state.working ? "Working…"
      : usd < 10 ? "The smallest trade is $10"
      : !isUnlocked() ? `Unlock with your passkey to ${state.side} ${state.symbol}`
      : `${long ? "Long" : "Short"} ${state.symbol} ${state.leverage}× · $${usd}`;
  }

  /// A position marked at the live price: profit and value move by the same dollars.
  const marked = (p) => {
    const now = livePrice(p.market);
    if (!now || !p.mark) return p;
    const moved = p.size * (now - p.mark) / p.mark * (p.side === "long" ? 1 : -1);
    return { ...p, pnl: p.pnl + moved, value: p.value + moved, pnlPercent: p.collateral > 0 ? p.pnlPercent + (moved / p.collateral) * 100 : p.pnlPercent };
  };

  function paintPositions() {
    const box = $("#pp-positions", el);
    if (!owner()) {
      box.innerHTML = `<div class="card-head"><h3>Your positions</h3></div><div class="pp-note">${connectedWallet() ? "Sign in with your passkey once on this browser to see your positions." : "Connect with your passkey to see your positions."}</div>`;
      return;
    }
    const rows = state.positions.map(marked);
    box.innerHTML = `<div class="card-head"><h3>Your positions</h3></div>` + (rows.length
      ? rows.map((p) => `<div class="pp-row"><div class="grow"><div><b class="${p.side === "long" ? "up" : "down"}">${p.side === "long" ? "Long" : "Short"}</b> <b>${esc(p.market)}</b> · ${Math.round(p.leverage)}×</div><div class="meta">${fmtUsd(p.size)} · entry ${price(p.entry)} · liq ${price(p.liquidation)}</div></div>` +
          `<div class="pnl ${p.pnl >= 0 ? "up" : "down"}">${signed(p.pnl)}<div class="meta">${p.pnlPercent >= 0 ? "+" : ""}${p.pnlPercent.toFixed(1)}% on margin</div></div>` +
          `<button class="btn btn-ghost" data-close="${esc(p.id)}" ${state.working ? "disabled" : ""}>Close ${fmtUsd(p.value)}</button></div>`).join("")
      : `<div class="pp-note">No open positions.</div>`);
  }

  function buildChart() {
    const LW = window.LightweightCharts;
    if (!LW || state.chart) return;
    const host = $("[data-chart]", el);
    state.chart = LW.createChart(host, chartOptions(LW, { timeScale: { timeVisible: true } }));
    state.series = state.chart.addSeries ? state.chart.addSeries(LW.CandlestickSeries, candleOptions()) : state.chart.addCandlestickSeries(candleOptions());
    new ResizeObserver(() => state.chart?.applyOptions({ width: host.clientWidth, height: host.clientHeight })).observe(host);
  }

  async function loadCandles() {
    buildChart();
    try {
      const now = Date.now();
      const rows = await hyperliquid({ type: "candleSnapshot", req: { coin: state.symbol, interval: "15m", startTime: now - 15 * 60_000 * 160, endTime: now } });
      const ratio = state.ratio[state.symbol] ?? 1;
      state.series?.setData((rows ?? []).map((c) => ({ time: local(Math.floor(c.t / 1000)), open: c.o * ratio, high: c.h * ratio, low: c.l * ratio, close: c.c * ratio })));
    } catch {}
    drawLines();
  }

  function drawLines() {
    if (!state.series) return;
    for (const line of state.lines) state.series.removePriceLine(line);
    state.lines = [];
    for (const p of state.positions.filter((x) => x.market === state.symbol)) {
      if (p.entry) state.lines.push(state.series.createPriceLine({ price: p.entry, color: "rgba(255,255,255,0.6)", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: `${p.side === "long" ? "Long" : "Short"} entry` }));
      if (p.liquidation) state.lines.push(state.series.createPriceLine({ price: p.liquidation, color: "#ff5c5c", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "Liq." }));
    }
  }

  async function loadOverview() {
    const who = owner();
    try {
      const out = await api(`/api/market-snapshot?view=perps${who ? `&owner=${who}` : ""}`);
      state.markets = out.markets ?? [];
      state.positions = out.positions ?? [];
      state.usdc = out.usdc ?? null;
      // Jupiter's price against Hyperliquid's mid at the same moment, smoothed, so the live price
      // between reads is Jupiter's and not Hyperliquid's.
      for (const m of state.markets) {
        const mid = state.mids[m.symbol];
        if (!m.price || !mid) continue;
        const ratio = m.price / mid;
        if (Math.abs(ratio - 1) < 0.01) state.ratio[m.symbol] = state.ratio[m.symbol] ? state.ratio[m.symbol] * 0.6 + ratio * 0.4 : ratio;
      }
    } catch {}
    paintHeader(); paintTicket(); paintPositions(); drawLines();
  }

  async function tickMids() {
    try {
      const mids = await hyperliquid({ type: "allMids" });
      for (const s of SYMBOLS) if (Number(mids?.[s]) > 0) state.mids[s] = Number(mids[s]);
      const now = livePrice(state.symbol);
      if (now && state.series) {
        const data = state.series.data?.() ?? [];
        const bar = data.at(-1);
        if (bar) state.series.update({ ...bar, close: now, high: Math.max(bar.high, now), low: Math.min(bar.low, now) });
      }
      paintHeader(); paintTicket();
      if (state.positions.length) paintPositions();
    } catch {}
  }

  const fresh = async (who) => (await fetch(`/api/market-snapshot?view=perps&owner=${who}`, { cache: "no-store" }).then((r) => r.json()));

  /// Opens a position as the phone does: the account set up (its first bet or trade is the app's),
  /// AUSD moved across if the Solana side's USDC is short, then Jupiter's trade, signed only if it
  /// calls Jupiter Perps and nothing else and is addressed to this account.
  async function open() {
    if (!isUnlocked()) { document.dispatchEvent(new CustomEvent("desk:unlock")); return; }
    const progress = (text) => { $("[data-progress]", el).textContent = text; };
    const usd = stake(), symbol = state.symbol, side = state.side, leverage = state.leverage;
    state.working = true;
    $("[data-problem]", el).textContent = "";
    paintTicket(); paintPositions();
    const current = session();
    const key = deriveSolanaKey(current.prf);
    const who = key.address;
    try {
      const account = await fetch(`/api/market-snapshot?view=bets&owner=${who}`, { cache: "no-store" }).then((r) => r.json());
      if (account.balance && !account.balance.fuelled && account.fuel > 0) {
        throw new Refused("Your first trade sets up your account, so make it in the app. After that, trade here any time.");
      }
      const short = usd - ((await fresh(who)).usdc ?? 0);
      if (short > 0.005) {
        await topUpSolana({ current, owner: who, short, progress, arrived: async () => ((await fresh(who)).usdc ?? 0) >= usd - 0.005 });
      }
      progress("Opening your trade…");
      const trade = await postJSON("/api/market-snapshot?view=perp-open", { owner: who, market: symbol, side, usd, leverage });
      await postJSON("/api/market-snapshot?view=perp-send", { transaction: signSolana(trade.transaction, key, PERPS), action: trade.action });
      progress("");
      toast({ title: `${side === "long" ? "Long" : "Short"} ${symbol} ${leverage}×`, sub: `$${usd} margin · entry ≈ ${price(trade.quote?.entry ?? livePrice(symbol))}`, amount: fmtUsd(usd * leverage) });
      setTimeout(loadOverview, 4_000);
    } catch (error) {
      progress("");
      $("[data-problem]", el).textContent = error instanceof Refused ? error.message : "That didn't go through. Nothing was spent.";
    } finally {
      key.seed.fill(0);
      state.working = false;
      paintTicket(); paintPositions();
    }
  }

  async function close(position) {
    if (!isUnlocked()) { document.dispatchEvent(new CustomEvent("desk:unlock")); return; }
    state.working = true;
    paintTicket(); paintPositions();
    const key = deriveSolanaKey(session().prf);
    try {
      const trade = await postJSON("/api/market-snapshot?view=perp-close", { owner: key.address, position });
      await postJSON("/api/market-snapshot?view=perp-send", { transaction: signSolana(trade.transaction, key, PERPS), action: trade.action });
      toast({ title: `Closed ${trade.market}`, sub: trade.quote?.pnl != null ? `${signed(trade.quote.pnl)} after fees` : "Back in your balance", amount: trade.quote?.receive != null ? fmtUsd(trade.quote.receive) : "" });
      setTimeout(loadOverview, 4_000);
    } catch (error) {
      $("[data-problem]", el).textContent = error instanceof Refused ? error.message : "That didn't go through. Nothing was closed.";
    } finally {
      key.seed.fill(0);
      state.working = false;
      paintTicket(); paintPositions();
    }
  }

  el.addEventListener("click", (event) => {
    const m = event.target.closest("[data-market]");
    if (m) {
      state.symbol = m.dataset.market;
      $$("#pp-markets button", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.market === state.symbol)));
      history.replaceState({}, "", `/app/perps?market=${state.symbol}`);
      state.last = null;
      paintHeader(); paintTicket(); loadCandles();
      return;
    }
    const side = event.target.closest("[data-side]");
    if (side) { state.side = side.dataset.side; paintTicket(); return; }
    const lev = event.target.closest("[data-lev]");
    if (lev) { state.leverage = Number(lev.dataset.lev); paintTicket(); return; }
    if (event.target.closest("[data-open]")) { open(); return; }
    const closing = event.target.closest("[data-close]");
    if (closing) close(closing.dataset.close);
  });
  el.addEventListener("input", (event) => { if (event.target.closest("[data-usd]")) paintTicket(); });

  paintTicket();
  await tickMids();
  await loadOverview();
  await loadCandles();
  const stops = [poll(loadOverview, 6_000), poll(tickMids, 1_000)];
  const onWallet = () => loadOverview();
  document.addEventListener("wallet", onWallet);
  document.addEventListener("session", onWallet);
  return () => { stops.forEach((stop) => stop()); document.removeEventListener("wallet", onWallet); document.removeEventListener("session", onWallet); state.chart?.remove(); };
}
