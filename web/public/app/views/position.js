import { $, $$, esc, api, poll, fmtUsd, fmtPrice, fmtPct, dirClass, logo, MARKET_LOGOS, person, hydratePeople, chartOptions, head, markets, handoff, navigate, CANDLE_UP, CANDLE_DOWN } from "../app.js";
import { MAJORS } from "../live.js";

// One position of a trader's: the price with a dot wherever they bought and sold, what it made,
// and every fill by day. The phone's TraderPositionScreen, on the web.

const CSS = `<style>
.ps { max-width: 820px; margin: 0 auto; display: grid; gap: 16px; }
.ps-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.ps-head { display: flex; align-items: center; gap: 12px; }
.ps-head .name { flex: 1; min-width: 0; display: grid; gap: 3px; }
.ps-head .name b { display: flex; align-items: center; gap: 8px; font-size: 19px; font-weight: 800; }
.ps-head .price { display: grid; gap: 3px; text-align: right; }
.ps-head .price b { font-size: 17px; font-weight: 700; }
.ps-chart { position: relative; height: 300px; }
.ps-chart .empty { position: absolute; inset: 0; display: grid; place-items: center; padding: 0; }
.ps-mark { display: flex; align-items: center; gap: 10px; min-height: 40px; padding: 0 16px; border-top: 1px solid var(--line); font-size: 13px; }
.ps-mark i { width: 9px; height: 9px; border-radius: 50%; flex: none; }
.ps-mark .gap { flex: 1; }
.ps-ranges { display: flex; justify-content: center; padding: 10px 16px 14px; }
.ps-sum { display: grid; gap: 14px; }
.ps-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; padding-top: 14px; border-top: 1px solid var(--line); }
.ps-day td { height: 36px; font-size: 12px; font-weight: 700; color: var(--text-2); background: var(--card-2); }
.ps-fill b { display: block; font-size: 14px; }
.ps-fill small { display: block; font-size: 12px; color: var(--muted); font-weight: 500; }
.ps-trade { display: flex; justify-content: center; }
.ps-trade .btn { min-width: 260px; }
</style>`;

const DAY = 86_400_000;
const RANGES = [["trade", "Trade"], ["1D", "1D"], ["1W", "1W"], ["1M", "1M"], ["3M", "3M"], ["1Y", "1Y"]];
const SPANS = { "1D": DAY, "1W": 7 * DAY, "1M": 30 * DAY, "3M": 90 * DAY, "1Y": 365 * DAY };
/// The order-book exchange's candle names, by width, for the positions read in the browser.
const BOOK_BARS = [["1m", 60_000], ["5m", 300_000], ["15m", 900_000], ["1H", 3_600_000], ["4H", 14_400_000], ["1D", DAY], ["1W", 7 * DAY]];
const VENUES = { jupiter: "Jupiter", phoenix: "Phoenix", hyperliquid: "Hyperliquid" };
const local = (seconds) => seconds - new Date(seconds * 1000).getTimezoneOffset() * 60;
const EVM = /^0x[0-9a-fA-F]{40}$/;

