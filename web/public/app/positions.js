import { $, $$, esc, api, poll, ago, connectedWallet, fmtUsd, logo, MARKET_LOGOS, toast } from "./app.js";
import { refreshBalances } from "./balance.js";
import { perpPrice } from "./live.js";
import { isUnlocked } from "./session.js";
import { Refused, claimBet, closePerp, closePhoenix } from "./trading.js";

// "Your positions": everything the account holds, under the ticket on every trading page.
// Perps on either venue, tokens and Up or Down bets are one list; a row opens its page.

const KEY = "desk.web.mine";
const FILTERS = [["all", "All"], ["tokens", "Tokens"], ["perps", "Perps"], ["bets", "Bets"]];
const cache = { owner: null, open: null, closed: null };

const signed = (n) => `${n >= 0 ? "+" : "−"}${fmtUsd(Math.abs(n))}`;
const dir = (n) => (n > 0 ? "up" : n < 0 ? "down" : "muted");
const clock = (seconds) => {
  const s = Math.max(0, Math.round(seconds));
  if (s >= 86_400) return `${Math.round(s / 86_400)}d left`;
  if (s >= 3_600) return `${Math.floor(s / 3_600)}h ${Math.floor((s % 3_600) / 60)}m left`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const money = (n) => (n == null ? "—" : `$${Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: n < 100 ? 3 : 2 })}`);

async function readOpen(who) {
  const evm = /^0x[0-9a-fA-F]{40}$/.test(who.address ?? "");
  const [side, phoenix, book, bets, held] = await Promise.all([
    who.solana ? api(`/api/market-snapshot?view=perps&owner=${who.solana}`, { ttl: 3_000 }).catch(() => null) : null,
    who.solana ? api(`/api/market-snapshot?view=phx-account&owner=${who.solana}`, { ttl: 3_000 }).catch(() => null) : null,
    evm ? api(`/api/traders?view=trader&address=${who.address}`, { ttl: 6_000 }).catch(() => null) : null,
    who.solana ? api(`/api/market-snapshot?view=bets&owner=${who.solana}`, { ttl: 3_000 }).catch(() => null) : null,
    who.solana ? api(`/api/market-snapshot?view=meme-holdings&owner=${who.solana}`, { ttl: 10_000 }).catch(() => null) : null,
  ]);
  const rows = [];
  for (const p of side?.positions ?? []) rows.push({ kind: "perps", id: `side:${p.id}`, href: `/app/perps/${p.market}`, symbol: p.market, logo: MARKET_LOGOS[p.market], side: p.side, leverage: p.leverage, size: p.size, entry: p.entry, liquidation: p.liquidation, mark: p.mark, pnl: p.pnl, pnlPercent: p.pnlPercent, value: p.value, collateral: p.collateral, close: p.id });
  for (const p of (phoenix?.positions ?? []).filter((x) => x.isolated)) rows.push({ kind: "perps", id: `phx:${p.symbol}:${p.subaccount}`, href: `/app/phoenix/${encodeURIComponent(p.symbol)}`, venue: "Phoenix", symbol: p.symbol, logo: p.logo ?? MARKET_LOGOS[p.symbol], side: p.side, leverage: p.leverage, size: p.size * (p.mark ?? 0), entry: p.entry, liquidation: p.liquidation, mark: p.mark, pnl: p.pnl ?? 0, pnlPercent: p.pnlPercent, value: p.value });
  for (const p of book?.traders?.[0]?.positions ?? []) rows.push({ kind: "perps", id: `book:${p.market}`, href: `/app/trade/${p.market}`, symbol: p.market, logo: MARKET_LOGOS[p.market], side: p.side, leverage: Number(p.leverage), size: Number(p.value), entry: Number(p.entry), pnl: Number(p.pnl), pnlPercent: p.pnlPercent, value: Number(p.collateral) + Number(p.pnl) });
  for (const b of (bets?.bets ?? []).filter((x) => !x.claimed)) rows.push({ kind: "bets", id: `bet:${b.id}`, href: "/app/predict", bet: b });
  for (const t of held?.tokens ?? []) rows.push({ kind: "tokens", id: `token:${t.id}`, href: `/app/token/${t.chainIndex}/${t.contract}`, symbol: t.symbol, logo: t.logoURL, amount: t.amount, value: t.value, change: t.change });
  return { rows, read: [side, phoenix, book, bets, held].some(Boolean) };
}

async function readClosed(who) {
  const evm = /^0x[0-9a-fA-F]{40}$/.test(who.address ?? "");
  const [side, book, bets] = await Promise.all([
    who.solana ? api(`/api/market-snapshot?view=perp-trader&owner=${who.solana}`, { ttl: 60_000 }).catch(() => null) : null,
    evm ? api(`/api/traders?view=history&address=${who.address}`, { ttl: 120_000 }).catch(() => null) : null,
    who.solana ? api(`/api/market-snapshot?view=bet-history&owner=${who.solana}`, { ttl: 30_000 }).catch(() => null) : null,
  ]);
  const rows = [];
  for (const t of (side?.trades ?? []).filter((x) => x.pnl != null && /decrease|close|liquidat/i.test(x.action))) rows.push({ kind: "perps", at: t.at * 1000, symbol: t.market, logo: MARKET_LOGOS[t.market], side: t.side, pnl: t.pnl, note: `${fmtUsd(t.size, { compact: true })} at ${money(t.price)}`, href: `/app/perps/${t.market}` });
  for (const t of book?.trades ?? []) rows.push({ kind: "perps", at: Number(t.time), symbol: t.market, logo: MARKET_LOGOS[t.market], side: t.side, pnl: Number(t.pnl), note: t.liquidated ? "Liquidated" : `${money(Number(t.entry))} → ${money(Number(t.exit))}`, href: `/app/trade/${t.market}` });
  for (const r of (bets?.rows ?? []).filter((x) => x.outcome !== "open")) rows.push({ kind: "bets", at: (r.endedAt ?? r.placedAt ?? 0) * 1000, bet: r, pnl: r.pnl ?? 0, href: "/app/predict" });
  return { rows: rows.filter((r) => Number.isFinite(r.at)).sort((a, b) => b.at - a.at).slice(0, 40), read: [side, book, bets].some(Boolean) };
}

/// A perp marked at the price on screen, so its profit moves with the chart.
function marked(row) {
  const now = row.id.startsWith("side:") ? perpPrice(row.symbol) : null;
  if (!now || !row.mark) return row;
  const moved = row.size * (now - row.mark) / row.mark * (row.side === "long" ? 1 : -1);
  return { ...row, pnl: row.pnl + moved, value: row.value + moved, pnlPercent: row.collateral > 0 ? row.pnlPercent + (moved / row.collateral) * 100 : row.pnlPercent };
}

function openRow(raw, working) {
  if (raw.kind === "bets") {
    const b = raw.bet;
    const left = b.closes ? b.closes - Date.now() / 1000 : null;
    const up = /up|yes/i.test(String(b.pick ?? b.side));
    const status = b.claimable ? "Won" : left != null && left <= 0 ? "Settling…" : `Pays ${fmtUsd(b.shares)}${left != null ? ` · ${clock(left)}` : ""}`;
    return `<a class="mrow" href="${raw.href}" data-link>
      <span class="badge-side ${up ? "up" : "down"}">${esc(b.pick ?? b.side)}</span>
      <span class="dn"><b><span>${esc(String(b.title ?? "Up or Down").replace(/ - .*$/, ""))}</span></b><small>${status}</small></span>
      ${b.claimable ? `<button class="btn btn-rise btn-xs" type="button" data-claim="${esc(b.id)}" ${working ? "disabled" : ""}>Collect ${fmtUsd(b.payout ?? b.value)}</button>` : `<span class="dv"><b>${fmtUsd(b.value)}</b><small class="muted">now</small></span>`}
    </a>`;
  }
  if (raw.kind === "tokens") {
    return `<a class="mrow" href="${raw.href}" data-link>${logo(raw.logo, raw.symbol, 32)}
      <span class="dn"><b><span>${esc(raw.symbol)}</span></b><small>${Number(raw.amount).toLocaleString("en-US", { maximumFractionDigits: raw.amount >= 1000 ? 0 : 4 })}</small></span>
      <span class="dv"><b>${fmtUsd(raw.value)}</b><small class="${dir(raw.change)}">${raw.change == null ? "" : `${raw.change >= 0 ? "▲" : "▼"} ${Math.abs(raw.change).toFixed(2)}%`}</small></span>
    </a>`;
  }
  const p = marked(raw);
  if (p.venue === "Phoenix") {
    return `<a class="mrow" href="${p.href}" data-link>${logo(p.logo, p.symbol, 32)}
      <span class="dn"><b><span>${p.side === "long" ? "Long" : "Short"} ${esc(p.symbol)}${p.leverage ? ` · ${Math.round(p.leverage)}×` : ""}</span></b><small>Liq. ${p.liquidation ? money(p.liquidation) : "—"} · Phoenix</small></span>
      <span class="dv"><b class="${dir(p.pnl)}">${signed(p.pnl)}</b><small class="${dir(p.pnl)}">${p.pnlPercent == null ? "" : `${p.pnlPercent >= 0 ? "+" : ""}${Number(p.pnlPercent).toFixed(1)}%`}</small></span>
      <button class="btn btn-ghost btn-xs" type="button" data-close-phx="${esc(p.symbol)}" ${working ? "disabled" : ""}>Close</button>
    </a>`;
  }
  return `<a class="mrow" href="${p.href}" data-link>${logo(p.logo, p.symbol, 32)}
    <span class="dn"><b><span>${esc(p.symbol)}</span><i class="badge-side ${p.side}">${Math.round(p.leverage) || ""}× ${p.side === "long" ? "Long" : "Short"}</i></b><small>${fmtUsd(p.size, { compact: true })}${p.entry ? ` · entry ${money(p.entry)}` : ""}</small></span>
    <span class="dv"><b class="${dir(p.pnl)}">${signed(p.pnl)}</b><small class="${dir(p.pnl)}">${p.pnlPercent == null ? "" : `${p.pnlPercent >= 0 ? "+" : ""}${Number(p.pnlPercent).toFixed(1)}%`}</small></span>
    ${p.close ? `<button class="btn btn-ghost btn-xs" type="button" data-close-perp="${esc(p.close)}" ${working ? "disabled" : ""}>Close</button>` : ""}
  </a>`;
}

function closedRow(r) {
  if (r.kind === "bets") {
    const b = r.bet;
    const word = b.outcome === "won" ? "Won" : b.outcome === "lost" ? "Lost" : "Sold";
    return `<a class="mrow" href="${r.href}" data-link>
      <span class="badge-side ${/up|yes/i.test(String(b.pick)) ? "up" : "down"}">${esc(b.pick)}</span>
      <span class="dn"><b><span>${esc(String(b.title ?? "").replace(/ - .*$/, ""))}</span></b><small>${fmtUsd(b.staked)} · ${word} · ${ago(r.at)}</small></span>
      <span class="dv"><b class="${dir(r.pnl)}">${signed(r.pnl)}</b></span>
    </a>`;
  }
  return `<a class="mrow" href="${r.href}" data-link>${logo(r.logo, r.symbol, 32)}
    <span class="dn"><b><span>${esc(r.symbol)}</span><i class="badge-side ${r.side}">${r.side === "long" ? "Long" : "Short"}</i></b><small>${esc(r.note)} · ${ago(r.at)}</small></span>
    <span class="dv"><b class="${dir(r.pnl)}">${signed(r.pnl)}</b></span>
  </a>`;
}

/// Mounts the list into `host` and keeps it fresh until the returned function is called.
export function mountPositions(host) {
  const saved = (() => { try { return JSON.parse(localStorage.getItem(KEY) ?? "{}"); } catch { return {}; } })();
  const state = { tab: saved.tab === "closed" ? "closed" : "open", filter: FILTERS.some(([id]) => id === saved.filter) ? saved.filter : "all", working: false, problem: "" };
  host.classList.add("mine");
  host.innerHTML = `
    <div class="mine-head"><h3>Your positions</h3><div class="mine-seg" role="tablist"><button type="button" data-mine-tab="open">Open</button><button type="button" data-mine-tab="closed">Closed</button></div></div>
    <div class="mine-chips">${FILTERS.map(([id, label]) => `<button class="dchip" type="button" data-mine-filter="${id}">${label}</button>`).join("")}</div>
    <div class="tix-problem" data-mine-problem></div>
    <div class="mine-list" data-mine-list></div>`;
  const list = $("[data-mine-list]", host);
  const who = () => connectedWallet();
  const ownerKey = () => { const w = who(); return w ? `${w.address}:${w.solana ?? ""}` : null; };

  function paint() {
    $$("[data-mine-tab]", host).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.mineTab === state.tab)));
    $$("[data-mine-filter]", host).forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mineFilter === state.filter)));
    $("[data-mine-problem]", host).textContent = state.problem;
    if (!who()) { list.innerHTML = `<div class="mine-note">Sign in to see what you hold.<br><button class="btn btn-ghost btn-sm" type="button" data-mine-signin>Sign in</button></div>`; return; }
    if (cache.owner !== ownerKey()) { cache.owner = ownerKey(); cache.open = cache.closed = null; }
    const data = cache[state.tab];
    if (!data) { list.innerHTML = `<div class="mrow"><span class="skel" style="width:32px;height:32px;border-radius:50%"></span><span class="dn"><span class="skel" style="width:90px"></span><span class="skel" style="width:120px;height:10px"></span></span></div>`; return; }
    if (!data.read) { list.innerHTML = `<div class="mine-note">Your positions couldn't be read right now.</div>`; return; }
    const rows = data.rows.filter((r) => state.filter === "all" || r.kind === state.filter);
    if (!rows.length) {
      list.innerHTML = `<div class="mine-note">${state.tab === "open" ? "Nothing open yet. Your trades show up here." : "Nothing closed yet."}</div>`;
      return;
    }
    list.innerHTML = rows.map((r) => (state.tab === "open" ? openRow(r, state.working) : closedRow(r))).join("");
  }

  async function load() {
    const w = who();
    if (!w) { paint(); return; }
    const key = ownerKey();
    const out = state.tab === "open" ? await readOpen(w) : await readClosed(w);
    if (key !== ownerKey()) return;
    cache.owner = key;
    cache[state.tab] = out;
    paint();
  }

  async function act(run, done) {
    if (!isUnlocked()) { document.dispatchEvent(new CustomEvent("desk:unlock")); return; }
    state.working = true; state.problem = ""; paint();
    try {
      done(await run());
      setTimeout(() => { load(); refreshBalances(); }, 4_000);
    } catch (error) {
      state.problem = error instanceof Refused ? error.message : "That didn't go through. Nothing changed.";
    } finally { state.working = false; paint(); }
  }

  host.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-mine-tab]");
    const filter = event.target.closest("[data-mine-filter]");
    if (tab || filter) {
      if (tab) state.tab = tab.dataset.mineTab;
      if (filter) state.filter = filter.dataset.mineFilter;
      try { localStorage.setItem(KEY, JSON.stringify({ tab: state.tab, filter: state.filter })); } catch {}
      paint();
      if (tab) load();
      return;
    }
    if (event.target.closest("[data-mine-signin]")) { $("#connect")?.click(); event.stopPropagation(); return; }
    const closing = event.target.closest("[data-close-perp]");
    if (closing) {
      event.preventDefault(); event.stopPropagation();
      act(() => closePerp(closing.dataset.closePerp), (trade) => toast({ title: `Closed ${trade.market}`, sub: trade.quote?.pnl != null ? `${signed(trade.quote.pnl)} after fees` : "Back in your balance", amount: trade.quote?.receive != null ? fmtUsd(trade.quote.receive) : "" }));
      return;
    }
    const closingPhx = event.target.closest("[data-close-phx]");
    if (closingPhx) {
      event.preventDefault(); event.stopPropagation();
      const symbol = closingPhx.dataset.closePhx;
      act(() => closePhoenix({ symbol }), (back) => toast({ title: `Closed ${symbol}`, sub: back != null ? `About ${fmtUsd(back)} back in your balance` : "Back in your balance" }));
      return;
    }
    const claim = event.target.closest("[data-claim]");
    if (claim) {
      event.preventDefault(); event.stopPropagation();
      act(() => claimBet(claim.dataset.claim), () => toast({ title: "Collected", sub: "It's in your balance" }));
    }
  });

  paint();
  const stops = [poll(load, 15_000)];
  // Between reads, profit follows the price on screen and bets count down.
  const timer = setInterval(() => { if (state.tab === "open" && cache.open?.rows.some((r) => r.kind !== "tokens") && !state.working && !host.matches(":hover")) paint(); }, 1_000);
  const onWallet = () => { paint(); load(); };
  document.addEventListener("wallet", onWallet);
  document.addEventListener("positions", load);
  return () => {
    stops.forEach((stop) => stop()); clearInterval(timer);
    document.removeEventListener("wallet", onWallet); document.removeEventListener("positions", load);
  };
}

/// The open positions last read, for a page that draws them on its chart.
export const openPositions = () => cache.open?.rows ?? [];
