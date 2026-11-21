import { $, $$, esc, api, poll, fmtUsd, ago, chartOptions, connectedWallet, toast } from "../app.js";
import { PREDICTION, Refused, SOLANA_CHAIN, checkAnyChainSend, signSolana } from "../bets.js";
import { deriveSolanaKey } from "../keys.js";
import { isUnlocked, session } from "../session.js";

const STYLE = `<style>
.ud-head { display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 18px; }
.ud-head .sub { margin-top: 4px; }
.ud-pickers { display: flex; gap: 10px; flex-wrap: wrap; }
.ud-grid { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 20px; align-items: start; }
@media (max-width: 1100px) { .ud-grid { grid-template-columns: 1fr; } }
.ud-round { padding: 20px; display: grid; gap: 18px; }
.ud-title { display: flex; align-items: center; gap: 14px; }
.ud-title img { width: 44px; height: 44px; border-radius: 50%; }
.ud-title h2 { font-size: 18px; }
.ud-clock { margin-left: auto; font: 700 22px/1 var(--mono); padding: 10px 14px; border-radius: 12px; background: var(--chip); }
.ud-clock.hot { color: var(--amber); }
.ud-prices { display: flex; justify-content: space-between; gap: 16px; flex-wrap: wrap; }
.ud-prices .l { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
.ud-prices .v { font: 800 30px/1.1 var(--mono); letter-spacing: -0.02em; }
.ud-prices .right { text-align: right; }
.ud-chart { height: 280px; position: relative; }
.ud-sides { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
.ud-side { display: grid; gap: 4px; padding: 16px; border-radius: 14px; border: 1px solid var(--line); background: var(--panel); text-align: left; cursor: pointer; color: var(--text); font: inherit; }
.ud-side:hover { border-color: var(--line-strong); }
.ud-side b { font-size: 18px; }
.ud-side.up b { color: var(--rise); }
.ud-side.down b { color: var(--fall); }
.ud-side span { font-size: 12px; color: var(--muted); }
.ud-past { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--muted); }
.ud-past i { font-style: normal; font-weight: 800; }
.ud-rail { display: grid; gap: 20px; }
.ud-row { display: flex; align-items: center; gap: 10px; padding: 10px 16px; border-bottom: 1px solid var(--line); font-size: 13px; }
.ud-row:last-child { border-bottom: 0; }
.ud-row .grow { flex: 1; min-width: 0; }
.ud-row .grow div { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ud-row .meta { font-size: 11px; color: var(--muted); }
.ud-row .amt { text-align: right; font-weight: 700; font-variant-numeric: tabular-nums; }
.ud-row .amt .meta { font-weight: 600; }
.ud-net { padding: 14px 16px; border-bottom: 1px solid var(--line); }
.ud-net b { font: 800 22px/1.2 var(--mono); }
.ud-note { padding: 14px 16px; font-size: 12px; color: var(--muted); }
.ud-ticket { display: grid; gap: 12px; padding: 16px; border-radius: 14px; border: 1px solid var(--line-strong); background: var(--panel); }
.ud-ticket[hidden] { display: none; }
.ud-amounts { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.ud-amounts input { width: 110px; height: 36px; padding: 0 12px; border-radius: 10px; border: 1px solid var(--line-strong); background: var(--card); color: var(--text); font: 700 15px var(--mono); }
.ud-quote { display: flex; justify-content: space-between; font-size: 13px; color: var(--muted); }
.ud-quote b { color: var(--text); }
.ud-place { height: 46px; font-size: 15px; font-weight: 800; }
.ud-place.up { background: var(--rise); color: #000; }
.ud-place.down { background: var(--fall); color: #000; }
.ud-progress { font-size: 13px; color: var(--muted); }
.ud-problem { font-size: 13px; color: var(--fall); }
</style>`;

