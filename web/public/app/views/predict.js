import { $, $$, esc, api, poll, fmtUsd, ago, connectedWallet, toast, tick, logo, MARKET_LOGOS } from "../app.js";
import { balances, refreshBalances } from "../balance.js";
import { hyperliquid } from "../live.js";
import { createRoundChart } from "../roundchart.js";
import { alignSpot, spotAge, spotApproximate, spotNow, spotPoints, spotPrice, spotTooClose, watchSpot } from "../spot.js";
import { watchOdds } from "../odds.js";
import { mountPositions } from "../positions.js";
import { isUnlocked } from "../session.js";
import { Refused, afterBet, betOutcome, placeBet, prepareBet } from "../trading.js";

const STYLE = `<style>
.ud-clock.hot { color: var(--amber); }
.ud-past { display: inline-flex; align-items: center; gap: 4px; padding: 0 8px; font-size: 12px; color: var(--muted); white-space: nowrap; }
.ud-past i { font-style: normal; font-size: 10px; }
.ud-approx { padding: 2px 8px; border-radius: 999px; font-size: 12px; color: var(--amber); background: color-mix(in srgb, var(--amber) 14%, transparent); white-space: nowrap; cursor: help; }
.ud-how { padding: 16px; max-width: 760px; font-size: 13px; line-height: 1.6; color: var(--text-2); display: grid; gap: 10px; }
.ud-net { display: flex; align-items: baseline; gap: 12px; padding: 10px 14px; border-bottom: 1px solid var(--line); font-size: 13px; color: var(--muted); }
.ud-net b { font-size: 16px; font-variant-numeric: tabular-nums; }
.tix-sides.ud button { height: 54px; display: grid; gap: 1px; align-content: center; justify-items: center; }
.tix-sides.ud button small { font-size: 12px; font-weight: 600; opacity: 0.85; font-variant-numeric: tabular-nums; }
</style>`;

const COINS = ["btc", "eth", "sol", "xrp"];
const NAMES = { btc: "Bitcoin", eth: "Ethereum", sol: "Solana", xrp: "XRP" };
const WINDOWS = [["5m", "5 min"], ["15m", "15 min"]];
const QUICK = [5, 10, 25, 50];
const MINIMUM = 5;
/// A side at or under 2c, or at or over 98c, is all but decided: the server won't build a bet on it.
const DECIDED = 0.02;

