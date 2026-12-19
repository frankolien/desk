import { $, esc, api, fmtUsd, logo, MARKET_LOGOS } from "../app.js";

// Every prediction market Desk can bet on, as Jupiter lists them (view=board, the phone's
// board): a category row, Up or Down's live rounds first, then each event as a card with its
// leading answers. A card opens its event's page, where the bet is made.

const COINS = [["btc", "Bitcoin", "BTC"], ["eth", "Ethereum", "ETH"], ["sol", "Solana", "SOL"], ["xrp", "XRP", "XRP"]];
const KEY = "desk.web.board";
/// A game's score as one line: "3-0 · 2H 58'".
const scoreText = (score) => (score && typeof score === "object"
  ? [score.text, score.period ? `${score.period}${score.clock ? ` ${score.clock}'` : ""}` : ""].filter(Boolean).join(" · ")
  : String(score ?? ""));
const cents = (p) => (p == null ? "—" : p >= 0.995 ? ">99¢" : p <= 0.005 ? "<1¢" : `${Math.round(p * 100)}¢`);
const chance = (p) => (p == null ? "—" : p >= 0.995 ? ">99%" : p <= 0.005 ? "<1%" : `${Math.round(p * 100)}%`);

function ends(ms) {
  if (!ms) return "";
  const left = ms - Date.now();
  if (left <= 0) return "Ended";
  if (left < 3_600_000) return `Ends in ${Math.max(1, Math.round(left / 60_000))}m`;
  if (left < 86_400_000) return `Ends in ${Math.round(left / 3_600_000)}h`;
  return `Ends ${new Date(ms).toLocaleDateString("en-US", { month: "short", day: "numeric", year: left > 300 * 86_400_000 ? "numeric" : undefined })}`;
}

/// The two answers a card shows: a game's two sides, or a question's likeliest answers.
function leading(event) {
  const open = (event.options ?? []).filter((o) => o.open !== false);
  if (event.kind === "game") return open.slice(0, 3);
  return [...open].sort((a, b) => (b.price ?? 0) - (a.price ?? 0)).slice(0, 2);
}

function card(event) {
  const href = `/app/predict/${encodeURIComponent(event.id)}`;
  const rows = leading(event);
  const game = event.kind === "game";
  const body = rows.map((o) => {
    const label = esc(o.team?.name ?? o.name ?? o.label);
    const art = o.team?.logo ? `<img src="${esc(o.team.logo)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : "";
    const buy = game
      ? `<a class="pcard-buy yes" href="${href}?market=${esc(o.market)}&side=${esc(o.side)}" data-link>${cents(o.price)}</a>`
      : `<a class="pcard-buy yes" href="${href}?market=${esc(o.market)}&side=0" data-link>Yes</a><a class="pcard-buy no" href="${href}?market=${esc(o.market)}&side=1" data-link>No</a>`;
    return `<div class="pcard-row"><span class="pcard-label">${art}<span>${label}</span></span><b>${chance(o.price)}</b><span class="pcard-btns">${buy}</span></div>`;
  }).join("");
  const more = (event.options?.length ?? 0) - rows.length;
  return `<article class="pcard">
    <a class="pcard-head" href="${href}" data-link>
      ${event.image ? `<img src="${esc(event.image)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : `<span class="pcard-noimg"></span>`}
      <h3>${esc(event.title)}</h3>
    </a>
    <div class="pcard-body">${body || `<div class="pcard-empty">No answers open right now.</div>`}</div>
    <div class="pcard-foot">
      ${event.live ? `<span class="pcard-live"><i class="dot"></i>Live${scoreText(event.score) ? ` · ${esc(scoreText(event.score))}` : ""}</span>` : ""}
      <span>${fmtUsd(event.volume, { compact: true })} vol</span>
      ${more > 0 ? `<a href="${href}" data-link>+${more} more</a>` : ""}
      <span class="gap"></span>
      <span>${esc(ends(event.endsAt))}</span>
    </div>
  </article>`;
}

export default async function mount(el) {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(KEY) ?? "{}"); } catch {}
  const state = { category: saved.category ?? "all", live: false, events: [], next: null, categories: null, loading: false, failed: false, rounds: {} };
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify({ category: state.category })); } catch {} };

  el.innerHTML = `<div class="board view-wide">
    <header class="board-head">
      <div><h1>Predictions</h1><p>Every market here is bet on Jupiter with your Desk balance, one Face ID or passkey, and settles in USDC.</p></div>
    </header>
    <section class="updown-strip" aria-label="Up or Down">
      <div class="updown-title"><b>Up or Down</b><span>Will the price be higher at the end of the round? 5 and 15 minute rounds, all day.</span></div>
      <div class="updown-coins">${COINS.map(([id, name, sym]) => `<a class="updown-coin" href="/app/updown?coin=${id}&window=5m" data-link>
        ${logo(MARKET_LOGOS[sym] ?? null, sym, 28)}<span><b>${name}</b><small data-round="${id}">5 min rounds</small></span><span class="updown-odds" data-odds="${id}"></span></a>`).join("")}</div>
    </section>
    <nav class="board-tabs" data-tabs></nav>
    <div class="board-grid" data-grid></div>
    <div class="board-more" data-more></div>
  </div>`;
  const q = (selector) => $(selector, el);

  function paintTabs() {
    const list = state.categories ?? [{ id: "all", name: "All" }];
    q("[data-tabs]").innerHTML = `${list.map((c) => `<button type="button" data-cat="${esc(c.id)}" aria-selected="${c.id === state.category}">${esc(c.name)}</button>`).join("")}
      <span class="gap"></span><button type="button" class="board-live" data-live aria-pressed="${state.live}"><i class="dot"></i>Live now</button>`;
  }

  function paint() {
    paintTabs();
    const grid = q("[data-grid]");
    if (!state.events.length) {
      grid.innerHTML = state.loading ? `<div class="board-note pulse">Reading the markets…</div>`
        : state.failed ? `<div class="board-note">The markets couldn't be read. Trying again shortly.</div>`
        : `<div class="board-note">Nothing ${state.live ? "live " : ""}in this category right now.</div>`;
    } else grid.innerHTML = state.events.map(card).join("");
    q("[data-more]").innerHTML = state.next != null && state.events.length ? `<button class="btn btn-ghost" type="button" data-next ${state.loading ? "disabled" : ""}>${state.loading ? "Loading…" : "Show more"}</button>` : "";
  }

  let load = 0;
  async function read({ more = false } = {}) {
    const mine = ++load;
    state.loading = true;
    if (!more) { state.events = []; state.next = null; }
    paint();
    try {
      const start = more ? state.next ?? 0 : 0;
      const out = await api(`/api/market-snapshot?view=board&category=${encodeURIComponent(state.category)}${state.live ? "&live=1" : ""}&start=${start}`, { ttl: 20_000 });
      if (mine !== load) return;
      state.categories = out.categories ?? state.categories;
      const seen = new Set(state.events.map((e) => e.id));
      state.events = [...state.events, ...(out.events ?? []).filter((e) => !seen.has(e.id))];
      state.next = out.next ?? null;
      state.failed = false;
    } catch { if (mine === load) state.failed = true; }
    if (mine !== load) return;
    state.loading = false;
    paint();
  }

  async function readRounds() {
    await Promise.all(COINS.map(async ([id]) => {
      try {
        const out = await api(`/api/market-snapshot?view=updown&coin=${id}&window=5m`, { ttl: 4_000 });
        const r = out.round;
        if (!r) return;
        const odds = q(`[data-odds="${id}"]`);
        if (odds) odds.innerHTML = `<span class="up">Up ${cents(r.up?.price)}</span><span class="down">Down ${cents(r.down?.price)}</span>`;
        const left = Math.max(0, Math.round(r.end - Date.now() / 1000));
        const label = q(`[data-round="${id}"]`);
        if (label) label.textContent = `Closes in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
      } catch {}
    }));
  }

  el.addEventListener("click", (event) => {
    const cat = event.target.closest("[data-cat]");
    if (cat) { state.category = cat.dataset.cat; save(); read(); return; }
    if (event.target.closest("[data-live]")) { state.live = !state.live; read(); return; }
    if (event.target.closest("[data-next]")) { read({ more: true }); return; }
  });

  read();
  readRounds();
  const timer = setInterval(readRounds, 5_000);
  return () => clearInterval(timer);
}