const COINS = ["btc", "eth", "sol", "xrp"];
const WINDOWS = ["5m", "15m"];
const HL = "https://api.hyperliquid.xyz/info";
// The chart library reads times as UTC; shifting each point by the local offset makes its axis local.
const local = (seconds) => seconds - new Date(seconds * 1000).getTimezoneOffset() * 60;

const price = (n) => (n == null ? "—" : "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: n < 10 ? 4 : 2, maximumFractionDigits: n < 10 ? 4 : 2 }));
const cents = (p) => (p == null ? "—" : `${Math.round(p * 100)}¢`);
const signed = (n) => (n == null ? "—" : `${n >= 0 ? "+" : "−"}$${Math.abs(n).toFixed(2)}`);
const clock = (s) => { const t = Math.max(0, Math.floor(s)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`; };
const windowLabel = (start, end) => {
  const f = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return `${f(start).replace(/\s?[AP]M$/i, "")}–${f(end)}`;
};

async function hyperliquid(body) {
  const response = await fetch(HL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

export default async function mount(el, params) {
  const query = params?.query ?? {};
  const state = {
    coin: COINS.includes(query.coin) ? query.coin : "btc",
    window: WINDOWS.includes(query.window) ? query.window : "5m",
    round: null, live: null, points: [], chart: null, series: null, beatLine: null, failed: false,
    side: ["up", "down"].includes(query.side) ? query.side : null, working: false,
  };
  // ?owner= previews someone's bets, on a local server only.
  const owner = () => connectedWallet()?.solana ?? (location.hostname === "localhost" ? query.owner ?? null : null);

  el.innerHTML = `${STYLE}
    <div class="ud-head">
      <div><h1>Up or Down</h1><div class="sub">Will the price be higher when the round ends? A new round every few minutes.</div></div>
      <div class="ud-pickers">
        <div class="seg seg-sm" id="ud-coin" role="tablist">${COINS.map((c) => `<button data-coin="${c}" aria-selected="${c === state.coin}">${c.toUpperCase()}</button>`).join("")}</div>
        <div class="seg seg-sm" id="ud-window" role="tablist">${WINDOWS.map((w) => `<button data-window="${w}" aria-selected="${w === state.window}">${w}</button>`).join("")}</div>
      </div>
    </div>
    <div class="ud-grid">
      <div class="card ud-round" id="ud-round"><div class="skel"></div><div class="skel"></div></div>
      <div class="ud-rail">
        <div class="card" id="ud-bets"><div class="card-head"><h3>Your bets</h3></div><div class="ud-note">Reading…</div></div>
        <div class="card" id="ud-results"><div class="card-head"><h3>Results</h3></div><div class="ud-note">Reading…</div></div>
      </div>
    </div>`;

  const paintRound = () => {
    const box = $("#ud-round", el);
    const r = state.round;
    if (!r) { box.innerHTML = state.failed ? `<div class="empty">This market isn't open right now.</div>` : `<div class="skel"></div>`; return; }
    const gap = state.live != null && r.priceToBeat != null ? state.live - r.priceToBeat : null;
    const left = r.end - Date.now() / 1000;
    const past = (side) => side.past ? `${Math.round(side.past.rate * 100)}% of ${side.past.of} past rounds won from this price` : "Priced by the market";
    if (!box.querySelector(".ud-chart")) {
      box.innerHTML = `
        <div class="ud-title"><img src="${esc(r.image)}" alt=""><div><h2>${esc(r.symbol)} Up or Down ${esc(r.window)}</h2><div class="sub" data-window></div></div><div class="ud-clock" data-clock></div></div>
        <div class="ud-prices"><div><div class="l">Price to beat</div><div class="v" data-beat></div></div><div class="right"><div class="l" data-gap-l>Now</div><div class="v" data-now></div></div></div>
        <div class="ud-chart" data-chart></div>
        <div class="ud-past" data-past></div>
        <div class="ud-sides">
          <button class="ud-side up" data-side="up"><b data-up></b><span data-up-past></span></button>
          <button class="ud-side down" data-side="down"><b data-down></b><span data-down-past></span></button>
        </div>
        <div class="ud-ticket" data-ticket hidden>
          <div class="ud-amounts">
            ${[5, 10, 25].map((v) => `<button class="chip" data-amount="${v}">$${v}</button>`).join("")}
            <input data-usd inputmode="decimal" value="10" aria-label="Amount in dollars">
          </div>
          <div class="ud-quote"><span>Pays about, if right (before fees)</span><b data-pays>—</b></div>
          <button class="btn ud-place" data-place></button>
          <div class="ud-progress" data-progress></div>
          <div class="ud-problem" data-problem></div>
        </div>`;
      buildChart($("[data-chart]", box));
    }
    $("[data-window]", box).textContent = windowLabel(r.start, r.end);
    const clockEl = $("[data-clock]", box);
    clockEl.textContent = left > 0 ? clock(left) : "Settling";
    clockEl.classList.toggle("hot", left > 0 && left < 60);
    $("[data-beat]", box).textContent = price(r.priceToBeat);
    const now = $("[data-now]", box);
    now.textContent = price(state.live);
    now.className = `v ${gap == null ? "" : gap >= 0 ? "up" : "down"}`;
    $("[data-gap-l]", box).textContent = gap == null ? "Now" : `Now ${gap >= 0 ? "+" : "−"}${price(Math.abs(gap)).slice(1)}`;
    $("[data-up]", box).textContent = `↑ Up ${cents(r.up?.price)}`;
    $("[data-down]", box).textContent = `↓ Down ${cents(r.down?.price)}`;
    $("[data-up-past]", box).textContent = past(r.up ?? {});
    $("[data-down-past]", box).textContent = past(r.down ?? {});
    paintTicket(box);
    $("[data-past]", box).innerHTML = (r.past ?? []).length
      ? `Last rounds ${(r.past ?? []).map((p) => `<i class="${p === "up" ? "up" : "down"}">${p === "up" ? "▲" : "▼"}</i>`).join("")}` : "";
  };

  function buildChart(host) {
    const LW = window.LightweightCharts;
    if (!LW) return;
    state.chart = LW.createChart(host, chartOptions(LW, { timeScale: { timeVisible: true, secondsVisible: true } }));
    state.series = state.chart.addSeries ? state.chart.addSeries(LW.AreaSeries, areaStyle()) : state.chart.addAreaSeries(areaStyle());
    if (state.points.length) state.series.setData(state.points);
    drawBeat();
    new ResizeObserver(() => state.chart?.applyOptions({ width: host.clientWidth, height: host.clientHeight })).observe(host);
  }
  const areaStyle = () => ({ lineColor: "#2fd67b", topColor: "rgba(47,214,123,0.28)", bottomColor: "rgba(47,214,123,0)", lineWidth: 2, priceLineVisible: false });
  function drawBeat() {
    if (!state.series || state.round?.priceToBeat == null) return;
    if (state.beatLine) state.series.removePriceLine(state.beatLine);
    state.beatLine = state.series.createPriceLine({ price: state.round.priceToBeat, color: "rgba(255,255,255,0.55)", lineStyle: 2, lineWidth: 1, axisLabelVisible: true, title: "Price to beat" });
  }

  const loadRound = async () => {
    try {
      const data = await api(`/api/market-snapshot?view=updown&coin=${state.coin}&window=${state.window}`);
      const fresh = data.round;
      const changed = !state.round || state.round.id !== fresh.id;
      state.round = fresh;
      state.failed = false;
      if (changed) await seedPoints();
      paintRound();
      if (changed) drawBeat();
    } catch {
      state.failed = true;
      paintRound();
    }
  };

  // Minute closes since a little before the round, then the live mid every second.
  const seedPoints = async () => {
    const r = state.round;
    try {
      const candles = await hyperliquid({ type: "candleSnapshot", req: { coin: r.symbol, interval: "1m", startTime: (r.start - 300) * 1000, endTime: Date.now() } });
      state.points = (Array.isArray(candles) ? candles : []).map((c) => ({ time: local(Math.floor(c.t / 1000) + 60), value: Number(c.c) })).filter((p) => p.time <= local(Math.floor(Date.now() / 1000)));
    } catch { state.points = []; }
    state.series?.setData(state.points);
  };

  const tickLive = async () => {
    if (!state.round) return;
    try {
      const mids = await hyperliquid({ type: "allMids" });
      const value = Number(mids?.[state.round.symbol]);
      if (!Number.isFinite(value)) return;
      state.live = value;
      const time = local(Math.floor(Date.now() / 1000));
      const last = state.points.at(-1);
      if (!last || time > last.time) state.points.push({ time, value }); else last.value = value;
      state.series?.update(state.points.at(-1));
      paintRound();
    } catch {}
  };

  const loadBets = async () => {
    const box = $("#ud-bets", el), results = $("#ud-results", el);
    const who = owner();
    if (!who) {
      const note = connectedWallet()
        ? `Sign in with your passkey once on this browser to see your bets.`
        : `Connect with your passkey to see your bets.`;
      box.innerHTML = `<div class="card-head"><h3>Your bets</h3></div><div class="ud-note">${note}</div>`;
      results.innerHTML = `<div class="card-head"><h3>Results</h3></div><div class="ud-note">Every bet you place shows here with how it ended.</div>`;
      return;
    }
    const [open, history] = await Promise.all([
      api(`/api/market-snapshot?view=bets&owner=${who}`).catch(() => null),
      api(`/api/market-snapshot?view=bet-history&owner=${who}`).catch(() => null),
    ]);
    const bets = (open?.bets ?? []).filter((b) => !b.claimed);
    box.innerHTML = `<div class="card-head"><h3>Your bets</h3></div>` + (bets.length
      ? bets.map((b) => {
          const left = b.closes ? b.closes - Date.now() / 1000 : null;
          const status = b.claimable ? `<span class="up">Won · collect in the app</span>` : left != null && left <= 0 ? "Round over · settling…" : `Pays ${fmtUsd(b.shares)} if right${left != null ? ` · ends in ${clock(left)}` : ""}`;
          return `<div class="ud-row"><div class="grow"><div><b>${esc(b.pick ?? b.side)}</b> · ${esc(b.title)}</div><div class="meta">${status}</div></div><div class="amt">${fmtUsd(b.claimable ? b.payout ?? b.value : b.value)}<div class="meta">now</div></div></div>`;
        }).join("")
      : `<div class="ud-note">No open bets.</div>`);
    const rows = (history?.rows ?? []).filter((r) => r.outcome !== "open").slice(0, 12);
    const net = rows.length ? (history.summary?.pnl ?? 0) : null;
    results.innerHTML = `<div class="card-head"><h3>Results</h3></div>` + (rows.length
      ? `<div class="ud-net"><div class="meta sub">Net on finished bets</div><b class="${net >= 0 ? "up" : "down"}">${signed(net)}</b><div class="sub">${history.summary.won} won · ${history.summary.lost} lost · ${history.summary.sold} sold</div></div>` +
        rows.map((r) => {
          const word = r.outcome === "won" ? (r.returned == null ? "Won · collecting" : "Won") : r.outcome === "lost" ? "Lost" : "Sold";
          const tint = r.outcome === "won" ? "up" : r.outcome === "lost" ? "down" : (r.pnl ?? 0) >= 0 ? "up" : "down";
          const when = r.placedAt ? ago(r.placedAt * 1000) : "";
          return `<div class="ud-row"><div class="grow"><div><b>${esc(r.pick)}</b> · ${esc(r.title.replace(/ - .*$/, ""))}</div><div class="meta">${fmtUsd(r.staked)} at ${r.price != null ? Math.round(r.price * 100) + "¢" : "—"} · ${when}</div></div><div class="amt ${tint}">${signed(r.pnl ?? 0)}<div class="meta">${word}</div></div></div>`;
        }).join("")
      : `<div class="ud-note">Every bet you place shows here with how it ended.</div>`);
  };

  el.addEventListener("click", (event) => {
    const coin = event.target.closest("[data-coin]");
    const win = event.target.closest("[data-window]");
    if (coin || (win && win.closest("#ud-window"))) {
      if (coin) state.coin = coin.dataset.coin;
      if (win) state.window = win.dataset.window;
      $$("#ud-coin button", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.coin === state.coin)));
      $$("#ud-window button", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.window === state.window)));
      history.replaceState({}, "", `/app/predict?coin=${state.coin}&window=${state.window}`);
      state.round = null; state.points = []; state.live = null;
      state.chart?.remove(); state.chart = null; state.series = null; state.beatLine = null;
      $("#ud-round", el).innerHTML = `<div class="skel"></div>`;
      loadRound();
      return;
    }
    const side = event.target.closest("[data-side]");
    if (side) { state.side = side.dataset.side; paintTicket($("#ud-round", el)); return; }
    const amount = event.target.closest("[data-amount]");
    if (amount) { const input = $("[data-usd]", el); input.value = amount.dataset.amount; paintTicket($("#ud-round", el)); return; }
    if (event.target.closest("[data-place]")) place();
  });
  el.addEventListener("input", (event) => { if (event.target.closest("[data-usd]")) paintTicket($("#ud-round", el)); });

  const stake = () => { const n = Number($("[data-usd]", el)?.value); return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0; };

  function paintTicket(box) {
    const ticket = $("[data-ticket]", box);
    if (!ticket) return;
    ticket.hidden = !state.side;
    if (!state.side || !state.round) return;
    const side = state.round[state.side];
    const usd = stake();
    $("[data-pays]", ticket).textContent = side?.price > 0 && usd > 0 ? fmtUsd(usd / side.price) : "—";
    const button = $("[data-place]", ticket);
    const closing = state.round.end - Date.now() / 1000 < 30;
    button.className = `btn ud-place ${state.side}`;
    button.disabled = Boolean(state.working) || closing || usd < 5;
    button.textContent = state.working ? "Working…"
      : closing ? "This round is closing"
      : usd < 5 ? "The smallest bet is $5"
      : !isUnlocked() ? `Unlock with your passkey to bet $${usd} on ${side?.label ?? state.side}`
      : `Bet $${usd} on ${side?.label ?? state.side} at ${cents(side?.price)}`;
    $$(".ud-side", box).forEach((b) => b.style.borderColor = b.dataset.side === state.side ? "var(--line-strong)" : "");
  }

  async function post(path, body) {
    const response = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = await response.json().catch(() => ({}));
    if (!response.ok) throw new Refused(json.error ?? "Desk couldn't do that right now.");
    return json;
  }
  const fresh = (owner) => fetch(`/api/market-snapshot?view=bets&owner=${owner}`, { cache: "no-store" }).then((r) => r.json());
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /// The phone's bet, from the browser: wins collected, AUSD moved across if the Solana side is
  /// short (the send checked line for line before the wallet signs it), then the bet, checked
  /// against a bet's programs before the Solana key signs it. The keys are wiped after.
  async function place() {
    if (!isUnlocked()) { document.dispatchEvent(new CustomEvent("desk:unlock")); return; }
    const box = $("#ud-round", el);
    const progress = (text) => { $("[data-progress]", box).textContent = text; };
    const round = state.round, sideKey = state.side, usd = stake();
    const side = round?.[sideKey];
    if (!round || !side) return;
    const seen = side.price;
    state.working = true;
    $("[data-problem]", box).textContent = "";
    paintTicket(box);
    const current = session();
    const key = deriveSolanaKey(current.prf);
    const owner = key.address;
    try {
      let overview = await fresh(owner);
      if (overview.balance && !overview.balance.fuelled && overview.fuel > 0) {
        throw new Refused("Your first bet sets up your account, so place it in the app. After that, bet here any time.");
      }
      for (const bet of (overview.bets ?? []).filter((b) => b.claimable && !b.claimed)) {
        progress("Collecting a win first…");
        const claim = await post("/api/market-snapshot?view=bet-claim", { owner, position: bet.id });
        await post("/api/market-snapshot?view=bet-send", { transaction: signSolana(claim.transaction, key, PREDICTION) });
      }
      overview = await fresh(owner);
      const short = usd - (overview.balance?.dollars ?? 0);
      if (short > 0.005) {
        const amount = Math.max(Math.ceil((short * 1.01 + 0.05) * 100) / 100, 5);
        const amountRaw = String(Math.round(amount * 1_000_000));
        progress(`Moving ${amount.toFixed(2)} AUSD across…`);
        const prepared = await fetch(`/api/relay-quote?view=send&user=${current.address}&to=${owner}&chainId=${SOLANA_CHAIN}&amount=${amount.toFixed(2)}`).then(async (r) => {
          const json = await r.json().catch(() => ({}));
          if (!r.ok) throw new Refused(json.error ?? "The move couldn't be prepared.");
          return json;
        });
        const digests = checkAnyChainSend(prepared, { wallet: current.address, amountRaw, chainId: SOLANA_CHAIN, recipient: owner });
        const signature = await current.wallet.account.sign({ hash: digests.send });
        const permit = await current.wallet.account.sign({ hash: digests.permit });
        await post("/api/relay-quote?view=send-submit", { id: prepared.id, signature, permit });
        let filled = false;
        for (let i = 0; i < 60 && !filled; i += 1) {
          await wait(1_500);
          const status = await fetch(`/api/relay-quote?view=send-status&id=${prepared.id}`).then((r) => r.json()).catch(() => null);
          if (status?.status === "failed" || status?.status === "refunded") throw new Refused("The AUSD couldn't be moved, so no bet was placed. It's back in your wallet.");
          filled = status?.status === "filled";
        }
        if (!filled) throw new Refused("Moving your AUSD is taking longer than usual. Nothing was bet; check your balance in a minute.");
        progress("Almost there…");
        let arrived = false;
        for (let i = 0; i < 12 && !arrived; i += 1) {
          overview = await fresh(owner);
          arrived = (overview.balance?.dollars ?? 0) >= usd - 0.005;
          if (!arrived) await wait(1_500);
        }
        if (!arrived) throw new Refused("Your AUSD is on its way but hasn't landed yet. Try again in a moment.");
      }
      progress("Placing your bet…");
      const order = await post("/api/market-snapshot?view=bet-order", { owner, event: round.id, market: round.market, side: sideKey === "up" ? 0 : 1, usd, price: seen });
      await post("/api/market-snapshot?view=bet-send", { transaction: signSolana(order.transaction, key, PREDICTION) });
      progress("");
      toast({ title: `Bet $${usd} on ${side.label}`, sub: `${round.symbol} ${windowLabel(round.start, round.end)} · pays ${fmtUsd(usd / seen)} if right` });
      state.side = null;
      loadBets();
    } catch (error) {
      progress("");
      $("[data-problem]", box).textContent = error instanceof Refused ? error.message : "That didn't go through. Nothing was spent.";
    } finally {
      key.seed.fill(0);
      state.working = false;
      paintTicket(box);
    }
  }

  const stops = [
    poll(loadRound, 5_000),
    poll(tickLive, 1_000),
    poll(loadBets, 6_000),
    poll(async () => paintRound(), 1_000),
  ];
  const onWallet = () => loadBets();
  document.addEventListener("wallet", onWallet);
  return () => { stops.forEach((stop) => stop()); document.removeEventListener("wallet", onWallet); state.chart?.remove(); };
}