const sameYear = (ms) => new Date(ms).getFullYear() === new Date().getFullYear();
const day = (ms) => new Date(ms).toLocaleDateString("en-US", sameYear(ms) ? { weekday: "short", month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" });
const clock = (ms) => new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
const moment = (ms) => `${new Date(ms).toLocaleDateString("en-US", sameYear(ms) ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", year: "numeric" })} at ${clock(ms)}`;
const money = (n) => (n == null ? "—" : `$${fmtPrice(n, n >= 1000 ? 2 : n >= 1 ? 3 : 6)}`);

/// "23.5 days", "4.4 hrs", "12 min": how long a position was held.
function hold(ms) {
  if (!(ms > 0)) return "—";
  const minutes = ms / 60_000;
  if (minutes < 60) return `${Math.max(1, Math.round(minutes))} min`;
  const hours = minutes / 60;
  return hours < 48 ? `${hours.toFixed(1)} hrs` : `${(hours / 24).toFixed(1)} days`;
}

/// The stretch a chart shows and the candle that gives it about two hundred points, as the
/// server frames it: "trade" is the position with room either side, the rest end now.
function frameFor(range, { openedAt, closedAt }, bars) {
  const now = Date.now();
  let from, to;
  if (SPANS[range]) { to = now; from = now - SPANS[range]; }
  else {
    const start = openedAt ?? (closedAt ?? now) - 7 * DAY, end = closedAt ?? now;
    const pad = Math.max((end - start) * 0.35, 3 * 3_600_000);
    from = start - pad; to = Math.min(now, end + pad);
  }
  const step = bars.find(([, width]) => (to - from) / width <= 240) ?? bars.at(-1);
  return { from, to, bar: step[0], stepMs: step[1] };
}

function marksOf(fills, stepMs) {
  const out = new Map();
  for (const fill of fills) {
    const at = Math.floor(fill.at / stepMs) * stepMs, key = `${at}:${fill.side}`;
    const mark = out.get(key) ?? { at, side: fill.side, usd: 0, count: 0, label: fill.label };
    mark.usd = fill.usd == null || mark.usd == null ? null : mark.usd + fill.usd;
    mark.count += 1;
    out.set(key, mark);
  }
  return [...out.values()].sort((a, b) => a.at - b.at);
}

/// What the page asks the server for, by venue: a perp venue, Solana, or an EVM chain's number.
function positionURL({ address, venue, asset, query }, range) {
  const q = new URLSearchParams({ view: "trader-position", address, range });
  if (VENUES[venue]) { q.set("kind", "perp"); q.set("chain", venue); }
  else if (venue === "solana") { q.set("kind", "spot"); q.set("chain", "solana:solana"); }
  else if (/^\d{1,9}$/.test(venue)) { q.set("kind", "spot"); q.set("chain", `evm:${venue}`); }
  else return null;
  q.set("asset", asset);
  for (const key of ["at", "closed", "side"]) if (query[key]) q.set(key, query[key]);
  return `/api/market-snapshot?${q}`;
}

/// The chain's latest block, which open positions on the order-book exchange are timed from.
async function chainHead() {
  if (head()) return head();
  await new Promise((resolve) => { document.addEventListener("markets", resolve, { once: true }); setTimeout(resolve, 5_000); });
  return head();
}

/// A position on the order-book exchange, read in the browser from what its pages already use:
/// an open one from the trader's positions, a closed one from their closed trades. Each has an
/// opening and, once closed, a closing; there is no finer record of its fills.
async function bookDetail({ address, asset, query }, range) {
  const market = asset.toUpperCase(), side = query.side;
  let position, fills;
  if (query.closed) {
    const out = await api(`/api/traders?view=history&address=${address}`, { ttl: 120_000 });
    const closed = Number(query.closed);
    const t = (out.trades ?? []).find((x) => x.market === market && Number(x.time) * 1000 === closed && (!side || x.side === side));
    if (!t) throw Object.assign(new Error("missing"), { status: 404 });
    const openedAt = t.holdSeconds != null ? closed - t.holdSeconds * 1000 : null;
    const buyFirst = t.side === "long";
    fills = [
      { at: closed, label: t.liquidated ? "Liquidated" : "Closed", side: buyFirst ? "sell" : "buy", usd: null, price: Number(t.exit) },
      ...(openedAt != null ? [{ at: openedAt, label: "Opened", side: buyFirst ? "buy" : "sell", usd: null, price: Number(t.entry) }] : []),
    ];
    position = { kind: "perp", venue: "", symbol: market, side: t.side, leverage: t.leverage, pnl: Number(t.pnl), pct: null, value: null, openedAt, closedAt: closed, fills: fills.length };
  } else {
    const out = await api(`/api/traders?view=trader&address=${address}`, { ttl: 10_000 });
    const p = (out.traders?.[0]?.positions ?? []).find((x) => x.market === market && (!side || x.side === side));
    if (!p) throw Object.assign(new Error("missing"), { status: 404 });
    const h = await chainHead();
    const openedAt = h?.block && p.entryBlock ? h.time - (h.block - p.entryBlock) * (h.blockMs ?? 400) : null;
    fills = openedAt ? [{ at: openedAt, label: "Opened", side: p.side === "long" ? "buy" : "sell", usd: Number(p.entry) * Number(p.size), price: Number(p.entry) }] : [];
    position = { kind: "perp", venue: "", symbol: market, side: p.side, leverage: p.leverage, pnl: Number(p.pnl), pct: p.pnlPercent, value: Number(p.value), entry: Number(p.entry), openedAt, closedAt: null, fills: fills.length };
  }
  const frame = frameFor(range, position, BOOK_BARS);
  const out = await api(`/api/v1/markets/${market}/candles?bar=${frame.bar}`, { ttl: 30_000 }).catch(() => null);
  const candles = out?.candles ?? out?.data?.candles ?? [];
  const line = candles.map((c) => [Number(c.time) * 1000, Number(c.close)]).filter(([t, c]) => Number.isFinite(c) && t >= frame.from - frame.stepMs && t <= frame.to);
  return { position, price: line.at(-1)?.[1] ?? null, fills, line, marks: marksOf(fills.filter((f) => f.at >= frame.from && f.at <= frame.to), frame.stepMs) };
}

export default async function mount(el, params) {
  const { address, venue } = params;
  const book = venue === "perpl";
  const state = { range: "trade", detail: null, failed: null, selected: null, chart: null, series: null, points: [], load: 0 };

  el.innerHTML = `${CSS}<div class="ps">
    <div class="ps-top"><button class="btn btn-ghost btn-xs" type="button" data-back>← Back</button><span data-who>${person(address, undefined, { size: 24, via: false, link: EVM.test(address) })}</span></div>
    <header class="ps-head" data-head><div class="skel" style="width:200px"></div></header>
    <section class="card">
      <div class="ps-chart" data-chart><div class="empty pulse" data-note>Reading…</div></div>
      <div class="ps-mark" data-mark></div>
      <div class="ps-ranges"><div class="seg seg-sm" role="tablist">${RANGES.map(([key, label]) => `<button type="button" data-range="${key}" aria-selected="${key === state.range}">${label}</button>`).join("")}</div></div>
    </section>
    <section class="card card-pad ps-sum" data-sum><div class="skel"></div></section>
    <section class="card" data-fills></section>
    <div class="ps-trade" data-trade></div>
  </div>`;
  hydratePeople(el);
  const q = (selector) => $(selector, el);

  const p = () => state.detail?.position;
  const isPerp = () => p()?.kind === "perp";
  const venueName = () => VENUES[venue] ?? p()?.venue ?? "";

  function paintHead() {
    const pos = p();
    if (!pos) return;
    const badge = pos.kind === "perp" && pos.side ? `<i class="badge-side ${pos.side}">${pos.leverage ? `${Math.round(pos.leverage * 10) / 10}× ` : ""}${pos.side === "long" ? "Long" : "Short"}</i>` : "";
    const where = isPerp() ? (venueName() ? `Perp on ${venueName()}` : "Perp") : pos.venue;
    q("[data-head]").innerHTML = `${logo(pos.logo ?? MARKET_LOGOS[pos.symbol], pos.symbol, 44)}
      <div class="name"><b>${esc(pos.symbol)} ${badge}</b><span class="sub">${esc(where)}</span></div>
      ${state.detail.price != null ? `<div class="price"><b class="num">${money(state.detail.price)}</b><span class="sub">Price</span></div>` : ""}`;
  }

  function paintSummary() {
    const pos = p();
    if (!pos) return;
    const open = pos.closedAt == null;
    const facts = [];
    if (isPerp()) {
      if (pos.entry != null && open) facts.push(["Entry", money(pos.entry)]);
      if (pos.value != null && !open) facts.push(["Largest size", fmtUsd(pos.value, { compact: true })]);
    } else {
      if (pos.bought > 0) facts.push(["Bought", fmtUsd(pos.bought, { compact: true })]);
      if (pos.sold > 0) facts.push(["Sold", fmtUsd(pos.sold, { compact: true })]);
    }
    if (pos.openedAt) facts.push([open ? "Held so far" : "Held", hold((pos.closedAt ?? Date.now()) - pos.openedAt)]);
    const lead = open && pos.value != null
      ? `<div class="stat stat-lg"><span class="num">${fmtUsd(pos.value)}</span><span class="eyebrow">Position</span></div>`
      : `<div class="stat stat-lg"><span class="num">${open ? "Open position" : "Closed position"}</span><span class="eyebrow">${pos.openedAt ? `Opened ${moment(pos.openedAt)}` : ""}</span></div>`;
    q("[data-sum]").innerHTML = `<div class="row-between">${lead}
      <div class="stat stat-lg" style="text-align:right"><span class="num ${dirClass(pos.pnl)}">${pos.pnl == null ? "—" : fmtUsd(pos.pnl, { sign: true })}</span><span class="eyebrow ${dirClass(pos.pct)}">${pos.pct == null ? (open ? "Up or down so far" : "Made") : fmtPct(pos.pct / 100)}</span></div></div>
      ${facts.length ? `<div class="ps-facts">${facts.map(([label, value]) => `<div class="stat"><span class="num">${esc(value)}</span><span class="eyebrow">${esc(label)}</span></div>`).join("")}</div>` : ""}`;
  }

  function paintFills() {
    const { fills = [] } = state.detail ?? {};
    const host = q("[data-fills]");
    const total = p()?.fills ?? fills.length;
    const top = `<div class="card-head"><h3>Every fill</h3><span class="eyebrow">${fills.length ? `${fills.length} ${fills.length === 1 ? "fill" : "fills"}` : ""}</span></div>`;
    if (!fills.length) { host.innerHTML = `${top}<div class="empty">Their fills in this position are no longer on record.</div>`; return; }
    let last = "";
    const rows = fills.map((f) => {
      const d = day(f.at);
      const heading = d === last ? "" : `<tr class="ps-day"><td class="left" colspan="2">${esc(d)}</td></tr>`;
      last = d;
      return `${heading}<tr class="ps-fill"><td class="left"><b>${esc(f.label)}</b><small>${clock(f.at)}${f.price != null ? ` · at ${money(f.price)}` : ""}</small></td>
        <td class="num ${f.side === "buy" ? "up" : "down"}">${f.usd == null ? "" : fmtUsd(f.usd)}</td></tr>`;
    }).join("");
    host.innerHTML = `${top}<table class="table"><tbody>${rows}</tbody></table>${total > fills.length ? `<div class="card-foot"><span>The latest ${fills.length} of ${total} fills.</span></div>` : ""}`;
  }

  function paintTrade() {
    const pos = p();
    if (!pos) return;
    const symbol = pos.symbol;
    let html;
    if (pos.kind === "perp") {
      const path = venue === "jupiter" || (venue === "hyperliquid" && MAJORS.includes(symbol)) ? `/app/perps/${symbol}`
        : book && markets().some((m) => m.name === symbol) ? `/app/trade/${symbol}` : null;
      html = path ? `<a class="btn btn-primary" href="${path}" data-link>Trade ${esc(symbol)} on Desk</a>`
        : venue === "phoenix" ? `<button class="btn btn-primary" type="button" data-app>Trade ${esc(symbol)} in the Desk app</button>`
        : `<span class="sub">Desk doesn't list ${esc(symbol)} perps yet.</span>`;
    } else {
      html = pos.chainIndex ? `<a class="btn btn-primary" href="/app/token/${esc(pos.chainIndex)}/${esc(pos.asset)}" data-link>Trade ${esc(symbol)}</a>` : `<span class="sub">Desk can't trade tokens on ${esc(pos.venue)} yet.</span>`;
    }
    q("[data-trade]").innerHTML = html;
  }

  // ---------- the chart ----------

  function buildChart() {
    const LW = window.LightweightCharts;
    if (!LW || state.chart) return;
    const host = q("[data-chart]");
    state.chart = LW.createChart(host, chartOptions(LW, { autoSize: true, rightPriceScale: { borderColor: "rgba(255,255,255,0.12)", scaleMargins: { top: 0.12, bottom: 0.1 } }, timeScale: { borderColor: "rgba(255,255,255,0.12)", timeVisible: true, secondsVisible: false } }));
    state.series = state.chart.addLineSeries({ color: "rgba(255,255,255,0.88)", lineWidth: 2, priceLineVisible: false, lastValueVisible: true, crosshairMarkerVisible: false });
    state.chart.subscribeClick((param) => {
      const marks = state.detail?.marks ?? [];
      if (!param?.point || !marks.length) return;
      const scale = state.chart.timeScale();
      let best = null, gap = 28;
      for (const mark of marks) {
        const x = scale.timeToCoordinate(snap(mark.at));
        if (x != null && Math.abs(x - param.point.x) < gap) { gap = Math.abs(x - param.point.x); best = mark; }
      }
      state.selected = best;
      paintMarks();
    });
  }

  /// The line's own point nearest a mark, so each dot sits on the line.
  function snap(ms) {
    let best = null;
    for (const point of state.points) if (best == null || Math.abs(point.ms - ms) < Math.abs(best.ms - ms)) best = point;
    return best?.time ?? local(Math.floor(ms / 1000));
  }

  function paintChart() {
    const line = state.detail?.line ?? [];
    const note = q("[data-note]");
    if (line.length < 2) {
      state.chart?.remove(); state.chart = null; state.series = null; state.fitted = null;
      if (note) { note.classList.remove("pulse"); note.textContent = `No price history for ${p()?.symbol ?? "this"} over this stretch.`; note.hidden = false; }
      else q("[data-chart]").innerHTML = `<div class="empty" data-note>No price history for ${esc(p()?.symbol ?? "this")} over this stretch.</div>`;
      return;
    }
    if (note) note.hidden = true;
    buildChart();
    if (!state.series) return;
    const seen = new Set();
    state.points = line.map(([ms, value]) => ({ ms, time: local(Math.floor(ms / 1000)), value })).filter((pt) => !seen.has(pt.time) && seen.add(pt.time)).sort((a, b) => a.time - b.time);
    const last = state.points.at(-1).value;
    const precision = last > 0 ? Math.max(2, Math.min(8, Math.ceil(-Math.log10(last)) + 3)) : 2;
    state.series.applyOptions({ priceFormat: { type: "price", precision, minMove: 10 ** -precision } });
    state.series.setData(state.points.map(({ time, value }) => ({ time, value })));
    if (state.fitted !== state.range) { state.chart.timeScale().fitContent(); state.fitted = state.range; }
    paintMarks();
  }

  function paintMarks() {
    const marks = state.detail?.marks ?? [];
    if (state.series) {
      const byTime = new Map();
      for (const mark of marks) {
        const time = snap(mark.at), on = state.selected === mark;
        (byTime.get(time) ?? byTime.set(time, []).get(time)).push({ time, position: "inBar", shape: "circle", color: mark.side === "buy" ? CANDLE_UP : CANDLE_DOWN, size: on ? 2.6 : 1.6 });
      }
      state.series.setMarkers([...byTime.keys()].sort((a, b) => a - b).flatMap((t) => byTime.get(t)));
    }
    const host = q("[data-mark]");
    const s = state.selected;
    if (s) {
      host.innerHTML = `<i style="background:${s.side === "buy" ? CANDLE_UP : CANDLE_DOWN}"></i><b class="num">${esc(s.label)}${s.usd == null ? "" : ` ${fmtUsd(s.usd)}`}${s.count > 1 ? ` in ${s.count} fills` : ""}</b><span class="gap"></span><span class="muted">${moment(s.at)}</span>`;
    } else if (marks.length) {
      host.innerHTML = `<i style="background:${CANDLE_UP}"></i><span class="muted">${isPerp() ? "Buys" : "Bought"}</span><i style="background:${CANDLE_DOWN}"></i><span class="muted">${isPerp() ? "Sells" : "Sold"}</span><span class="gap"></span><span class="faint">Click a dot</span>`;
    } else {
      host.innerHTML = state.range !== "trade" && state.detail ? `<span class="muted">None of their fills fall in this stretch.</span>` : "";
    }
  }

  // ---------- reads ----------

  async function load() {
    const mine = ++state.load, range = state.range;
    try {
      let detail;
      if (book) detail = await bookDetail(params, range);
      else {
        const url = positionURL(params, range);
        if (!url) throw Object.assign(new Error("venue"), { status: 404 });
        detail = await api(url, { ttl: 20_000 });
      }
      if (mine !== state.load || !el.isConnected) return;
      const was = state.selected;
      state.detail = detail; state.failed = null;
      state.selected = was ? (detail.marks ?? []).find((m) => m.at === was.at && m.side === was.side) ?? null : null;
    } catch (error) {
      if (mine !== state.load || !el.isConnected) return;
      if (!state.detail) state.failed = error?.status === 404 ? "That position isn't on record." : "This position couldn't be read right now.";
    }
    if (state.failed && !state.detail) {
      q("[data-head]").innerHTML = "";
      q("[data-chart]").innerHTML = `<div class="empty">${esc(state.failed)}</div>`;
      q("[data-sum]").hidden = true;
      return;
    }
    paintHead(); paintChart(); paintSummary(); paintFills(); paintTrade();
  }

  el.addEventListener("click", (event) => {
    const range = event.target.closest("[data-range]");
    if (range) {
      state.range = range.dataset.range;
      $$("[data-range]", el).forEach((b) => b.setAttribute("aria-selected", String(b === range)));
      load();
      return;
    }
    if (event.target.closest("[data-back]")) { if (history.length > 1) history.back(); else navigate(`/app/wallet/${address}`); return; }
    if (event.target.closest("[data-app]")) handoff({ title: `Trade ${p()?.symbol ?? ""} in Desk` });
  });

  // An open position moves; a closed one is read once per stretch.
  const stop = poll(async () => { if (!state.detail || p()?.closedAt == null) await load(); }, 30_000);
  return () => { stop(); state.chart?.remove(); state.chart = null; };
}
