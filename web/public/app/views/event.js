import { $, $$, esc, api, poll, fmtUsd, chartOptions, connectedWallet, toast } from "../app.js";
import { refreshBalances } from "../balance.js";
import { mountPositions } from "../positions.js";
import { isUnlocked } from "../session.js";
import { Refused, afterBet, betOutcome, placeBet, prepareBet } from "../trading.js";

// One prediction event as a trading page: how each answer's chance moved, the answers beside it,
// your bets on it and its rules under it, and the bet ticket on the right. Bets go to Jupiter
// as Up or Down's do (trading.js), built while the ticket is open so the press only signs.

const RANGES = ["4H", "1D", "1W", "ALL"];
const QUICK = [5, 10, 25, 50];
const MINIMUM = 5;
const DECIDED = 0.02;
const COLORS = ["#f2f2f2", "#9a9aa2", "#c8b27c", "#5c5c64"];
/// A game's score as one line: "3-0 · 2H 58'".
const scoreText = (score) => (score && typeof score === "object"
  ? [score.text, score.period ? `${score.period}${score.clock ? ` ${score.clock}'` : ""}` : ""].filter(Boolean).join(" · ")
  : String(score ?? ""));
const cents = (p) => (p == null ? "—" : p >= 0.995 ? ">99¢" : p <= 0.005 ? "<1¢" : `${(p * 100).toFixed(p < 0.1 || p > 0.9 ? 1 : 0)}¢`);
const chance = (p) => (p == null ? "—" : p >= 0.995 ? ">99%" : p <= 0.005 ? "<1%" : `${Math.round(p * 100)}%`);
const local = (seconds) => seconds - new Date(seconds * 1000).getTimezoneOffset() * 60;

/// What can be bought on an answer: a game's side, or a question's Yes and No.
function choices(event, option) {
  if (event.kind === "game") return [{ market: option.market, side: Number(option.side), price: option.price, label: option.team?.name ?? option.name ?? option.label, short: option.label }];
  const [yes, no] = option.pair ?? [];
  return [
    { market: option.market, side: 0, price: yes?.price ?? option.price, label: `${option.name ?? option.label} · Yes`, short: "Yes" },
    { market: option.market, side: 1, price: no?.price ?? (option.price == null ? null : 1 - option.price), label: `${option.name ?? option.label} · No`, short: "No" },
  ];
}

export default async function mount(el, params) {
  const id = String(params?.id ?? "");
  const query = params?.query ?? {};
  const state = {
    event: null, missing: false, range: "1W", series: [], chart: null, lines: [], loads: 0,
    pick: query.market ? { market: String(query.market), side: Number(query.side) === 1 ? 1 : 0 } : null,
    tab: "news", rules: null, news: null, moves: [], newsFor: "", account: null, bets: null, prepared: null, preparing: false, prepareAfter: 0,
    working: false, problem: "", progress: "",
  };
  const owner = () => connectedWallet()?.solana ?? null;

  el.innerHTML = `<div class="term pro event">
    <div class="term-main">
      <header class="ahead">
        <div class="ahead-id">
          <span class="ev-art" data-art></span>
          <span class="ahead-name"><b><span data-title>Loading…</span></b><small data-sub>Prediction · Jupiter</small></span>
        </div>
        <div class="ahead-stats">
          <div class="astat"><span>Volume</span><b data-volume>—</b></div>
          <div class="astat"><span>24H volume</span><b data-volume24>—</b></div>
          <div class="astat"><span>Ends</span><b data-ends>—</b></div>
          <div class="astat"><span>Status</span><b data-status>—</b></div>
        </div>
      </header>
      <section class="pane cpane" data-pane>
        <div class="cbar">
          <span class="ev-legend" data-legend></span>
          <span class="gap"></span>
          ${RANGES.map((r) => `<button type="button" data-range="${r}" aria-selected="${r === state.range}">${r}</button>`).join("")}
          <button type="button" data-full aria-label="Full screen" title="Full screen"><svg aria-hidden="true"><use href="#i-expand"/></svg></button>
        </div>
        <div class="cbody"><div class="cchart" data-chart><div class="lw" data-lw></div><div class="cnote" data-chart-note>Loading the chart…</div></div></div>
      </section>
      <section class="pane spane">
        <div class="bhead" role="tablist"><button type="button" aria-selected="true">Answers</button><span class="gap"></span><span class="hint">Chance</span></div>
        <div class="sbody" data-answers></div>
      </section>
      <section class="pane bpane">
        <div class="bhead" role="tablist">
          <button type="button" data-tab="news" aria-selected="true">News</button>
          <button type="button" data-tab="bets" aria-selected="false">Your bets</button>
          <button type="button" data-tab="positions" aria-selected="false">All positions</button>
          <button type="button" data-tab="rules" aria-selected="false">Rules</button>
        </div>
        <div class="bbody" data-mine hidden></div>
        <div class="bbody" data-table></div>
      </section>
    </div>
    <aside class="term-side">
      <section class="pane tix pro">
        <div class="tix-types"><button type="button" aria-selected="true">Buy</button><span class="gap"></span><span class="tix-mode">Pays $1 a share</span></div>
        <div class="tix-mark"><div><span>Answer</span><b data-pick-name>Pick an answer</b></div><div><span>Price</span><b data-pick-price>—</b></div></div>
        <div class="tix-sides big" data-sides></div>
        <label class="tix-field"><span>Amount</span><input data-usd inputmode="decimal" autocomplete="off" value="10" aria-label="How much you bet, in dollars"><em>USD</em></label>
        <div class="tix-quick">${QUICK.map((v) => `<button type="button" data-amount="${v}">$${v}</button>`).join("")}</div>
        <button class="tix-go" type="button" data-place></button>
        <div class="tix-progress" data-progress></div>
        <div class="tix-problem" data-problem></div>
        <div class="tix-rows">
          <div><span>Shares</span><b data-shares>—</b></div>
          <div><span>Pays if right</span><b data-pays>—</b></div>
          <div><span>Profit if right</span><b data-profit>—</b></div>
          <div><span>Available</span><b data-balance>—</b></div>
        </div>
        <div class="tix-say" data-say></div>
      </section>
      <section class="pane mfacts">
        <div class="mfacts-list" style="margin:0;padding:0;border:0">
          <div><span>Venue</span><b>Jupiter prediction markets</b></div>
          <div><span>Settles in</span><b>USDC</b></div>
          <div><span>Smallest bet</span><b>$${MINIMUM}</b></div>
          <div><span>If right</span><b>Each share pays $1</b></div>
        </div>
      </section>
    </aside>
  </div>`;
  const q = (selector) => $(selector, el);
  const stake = () => { const n = Number(q("[data-usd]").value); return Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0; };
  const allChoices = () => (state.event?.options ?? []).filter((o) => o.open !== false).flatMap((o) => choices(state.event, o).map((c) => ({ ...c, option: o })));
  const picked = () => allChoices().find((c) => state.pick && c.market === state.pick.market && c.side === state.pick.side) ?? null;

  // ---------- the event ----------

  function paintHeader() {
    const e = state.event;
    if (state.missing) { q("[data-title]").textContent = "This market isn't open"; q("[data-sub]").textContent = "It may have ended or been taken down."; return; }
    if (!e) return;
    if (!q("[data-art]").dataset.done) { q("[data-art]").innerHTML = e.image ? `<img src="${esc(e.image)}" alt="" referrerpolicy="no-referrer">` : ""; q("[data-art]").dataset.done = "1"; }
    q("[data-title]").textContent = e.title;
    q("[data-title]").title = e.title;
    const where = [e.leagueName, e.category ? e.category[0].toUpperCase() + e.category.slice(1) : null].filter(Boolean).join(" · ");
    q("[data-sub]").textContent = `${where || "Prediction"} · Jupiter`;
    q("[data-volume]").textContent = fmtUsd(e.volume, { compact: true });
    q("[data-volume24]").textContent = fmtUsd(e.volume24h, { compact: true });
    q("[data-ends]").textContent = e.endsAt ? new Date(e.endsAt).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "—";
    const status = q("[data-status]");
    status.textContent = e.live ? `Live${scoreText(e.score) ? ` · ${scoreText(e.score)}` : ""}` : (e.options ?? []).some((o) => o.open !== false) ? "Open" : "Closed";
    status.className = e.live ? "up" : "";
    document.title = `${e.title} · Desk`;
  }

  function paintAnswers() {
    const e = state.event, host = q("[data-answers]");
    if (!e) { host.innerHTML = state.missing ? `<div class="bnote">Nothing to bet on here.</div>` : `<div class="bnote pulse">Reading…</div>`; return; }
    const options = [...(e.options ?? [])].sort((a, b) => (e.kind === "game" ? 0 : (b.price ?? 0) - (a.price ?? 0)));
    host.innerHTML = `<div class="answers">${options.map((o) => {
      const shut = o.open === false;
      const buttons = choices(e, o).map((c) => {
        const on = state.pick && state.pick.market === c.market && state.pick.side === c.side;
        return `<button type="button" class="ans-buy ${c.short === "No" ? "no" : "yes"}" data-choose="${esc(c.market)}:${c.side}" aria-pressed="${Boolean(on)}" ${shut ? "disabled" : ""}>${esc(e.kind === "game" ? "Buy" : c.short)} ${cents(c.price)}</button>`;
      }).join("");
      const art = o.team?.logo ? `<img src="${esc(o.team.logo)}" alt="" referrerpolicy="no-referrer">` : "";
      return `<div class="ans${shut ? " shut" : ""}"><div class="ans-top"><span class="ans-name">${art}${esc(o.team?.name ?? o.name ?? o.label)}</span><b>${chance(o.price)}</b></div><div class="ans-btns">${buttons}</div></div>`;
    }).join("")}</div>`;
  }

  // ---------- the chart ----------

  function buildChart() {
    const LW = window.LightweightCharts;
    if (!LW || state.chart) return;
    state.chart = LW.createChart(q("[data-lw]"), chartOptions(LW, { autoSize: true }));
    state.chart.applyOptions({ localization: { priceFormatter: (p) => `${Math.round(p * 100)}%` } });
  }

  async function loadChart() {
    const e = state.event;
    if (!e) return;
    buildChart();
    if (!state.chart) return;
    const LW = window.LightweightCharts;
    const top = [...(e.options ?? [])].filter((o) => o.token && o.open !== false).sort((a, b) => (e.kind === "game" ? 0 : (b.price ?? 0) - (a.price ?? 0))).slice(0, 4);
    const load = ++state.loads, note = q("[data-chart-note]");
    if (!top.length) { note.hidden = false; note.textContent = "No price history for this market."; return; }
    try {
      const out = await api(`/api/market-snapshot?view=prediction-history&tokens=${top.map((o) => o.token).join(",")}&range=${state.range}`, { ttl: 30_000 });
      if (load !== state.loads || !state.chart) return;
      for (const line of state.lines) state.chart.removeSeries(line);
      state.lines = [];
      let any = false;
      top.forEach((o, i) => {
        const points = (out.series ?? []).find((s) => s.token === o.token)?.points ?? [];
        const seen = new Set();
        const data = points.map(([t, p]) => ({ time: local(t), value: p })).filter((d) => !seen.has(d.time) && seen.add(d.time)).sort((a, b) => a.time - b.time);
        if (!data.length) return;
        any = true;
        const options = { color: COLORS[i], lineWidth: 2, priceLineVisible: false, lastValueVisible: true, priceFormat: { type: "custom", formatter: (p) => `${Math.round(p * 100)}%` },
          autoscaleInfoProvider: (base) => { const r = base()?.priceRange; return r ? { priceRange: { minValue: Math.max(0, r.minValue), maxValue: Math.min(1, r.maxValue) } } : null; } };
        const line = state.chart.addSeries ? state.chart.addSeries(LW.LineSeries, options) : state.chart.addLineSeries(options);
        line.setData(data);
        state.lines.push(line);
      });
      state.chart.timeScale().fitContent();
      state.moves = top.map((o) => {
        const points = (out.series ?? []).find((x) => x.token === o.token)?.points ?? [];
        return points.length > 1 ? { option: o, from: points[0][1], to: o.price ?? points.at(-1)[1] } : null;
      }).filter(Boolean);
      if (state.tab === "news") paintTable();
      q("[data-legend]").innerHTML = top.map((o, i) => `<span><i style="background:${COLORS[i]}"></i>${esc(o.team?.short ?? o.name ?? o.label)} ${chance(o.price)}</span>`).join("");
      note.hidden = any;
      if (!any) note.textContent = "No price history for this range yet.";
    } catch {
      if (load === state.loads) { note.hidden = false; note.textContent = "The chart couldn't be loaded. Trying again…"; }
    }
  }

  // ---------- your bets, the rules ----------

  function paintTable() {
    $$("[data-tab]", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.tab === state.tab)));
    const host = q("[data-table]");
    q("[data-mine]").hidden = state.tab !== "positions";
    host.hidden = state.tab === "positions";
    if (state.tab === "positions") return;
    if (state.tab === "news") { host.innerHTML = newsHTML(); return; }
    if (state.tab === "rules") {
      if (state.rules == null) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; loadRules(); return; }
      host.innerHTML = state.rules ? `<div class="about"><p class="rules">${esc(state.rules)}</p></div>` : `<div class="bnote">The rules for this market couldn't be read. They are on Polymarket, which lists it.</div>`;
      return;
    }
    if (!owner()) { host.innerHTML = `<div class="bnote">Sign in to see your bets on this market.</div>`; return; }
    if (!state.bets) { host.innerHTML = `<div class="bnote pulse">Reading…</div>`; return; }
    const rows = state.bets.filter((b) => String(b.event) === id);
    if (!rows.length) { host.innerHTML = `<div class="bnote">You have no bets on this market. Pick an answer on the right.</div>`; return; }
    host.innerHTML = `<table class="table"><thead><tr><th class="left">Bet</th><th>Shares</th><th>Cost</th><th>Value</th><th>Profit</th><th>Pays if right</th></tr></thead><tbody>${rows.map((b) => `<tr>
      <td class="left">${esc(b.outcome ? `${b.outcome} · ${b.side}` : b.side)}</td>
      <td>${Number(b.shares).toLocaleString("en-US", { maximumFractionDigits: 2 })}</td>
      <td>${fmtUsd(b.cost)}</td><td>${fmtUsd(b.value)}</td>
      <td class="${b.pnl > 0 ? "up" : b.pnl < 0 ? "down" : "muted"}">${fmtUsd(b.pnl, { sign: true })}</td>
      <td>${fmtUsd(b.shares)}</td></tr>`).join("")}</tbody></table>`;
  }

  // ---------- the news ----------

  const SPAN = { "4H": "in the last four hours", "1D": "today", "1W": "this week", ALL: "since it opened" };
  const name = (o) => esc(o.team?.name ?? o.name ?? o.label);
  const points = (n) => `${Math.abs(Math.round(n * 100))} point${Math.abs(Math.round(n * 100)) === 1 ? "" : "s"}`;
  const when = (ms) => { const m = Math.round((Date.now() - ms) / 60_000); return m < 60 ? `${Math.max(1, m)}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };

  /// What the market itself says: who leads, what moved, how much money is in it, when it ends.
  function stories() {
    const e = state.event;
    if (!e) return [];
    const open = (e.options ?? []).filter((o) => o.open !== false && o.price != null);
    const out = [];
    const lead = [...open].sort((a, b) => b.price - a.price)[0];
    if (e.live && scoreText(e.score)) out.push({ tag: "Live", text: `The game is on: <b>${esc(scoreText(e.score))}</b>.` });
    if (lead && e.kind !== "game") {
      const move = state.moves.find((m) => m.option === lead);
      const delta = move ? move.to - move.from : 0;
      out.push({ tag: "Leader", text: `<b>${name(lead)}</b> leads at <b>${chance(lead.price)}</b>${move && Math.abs(delta) >= 0.01 ? `, ${delta > 0 ? "up" : "down"} ${points(delta)} ${SPAN[state.range]}` : ""}.` });
    }
    const mover = [...state.moves].filter((m) => m.option !== lead || e.kind === "game").sort((a, b) => Math.abs(b.to - b.from) - Math.abs(a.to - a.from))[0];
    if (mover && Math.abs(mover.to - mover.from) >= 0.02) {
      const delta = mover.to - mover.from;
      out.push({ tag: delta > 0 ? "Rising" : "Falling", tone: delta > 0 ? "up" : "down", text: `<b>${name(mover.option)}</b> went from ${chance(mover.from)} to <b>${chance(mover.to)}</b> ${SPAN[state.range]}.` });
    }
    if (e.volume24h > 0) out.push({ tag: "Money", text: `<b>${fmtUsd(e.volume24h, { compact: true })}</b> traded in the last day${e.volume > 0 ? `, of ${fmtUsd(e.volume, { compact: true })} since it opened` : ""}.` });
    if (e.endsAt) {
      const days = Math.round((e.endsAt - Date.now()) / 86_400_000);
      out.push({ tag: "Clock", text: days > 1 ? `It settles in about <b>${days} days</b>, on ${new Date(e.endsAt).toLocaleDateString("en-US", { month: "long", day: "numeric" })}.` : days >= 0 ? "It settles <b>within a day</b>." : "Its end date has passed; it settles once the result is confirmed." });
    }
    return out;
  }

  function newsHTML() {
    const cards = stories().map((s) => `<div class="story"><span class="story-tag ${s.tone ?? ""}">${s.tag}</span><p>${s.text}</p></div>`).join("");
    const items = state.news;
    const list = items == null ? `<div class="bnote pulse">Finding the news…</div>`
      : !items.length ? `<div class="bnote">No headlines this week mention this market. The notes beside this come from its own prices.</div>`
      : items.map((n) => `<a class="headline" href="${esc(n.url)}" target="_blank" rel="noopener noreferrer">
          ${n.image ? `<img src="${esc(n.image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}
          <span><b>${esc(n.title)}</b>${n.summary ? `<small>${esc(n.summary)}</small>` : ""}<em>${esc(n.source)} · ${when(n.publishedAt)}</em></span></a>`).join("");
    return `<div class="news"><div class="stories">${cards}</div><div class="headlines"><div class="news-label">In the news</div>${list}</div></div>`;
  }

  async function loadNews() {
    const e = state.event;
    if (!e || state.newsFor === e.id) return;
    state.newsFor = e.id;
    const answers = (e.options ?? []).map((o) => o.team?.name ?? o.name ?? o.label).filter(Boolean).slice(0, 12);
    try {
      const out = await api(`/api/market-snapshot?view=event-news&category=${encodeURIComponent(e.category ?? "world")}&q=${encodeURIComponent(e.title)}&terms=${encodeURIComponent(answers.join("|"))}`, { ttl: 600_000 });
      state.news = out.items ?? [];
    } catch { state.news = []; }
    if (state.tab === "news") paintTable();
  }

  async function loadRules() {
    try { state.rules = (await api(`/api/market-snapshot?view=prediction&id=${encodeURIComponent(id)}`, { ttl: 300_000 })).event?.rules ?? ""; } catch { state.rules = ""; }
    if (state.tab === "rules") paintTable();
  }

  // ---------- the ticket ----------

  const knownAccount = () => (state.account && state.account.owner === owner() && Date.now() - state.account.at < 30_000 ? state.account : null);
  const betKey = () => { const c = picked(); return c ? `${id}|${c.market}|${c.side}|${stake()}` : ""; };
  const builtBet = () => (state.prepared && state.prepared.key === betKey() && Date.now() - state.prepared.at < 25_000 ? state.prepared : null);
  const round = (c) => ({ id, market: c.market });
  const sideName = (c) => (c.side === 0 ? "up" : "down");

  function paintTicket() {
    const e = state.event, c = picked(), usd = stake();
    const opts = c ? choices(e, c.option) : [];
    const sides = opts.length > 1
      ? opts.map((o) => `<button class="${o.side === 0 ? "rise" : "fall"}" type="button" data-choose="${esc(o.market)}:${o.side}" aria-pressed="${o.side === c.side}"><b>${esc(o.short)}</b><small>${cents(o.price)}</small></button>`).join("")
      : "";
    const sidesHost = q("[data-sides]");
    sidesHost.hidden = !sides;
    if (sidesHost.innerHTML !== sides) sidesHost.innerHTML = sides;
    $$("[data-amount]", el).forEach((b) => b.setAttribute("aria-pressed", String(Number(b.dataset.amount) === usd)));
    q("[data-pick-name]").textContent = c ? (e.kind === "game" ? c.label : c.option.name ?? c.option.label) : "Pick an answer";
    q("[data-pick-price]").textContent = c ? cents(c.price) : "—";
    const shares = c?.price > 0 && usd > 0 ? usd / c.price : null;
    q("[data-shares]").textContent = shares ? shares.toLocaleString("en-US", { maximumFractionDigits: 2 }) : "—";
    q("[data-pays]").textContent = shares ? fmtUsd(shares) : "—";
    q("[data-profit]").textContent = shares ? fmtUsd(shares - usd, { sign: true }) : "—";
    q("[data-profit]").className = shares ? "up" : "";
    const say = c && shares ? `If <b>${esc(c.label)}</b> is right when the market settles, each share pays $1: <b>${fmtUsd(shares)}</b>. If not, the <b>$${usd}</b> is lost. You can sell before then at the market's price.` : "";
    if (q("[data-say]").innerHTML !== say) q("[data-say]").innerHTML = say;
    const wallet = connectedWallet();
    const have = knownAccount()?.balance?.dollars;
    q("[data-balance]").textContent = wallet && have != null ? fmtUsd(have) : "—";
    const button = q("[data-place]");
    let label, tone = c?.side === 1 && e?.kind !== "game" ? "fall" : "rise", disabled = state.working;
    if (state.working) label = "Placing…";
    else if (state.missing) { label = "This market isn't open"; tone = ""; disabled = true; }
    else if (!e) { label = "Loading…"; tone = ""; disabled = true; }
    else if (!c) { label = "Pick an answer"; tone = ""; disabled = true; }
    else if (!(c.price > DECIDED && c.price < 1 - DECIDED)) { label = "This answer is all but decided"; tone = ""; disabled = true; }
    else if (usd < MINIMUM) { label = `The smallest bet is $${MINIMUM}`; tone = ""; disabled = true; }
    else if (!wallet) label = "Sign in to bet";
    else if (wallet.via !== "passkey") { label = "Sign in with your passkey to bet"; tone = "plain"; }
    else if (!isUnlocked()) label = "Unlock to bet";
    else label = `Bet $${usd} on ${e.kind === "game" ? c.label : `${c.short} · ${c.option.name ?? c.option.label}`}`;
    button.className = `tix-go ${tone}`;
    button.disabled = disabled;
    if (button.textContent !== label) button.textContent = label;
    q("[data-progress]").textContent = state.progress;
    q("[data-problem]").textContent = state.problem;
  }

  function keepBetBuilt() {
    const c = picked(), usd = stake(), who = owner(), account = knownAccount();
    const wanted = Boolean(c && who && account) && !state.working && !document.hidden && isUnlocked()
      && usd >= MINIMUM && account.balance.fuelled && account.balance.dollars >= usd - 0.005 && c.price > DECIDED && c.price < 1 - DECIDED;
    if (!wanted) { if (state.prepared?.key !== betKey()) state.prepared = null; return; }
    const key = betKey(), have = state.prepared?.key === key ? state.prepared : null;
    const age = have ? Date.now() - have.at : Infinity;
    if ((have && age < 15_000) || state.preparing || Date.now() < state.prepareAfter) return;
    state.preparing = true;
    prepareBet({ owner: who, round: round(c), side: sideName(c), usd, price: null })
      .then((order) => { state.prepared = { key, order, at: Date.now() }; state.prepareAfter = 0; })
      .catch(() => { state.prepareAfter = Date.now() + 5_000; })
      .finally(() => { state.preparing = false; });
  }

  async function place() {
    const wallet = connectedWallet();
    if (wallet && wallet.via !== "passkey") { $("#connect")?.click(); return; }
    if (!wallet || !isUnlocked()) { document.dispatchEvent(new CustomEvent("desk:unlock")); return; }
    const c = picked(), usd = stake();
    if (!c) return;
    const account = knownAccount(), built = builtBet();
    state.prepared = null;
    state.working = true; state.problem = ""; state.progress = "";
    paintTicket();
    try {
      const order = await placeBet({ round: round(c), side: sideName(c), usd, price: c.price, account, prepared: built, progress: (text) => { state.progress = text; paintTicket(); } });
      const at = order.order?.price > 0 ? order.order.price : c.price;
      toast({ title: `Bet $${usd} on ${c.label}`, sub: `${state.event.title} · pays ${fmtUsd(order.order?.shares > 0 ? order.order.shares : usd / at)} if right` });
      if (state.account) state.account = { ...state.account, balance: { ...state.account.balance, dollars: Math.max(0, state.account.balance.dollars - usd) } };
      const reload = () => { loadBets(); refreshBalances(); document.dispatchEvent(new CustomEvent("positions")); };
      reload();
      betOutcome(order).then((outcome) => {
        if (outcome === "failed") toast({ title: "That bet couldn't be filled", sub: `Your $${usd} is back in your balance.` });
        reload();
      });
      afterBet({ winners: (account?.bets ?? []).filter((b) => b.claimable && !b.claimed) }).then((done) => { if (done.collected || done.fees) reload(); });
      state.tab = "bets"; paintTable();
    } catch (error) {
      state.problem = error instanceof Refused ? error.message : "That didn't go through. Nothing was spent.";
      state.account = null; loadBets();
    } finally {
      state.working = false; state.progress = "";
      paintTicket();
    }
  }

  // ---------- reads ----------

  async function loadEvent() {
    try {
      const out = await api(`/api/market-snapshot?view=board-event&id=${encodeURIComponent(id)}`, { ttl: 5_000 });
      const first = !state.event;
      state.event = out.event ?? null;
      state.missing = !state.event;
      if (state.event && !picked()) {
        // Nothing picked, or the pick isn't open: the likeliest answer's first side.
        const c = allChoices().filter((x) => x.price > DECIDED && x.price < 1 - DECIDED).sort((a, b) => (b.option.price ?? 0) - (a.option.price ?? 0))[0] ?? allChoices()[0];
        state.pick = c ? { market: c.market, side: c.side } : null;
      }
      if (first && state.event) { loadChart(); loadNews(); }
    } catch (error) {
      if (error.status === 404) state.missing = true;
    }
    paintHeader(); paintAnswers();
    if (!state.working) paintTicket();
  }

  async function loadBets() {
    const who = owner();
    if (!who) { state.bets = null; state.account = null; if (state.tab === "bets") paintTable(); return; }
    const open = await api(`/api/market-snapshot?view=bets&owner=${who}`).catch(() => null);
    if (open) {
      state.bets = (open.bets ?? []).filter((b) => !b.claimed);
      if (open.balance) state.account = { balance: open.balance, bets: open.bets ?? [], at: Date.now(), owner: who };
    }
    if (state.tab === "bets") paintTable();
    if (!state.working) paintTicket();
  }

  el.addEventListener("click", (event) => {
    const choose = event.target.closest("[data-choose]");
    if (choose) {
      const [market, side] = choose.dataset.choose.split(":");
      state.pick = { market, side: Number(side) };
      history.replaceState({}, "", `/app/predict/${encodeURIComponent(id)}?market=${encodeURIComponent(market)}&side=${side}`);
      paintAnswers(); paintTicket(); keepBetBuilt();
      return;
    }
    const amount = event.target.closest("[data-amount]");
    if (amount) { q("[data-usd]").value = amount.dataset.amount; paintTicket(); keepBetBuilt(); return; }
    if (event.target.closest("[data-place]")) { event.stopPropagation(); place(); return; }
    const range = event.target.closest("[data-range]");
    if (event.target.closest("[data-full]")) { if (document.fullscreenElement) document.exitFullscreen?.(); else q("[data-pane]").requestFullscreen?.().catch(() => {}); return; }
    if (range) { state.range = range.dataset.range; $$("[data-range]", el).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.range === state.range))); loadChart(); return; }
    const tab = event.target.closest("[data-tab]");
    if (tab) { state.tab = tab.dataset.tab; paintTable(); }
  });
  el.addEventListener("input", (event) => { if (event.target.closest("[data-usd]")) paintTicket(); });

  paintHeader(); paintAnswers(); paintTicket(); paintTable();
  const stopPositions = mountPositions(q("[data-mine]"));
  const timer = setInterval(keepBetBuilt, 1_000);
  const stops = [poll(loadEvent, 8_000), poll(loadBets, 15_000), poll(loadChart, 120_000)];
  const onWallet = () => { state.prepared = null; loadBets(); paintTicket(); };
  document.addEventListener("wallet", onWallet);
  document.addEventListener("session", onWallet);
  return () => {
    stops.forEach((stop) => stop()); stopPositions(); clearInterval(timer);
    document.removeEventListener("wallet", onWallet); document.removeEventListener("session", onWallet);
    state.chart?.remove(); state.chart = null;
    document.title = "Desk · Perps and predictions on Solana";
  };
}