const price = (n) => (n == null ? "—" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: n < 10 ? 4 : 2, maximumFractionDigits: n < 10 ? 4 : 2 }));
const cents = (p) => (p == null ? "—" : `${Math.round(p * 100)}¢`);
const signed = (n) => (n == null ? "—" : `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`);
const clock = (s) => { const t = Math.max(0, Math.floor(s)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
const windowLabel = (start, end) => {
  const f = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return `${f(start).replace(/\s?[AP]M$/i, "")}–${f(end)}`;
};

export default async function mount(el, params) {
  const query = params?.query ?? {};
  const state = {
    coin: COINS.includes(query.coin) ? query.coin : "btc",
    window: WINDOWS.some(([w]) => w === query.window) ? query.window : "5m",
    round: null, live: null, lastLive: null, rough: [], minutes: [], calibrated: false, chart: null, failed: false,
    side: query.side === "down" ? "down" : "up", working: false, problem: "", progress: "",
    tab: "bets", bets: null, history: null, oddsFor: null, oddsAt: 0, stopOdds: null,
    account: null, prepared: null, preparing: false, prepareAfter: 0,
  };
  const symbol = state.coin.toUpperCase();
  const owner = () => connectedWallet()?.solana ?? null;

  el.innerHTML = `${STYLE}<div class="term">
    <div class="term-main">
      <header class="ahead">
        <div class="ahead-id">${logo(MARKET_LOGOS[symbol], symbol, 36)}
          <div class="ahead-name"><b><span>${symbol} Up or Down</span><i class="lev">${state.window}</i></b><small data-window>${NAMES[state.coin]} · a new round every ${state.window === "5m" ? "5" : "15"} minutes</small></div>
        </div>
        <div class="ahead-stats">
          <div class="astat lead"><span>Closes in</span><b class="ud-clock" data-clock>—</b></div>
          <div class="astat"><span>Price to beat</span><b data-beat>—</b></div>
          <div class="astat"><span data-gap-l>Now</span><b data-now>—</b></div>
          <div class="astat"><span>Final-minute avg</span><b data-final>—</b></div>
          <div class="astat"><span>Up</span><b class="up" data-up>—</b></div>
          <div class="astat"><span>Down</span><b class="down" data-down>—</b></div>
          <div class="astat"><span>Bet so far</span><b data-volume>—</b></div>
        </div>
      </header>
      <section class="pane cpane">
        <div class="cbar">
          ${WINDOWS.map(([w, label]) => `<a href="/app/predict?coin=${state.coin}&window=${w}" data-link><button type="button" aria-selected="${w === state.window}" tabindex="-1">${label}</button></a>`).join("")}
          <span class="rule"></span>
          ${COINS.map((c) => `<a href="/app/predict?coin=${c}&window=${state.window}" data-link><button type="button" aria-selected="${c === state.coin}" tabindex="-1">${c.toUpperCase()}</button></a>`).join("")}
          <span class="gap"></span>
          <span class="ud-approx" data-approx hidden title="Chainlink's price stream is quiet, so this is another market's price lined up with it. The round still settles on Chainlink's price.">≈ Approximate price</span>
          <span class="ud-past" data-past></span>
        </div>
        <div class="cbody"><div class="cchart" data-chart><div class="cnote" data-chart-note>Loading this round…</div></div></div>
      </section>
      <section class="pane bpane">
        <div class="bhead" role="tablist">
          <button type="button" data-tab="bets" aria-selected="true">Your bets</button>
          <button type="button" data-tab="results" aria-selected="false">Results</button>
          <button type="button" data-tab="how" aria-selected="false">How it works</button>
        </div>
        <div class="bbody" data-table></div>
      </section>
    </div>
    <aside class="term-side">
      <section class="pane tix">
        <div class="tix-sides ud">
          <button class="rise" type="button" data-side="up"><span>Up</span><small data-up-price>—</small></button>
          <button class="fall" type="button" data-side="down"><span>Down</span><small data-down-price>—</small></button>
        </div>
        <label class="tix-amount"><span>$</span><input data-usd inputmode="decimal" autocomplete="off" value="10" aria-label="How much you bet, in dollars"><span class="side"><b data-pays>—</b><small>if you're right</small></span></label>
        <div class="tix-quick">${QUICK.map((v) => `<button type="button" data-amount="${v}">$${v}</button>`).join("")}</div>
        <div class="tix-line" data-balance-line hidden><span>Balance</span><b data-balance></b></div>
        <div class="tix-rule"></div>
        <div class="tix-rows">
          <div><span>Price</span><b data-pick-price>—</b></div>
          <div><span>From this price, past rounds won</span><b data-pick-past>—</b></div>
        </div>
        <div class="tix-say" data-say></div>
        <button class="tix-go" type="button" data-place></button>
        <div class="tix-progress" data-progress></div>
        <div class="tix-problem" data-problem></div>
      </section>
      <section data-mine></section>
    </aside>
  </div>`;

  const q = (selector) => $(selector, el);
  const stake = () => { const n = Number(q("[data-usd]").value); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0; };

  function paintRound() {
    const r = state.round;
    const note = q("[data-chart-note]");
    if (!r) { note.hidden = false; note.textContent = state.failed ? "This market isn't open right now." : "Loading this round…"; return; }
    // The line is the price the round is settled on; without it nothing is drawn in its place.
    const quiet = spotAge(symbol) > 8 || state.live == null;
    const rough = spotApproximate(symbol);
    note.hidden = !quiet;
    if (quiet) note.textContent = state.live == null ? "Waiting for the live price…" : "The live price has paused. Reconnecting…";
    q("[data-approx]").hidden = !rough;
    if (rough) alignSpot(symbol, r.priceToBeat, r.start);
    const left = r.end - Date.now() / 1000;
    const gap = state.live != null && r.priceToBeat != null ? state.live - r.priceToBeat : null;
    q("[data-window]").textContent = `${NAMES[state.coin]} · ${windowLabel(r.start, r.end)}`;
    const clockEl = q("[data-clock]");
    clockEl.textContent = left > 0 ? clock(left) : "Settling";
    clockEl.classList.toggle("hot", left > 0 && left < 60);
    q("[data-beat]").textContent = price(r.priceToBeat);
    const now = q("[data-now]");
    tick(now, price(state.live), state.live != null && state.lastLive != null ? Math.sign(state.live - state.lastLive) : 0);
    state.lastLive = state.live;
    // The approximate price can be a few dollars from the real one: that near the line it
    // doesn't say who is ahead.
    const close = gap != null && spotTooClose(symbol, gap, r.priceToBeat);
    now.classList.toggle("up", gap != null && gap >= 0 && !close);
    now.classList.toggle("down", gap != null && gap < 0 && !close);
    // The round is decided by the average price over its final minute, not the last price.
    const average = finalAverage();
    const final = q("[data-final]");
    if (average != null && r.priceToBeat != null && spotTooClose(symbol, average - r.priceToBeat, r.priceToBeat)) {
      final.textContent = "Too close to call";
      final.className = "muted";
    } else if (average != null && r.priceToBeat != null) {
      const by = average - r.priceToBeat;
      final.textContent = `${rough ? "≈ " : ""}${by >= 0 ? "+" : "−"}$${Math.abs(by).toFixed(r.priceToBeat >= 100 ? 2 : 4)}`;
      final.className = by >= 0 ? "up" : "down";
    } else {
      final.textContent = left > 60 ? `in ${clock(left - 60)}` : "—";
      final.className = "muted";
    }
    q("[data-gap-l]").textContent = gap == null ? "Now" : `Now ${rough ? "≈ " : ""}${gap >= 0 ? "+" : "−"}$${Math.abs(gap).toFixed(r.priceToBeat >= 100 ? 2 : 4)}`;
    q("[data-up]").textContent = cents(r.up?.price);
    q("[data-down]").textContent = cents(r.down?.price);
    q("[data-volume]").textContent = r.volume > 0 ? fmtUsd(r.volume, { compact: true }) : "—";
    q("[data-up-price]").textContent = cents(r.up?.price);
    q("[data-down-price]").textContent = cents(r.down?.price);
    q("[data-past]").innerHTML = (r.past ?? []).length ? `Last rounds ${r.past.map((p) => `<i class="${p === "up" ? "up" : "down"}">${p === "up" ? "▲" : "▼"}</i>`).join("")}` : "";
    paintTicket();
  }

  function paintTicket() {
    $$("[data-side]", el).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.side === state.side)));
    const usd = stake();
    $$("[data-amount]", el).forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.amount) === usd)));
    const r = state.round;
    const side = r?.[state.side];
    // With a bet already built for this ticket, the price and payout are that bet's own:
    // what it will fill at, which early in a round can be cents above the middle of the book.
    const built = builtBet();
    const at = built?.order.price > 0 ? built.order.price : side?.price;
    const pays = built?.order.order?.shares > 0 ? built.order.order.shares : at > 0 && usd > 0 ? usd / at : null;
    q("[data-pays]").textContent = pays ? `≈ ${fmtUsd(pays)}` : "—";
    q("[data-pick-price]").textContent = side ? cents(at) : "—";
    q("[data-pick-past]").textContent = side?.past ? `${Math.round(side.past.rate * 100)}% of ${side.past.of.toLocaleString("en-US")}` : "—";
    const say = r && pays ? `If ${symbol}'s average over the final minute is ${state.side === "up" ? "at or above" : "below"} <b>${price(r.priceToBeat)}</b>, you get ${built ? "" : "about "}<b>${fmtUsd(pays)}</b>${built ? "" : " before fees"}. If not, the <b>$${usd}</b> is lost.` : "";
    if (q("[data-say]").innerHTML !== say) q("[data-say]").innerHTML = say;
    const wallet = connectedWallet();
    const have = balances().spendable;
    q("[data-balance-line]").hidden = !(wallet && have != null);
    q("[data-balance]").textContent = have != null ? fmtUsd(have) : "";
    const closing = r ? r.end - Date.now() / 1000 < 30 : false;
    const label = side?.label ?? (state.side === "up" ? "Up" : "Down");
    const button = q("[data-place]");
    let text, tone = state.side === "up" ? "rise" : "fall", disabled = state.working;
    if (state.working) text = "Placing…";
    else if (!r) { text = "This market isn't open right now"; tone = ""; disabled = true; }
    else if (closing) { text = "This round is closing"; tone = ""; disabled = true; }
    else if (usd < MINIMUM) { text = `The smallest bet is $${MINIMUM}`; tone = ""; disabled = true; }
    else if (side && (side.price <= DECIDED || side.price >= 1 - DECIDED)) { text = `${label} is all but decided`; tone = ""; disabled = true; }
    else if (!wallet) text = `Sign in to bet on ${label}`;
    else if (wallet.via !== "passkey") { text = "Sign in with your passkey to bet"; tone = "plain"; }
    else if (have != null && usd > have + 0.005) { text = `Not enough balance · ${fmtUsd(usd - have)} short`; tone = ""; disabled = true; }
    else if (!isUnlocked()) text = `Unlock to bet on ${label}`;
    else text = `Bet $${usd} on ${label} at ${cents(at)}`;
    button.className = `tix-go ${tone}`;
    button.disabled = disabled;
    if (button.textContent !== text) button.textContent = text;
    q("[data-progress]").textContent = state.progress;
    q("[data-problem]").textContent = state.problem;
  }

  // ---------- the chart: the settlement price through the round, against the price to beat ----------

  const window_ = () => { const r = state.round; return r ? { from: r.start - (r.end - r.start) * 0.12, to: r.end } : null; };

  /// The average of the prices heard in the round's final minute so far: what decides it.
  function finalAverage() {
    const r = state.round;
    if (!r) return null;
    const points = spotPoints(symbol).filter((p) => p.t >= r.end - 60 && p.t <= r.end);
    return points.length ? points.reduce((sum, p) => sum + p.v, 0) / points.length : null;
  }

  /// Up and Down's prices from the market's book as it changes, for the round on screen.
  function followOdds() {
    const r = state.round;
    if (!r?.up?.token || !r?.down?.token || state.oddsFor === r.id) return;
    state.stopOdds?.();
    state.oddsFor = r.id;
    const id = r.id;
    state.stopOdds = watchOdds({ up: r.up.token, down: r.down.token }, (prices) => {
      if (state.round?.id !== id) return;
      if (prices.up != null) state.round.up.price = prices.up;
      if (prices.down != null) state.round.down.price = prices.down;
      state.oddsAt = Date.now();
      paintRound();
    });
  }

  function buildChart() {
    if (state.chart) return;
    state.chart = createRoundChart(q("[data-chart]"), {
      format: price,
      read: () => {
        const r = state.round;
        if (!r) return null;
        return { start: r.start, end: r.end, target: r.priceToBeat ?? null, now: spotNow(symbol), exact: spotPoints(symbol), rough: state.rough, settled: Date.now() / 1000 >= r.end, finalAverage: finalAverage() };
      },
    });
  }

  /// The part of the round from before this page was open. The settlement price is only heard
  /// from now on (and for the last minute), so the earlier part is another market's minute
  /// closes, moved to pass exactly through the two prices that are known: the price to beat
  /// at the start, and the first price heard. It is drawn fainter and marked "≈" under the pointer.
  function calibrate() {
    const r = state.round, minutes = state.minutes, win = window_();
    state.rough = [];
    // The lead-in is another market's prices bent to meet the exact line. The approximate
    // line already is that market's, so it has nothing to lead in.
    if (!r || !win || r.priceToBeat == null || !minutes.length || spotApproximate(symbol)) return;
    const first = spotPoints(symbol).find((p) => p.t >= win.from);
    if (!first) return;
    state.calibrated = true;
    if (first.t <= r.start + 2) return;
    const at = (t) => {
      for (let i = 1; i < minutes.length; i += 1) {
        const a = minutes[i - 1], b = minutes[i];
        if (t >= a.t && t <= b.t) return a.v + (b.v - a.v) * ((t - a.t) / (b.t - a.t || 1));
      }
      return null;
    };
    const atStart = at(r.start), atFirst = at(first.t);
    if (atStart == null || atFirst == null) return;
    const offStart = r.priceToBeat - atStart, offFirst = first.v - atFirst, span = first.t - r.start;
    state.rough = [{ t: r.start, v: r.priceToBeat }, ...minutes.filter((p) => p.t > r.start && p.t < first.t - 1).map((p) => ({ t: p.t, v: p.v + offStart + (offFirst - offStart) * ((p.t - r.start) / span) }))];
  }
  async function seedRough() {
    const r = state.round;
    state.minutes = []; state.rough = []; state.calibrated = false;
    try {
      const candles = await hyperliquid({ type: "candleSnapshot", req: { coin: r.symbol, interval: "1m", startTime: (r.start - 120) * 1000, endTime: Date.now() } });
      const seen = new Map();
      for (const c of Array.isArray(candles) ? candles : []) { seen.set(c.t / 1000, Number(c.o)); seen.set(c.t / 1000 + 60, Number(c.c)); }
      if (state.round?.id === r.id) state.minutes = [...seen].map(([t, v]) => ({ t, v })).sort((a, b) => a.t - b.t);
    } catch {}
    calibrate();
  }
  function onSpot() {
    state.live = spotPrice(symbol);
    if (!state.calibrated) calibrate();
    paintRound();
  }

  // ---------- the table under the chart ----------

  function paintTable() {
    $$("[data-tab]", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === state.tab)));
    const host = q("[data-table]");
    if (state.tab === "how") {
      host.innerHTML = `<div class="ud-how">
        <div>Each round has a <b>price to beat</b>: ${symbol}'s average price over the minute before it opened. Bet <b>Up</b> if you think the average over the round's <b>final minute</b> will be at or above it, <b>Down</b> if below. The last price alone doesn't decide it, so a late dip or spike counts for less than it looks.</div>
        <div>A side costs between 1¢ and 99¢. If you're right, each share pays $1, so a side bought at 50¢ about doubles your bet. If you're wrong, the bet is lost. The price of a side moves as the round goes on.</div>
        <div>Your bet is paid from your balance. Wins come back to it, and you can collect them from Your positions.</div>
        ${state.round?.rules ? `<div class="faint" style="font-size:12px">${esc(state.round.rules)}</div>` : ""}
      </div>`;
      return;
    }
    if (!owner()) { host.innerHTML = `<div class="bnote">${state.tab === "bets" ? "Sign in to see your bets." : "Sign in to see how your bets ended."}</div>`; return; }
    if (state.tab === "bets") {
      const rows = state.bets;
      if (!rows) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
      if (!rows.length) { host.innerHTML = `<div class="bnote">No open bets. Pick Up or Down on the right.</div>`; return; }
      host.innerHTML = `<table class="table"><thead><tr><th class="left">Bet</th><th class="left">Round</th><th>Pays if right</th><th>Worth now</th><th>Ends</th></tr></thead><tbody>${rows.map((b) => {
        const left = b.closes ? b.closes - Date.now() / 1000 : null;
        return `<tr><td class="left"><span class="badge-side ${/up|yes/i.test(String(b.pick ?? b.side)) ? "up" : "down"}">${esc(b.pick ?? b.side)}</span></td>
          <td class="left">${esc(String(b.title ?? "").replace(/ - .*$/, ""))}</td><td>${fmtUsd(b.shares)}</td>
          <td>${fmtUsd(b.claimable ? b.payout ?? b.value : b.value)}</td>
          <td class="${b.claimable ? "up" : "muted"}">${b.claimable ? "Won" : left == null ? "" : left <= 0 ? "Settling…" : clock(left)}</td></tr>`;
      }).join("")}</tbody></table>`;
      return;
    }
    const history = state.history;
    if (!history) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
    const rows = (history.rows ?? []).filter((r) => r.outcome !== "open").slice(0, 30);
    if (!rows.length) { host.innerHTML = `<div class="bnote">Every bet you place shows here with how it ended.</div>`; return; }
    const net = history.summary?.pnl ?? 0;
    host.innerHTML = `<div class="ud-net"><span>Net on finished bets</span><b class="${net >= 0 ? "up" : "down"}">${signed(net)}</b><span>${history.summary.won} won · ${history.summary.lost} lost · ${history.summary.sold} sold</span></div>
      <table class="table"><thead><tr><th class="left">Bet</th><th class="left">Round</th><th>Staked</th><th>Result</th><th>When</th></tr></thead><tbody>${rows.map((r) => {
        const word = r.outcome === "won" ? (r.returned == null ? "Won · collecting" : "Won") : r.outcome === "lost" ? "Lost" : "Sold";
        const tone = r.outcome === "won" ? "up" : r.outcome === "lost" ? "down" : (r.pnl ?? 0) >= 0 ? "up" : "down";
        return `<tr><td class="left"><span class="badge-side ${/up|yes/i.test(String(r.pick)) ? "up" : "down"}">${esc(r.pick)}</span></td>
          <td class="left">${esc(String(r.title ?? "").replace(/ - .*$/, ""))}</td>
          <td>${fmtUsd(r.staked)}<small>at ${r.price != null ? Math.round(r.price * 100) + "¢" : "—"}</small></td>
          <td class="${tone}">${signed(r.pnl ?? 0)}<small>${word}</small></td><td class="muted">${r.placedAt ? ago(r.placedAt * 1000) : ""}</td></tr>`;
      }).join("")}</tbody></table>`;
  }

  // ---------- reads ----------

  async function loadRound() {
    try {
      const data = await api(`/api/market-snapshot?view=updown&coin=${state.coin}&window=${state.window}`);
      const fresh = data.round;
      const changed = !state.round || state.round.id !== fresh.id;
      // While the book is being heard, its prices are newer than this read's.
      if (!changed && Date.now() - state.oddsAt < 6_000) { fresh.up.price = state.round.up.price; fresh.down.price = state.round.down.price; }
      state.round = fresh;
      followOdds();
      state.failed = false;
      buildChart();
      if (changed) { state.chart?.reset(); seedRough(); }
    } catch {
      state.failed = !state.round;
    }
    paintRound();
  }
  async function loadBets() {
    const who = owner();
    if (!who) { state.bets = state.history = null; paintTable(); return; }
    const [open, history] = await Promise.all([
      api(`/api/market-snapshot?view=bets&owner=${who}`).catch(() => null),
      api(`/api/market-snapshot?view=bet-history&owner=${who}`, { ttl: 5_000 }).catch(() => null),
    ]);
    if (open) state.bets = (open.bets ?? []).filter((b) => !b.claimed);
    if (open?.balance) state.account = { balance: open.balance, bets: open.bets ?? [], at: Date.now(), owner: who };
    if (history) state.history = history;
    if (state.tab !== "how") paintTable();
  }

  // ---------- the bet, built before the tap ----------
  // A bet is fast only if nothing is left to do when the button is pressed. While the ticket
  // is open and the account can pay, the bet for the side and amount on it is kept built, so
  // pressing the button signs it and sends it and does nothing else.

  /// The page's own read of that side, while it is recent enough to act on without asking again.
  const knownAccount = () => (state.account && state.account.owner === owner() && Date.now() - state.account.at < 30_000 ? state.account : null);
  const betKey = () => (state.round ? `${state.round.id}|${state.side}|${stake()}` : "");
  /// The bet built for what the ticket says now, while it is fresh enough to send.
  const builtBet = () => (state.prepared && state.prepared.key === betKey() && Date.now() - state.prepared.at < 25_000 ? state.prepared : null);

  function keepBetBuilt() {
    const round = state.round, usd = stake(), side = round?.[state.side], who = owner(), account = knownAccount();
    const wanted = Boolean(round && side && who && account) && !state.working && !document.hidden && isUnlocked()
      && usd >= MINIMUM && account.balance.fuelled && account.balance.dollars >= usd - 0.005
      && round.end - Date.now() / 1000 > 32 && side.price > DECIDED && side.price < 1 - DECIDED;
    if (!wanted) { if (state.prepared?.key !== betKey()) state.prepared = null; return; }
    const key = betKey(), have = state.prepared?.key === key ? state.prepared : null;
    const age = have ? Date.now() - have.at : Infinity;
    const stale = !have || age > 15_000 || (age > 3_000 && Math.abs(side.price - have.shown) >= 0.01);
    if (!stale || state.preparing || Date.now() < state.prepareAfter) return;
    state.preparing = true;
    const shown = side.price;
    // No price is sent with it: the ticket shows this bet's own price, so there is no other
    // price for it to have moved away from.
    prepareBet({ owner: who, round, side: state.side, usd, price: null })
      .then((order) => { state.prepared = { key, order, at: Date.now(), shown }; state.prepareAfter = 0; paintTicket(); })
      .catch(() => { state.prepareAfter = Date.now() + 5_000; })
      .finally(() => { state.preparing = false; });
  }

  /// Sends the bet. With one already built and the money in place this is a signature and one
  /// request; trading.js takes the long way only when the account is short.
  async function place() {
    const wallet = connectedWallet();
    if (wallet && wallet.via !== "passkey") { $("#connect")?.click(); return; }
    if (!wallet || !isUnlocked()) { document.dispatchEvent(new CustomEvent("desk:unlock")); return; }
    const round = state.round, pick = state.side, usd = stake();
    const side = round?.[pick];
    if (!round || !side) return;
    const seen = side.price;
    const account = knownAccount();
    const built = builtBet();
    const at = built?.order.price > 0 ? built.order.price : seen;
    state.prepared = null;
    state.working = true; state.problem = ""; state.progress = "";
    paintTicket();
    try {
      const order = await placeBet({ round, side: pick, usd, price: seen, account, prepared: built, progress: (text) => { state.progress = text; paintTicket(); } });
      toast({ title: `Bet $${usd} on ${side.label}`, sub: `${round.symbol} ${windowLabel(round.start, round.end)} · pays ${fmtUsd(order.order?.shares > 0 ? order.order.shares : usd / at)} if right` });
      // What was just spent, until the next read says so itself.
      if (state.account) state.account = { ...state.account, balance: { ...state.account.balance, dollars: Math.max(0, state.account.balance.dollars - usd) } };
      const reload = () => { loadBets(); refreshBalances(); document.dispatchEvent(new CustomEvent("positions")); };
      reload();
      betOutcome(order).then((outcome) => {
        if (outcome === "failed") toast({ title: "That bet couldn't be filled", sub: `Your $${usd} is back in your balance.` });
        reload();
      });
      afterBet({ winners: (account?.bets ?? []).filter((b) => b.claimable && !b.claimed) }).then((done) => {
        if (done.fees) toast({ title: "Set aside $1.50 for network fees", sub: "So your next bets go straight through. It stays yours." });
        if (done.collected || done.fees) reload();
      });
    } catch (error) {
      state.problem = error instanceof Refused ? error.message : "That didn't go through. Nothing was spent.";
      // Whatever the page believed about the account, it is read again before the next try.
      state.account = null; loadBets();
    } finally {
      state.working = false; state.progress = "";
      paintTicket();
    }
  }

  el.addEventListener("click", (event) => {
    const side = event.target.closest("[data-side]");
    if (side) { state.side = side.dataset.side; paintTicket(); keepBetBuilt(); return; }
    const amount = event.target.closest("[data-amount]");
    if (amount) { q("[data-usd]").value = amount.dataset.amount; paintTicket(); keepBetBuilt(); return; }
    if (event.target.closest("[data-place]")) { event.stopPropagation(); place(); return; }
    const tab = event.target.closest("[data-tab]");
    if (tab) { state.tab = tab.dataset.tab; paintTable(); }
  });
  el.addEventListener("input", (event) => { if (event.target.closest("[data-usd]")) paintTicket(); });

  paintTicket(); paintTable();
  const stopPositions = mountPositions(q("[data-mine]"));
  const timer = setInterval(() => { paintRound(); keepBetBuilt(); if (state.tab === "bets" && state.bets?.length) paintTable(); }, 1_000);
  state.live = spotPrice(symbol);
  // ?approximate shows the page as it is when Chainlink's stream is quiet.
  const stops = [poll(loadRound, 5_000), poll(loadBets, 12_000), watchSpot(symbol, onSpot, { approximate: new URLSearchParams(location.search).has("approximate") })];
  const onWallet = () => { state.prepared = null; loadBets(); paintTicket(); };
  const onBalances = () => paintTicket();
  document.addEventListener("wallet", onWallet);
  document.addEventListener("session", onWallet);
  document.addEventListener("balances", onBalances);
  return () => {
    stops.forEach((stop) => stop()); stopPositions(); clearInterval(timer); state.stopOdds?.();
    document.removeEventListener("wallet", onWallet); document.removeEventListener("session", onWallet); document.removeEventListener("balances", onBalances);
    state.chart?.destroy(); state.chart = null;
  };
}
