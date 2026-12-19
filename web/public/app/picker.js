import { $, $$, esc, api, fmtUsd, fmtPrice, fmtSmall, logo, navigate } from "./app.js";
import { isWatching, toggleWatching } from "./discover.js";

// The market picker, opened from the name on a trading page. Perps: every perp Desk trades, each
// once on the venue that trades it most (view=perps-all, as the phone's list). Tokens: Solana's
// tokens as the old markets panel listed them, trending first, pump.fun's launches, tokenized
// stocks, majors, and search across every chain Desk trades.

const PERP_KINDS = [["all", "All"], ["crypto", "Crypto"], ["stock", "Stocks"], ["commodity", "Commodities"], ["fx", "FX"]];
const TOKEN_KINDS = [["trending", "Trending"], ["pump", "Pump.fun"], ["solana", "Solana"], ["stocks", "Stocks"], ["crypto", "Majors"]];
const PERP_COLUMNS = [["symbol", "Market"], ["price", "Mark price"], ["change", "24H change"], ["volume", "24H volume"]];
const TOKEN_COLUMNS = [["symbol", "Token"], ["price", "Price"], ["change", "24H change"], ["marketCap", "Market cap"]];
const STATE_KEY = "desk.web.picker";
const VENUES = new Set(["jupiter", "phoenix"]);

const state = { mode: "perps", kind: "all", tokenKind: "trending", sort: "volume", down: true, tokenSort: null, query: "", rows: null, at: 0, tokens: {}, found: null };
try { Object.assign(state, JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}"), { query: "", rows: null, at: 0, tokens: {}, found: null }); } catch {}
const save = () => { try { localStorage.setItem(STATE_KEY, JSON.stringify({ kind: state.kind, tokenKind: state.tokenKind, sort: state.sort, down: state.down })); } catch {} };

export const marketPath = (m) => (m.venue === "jupiter" ? `/app/perps/${m.symbol}` : `/app/phoenix/${m.venueSymbol ?? m.symbol}`);
const tokenPath = (t) => `/app/token/${t.chainIndex}/${t.contract}`;
const priceText = (n) => (n == null ? "—" : n >= 0.01 ? `$${fmtPrice(n, n >= 1000 ? 1 : n >= 100 ? 2 : n >= 1 ? 3 : 5)}` : `$${fmtSmall(n)}`);
const pct = (n) => (Number.isFinite(Number(n)) ? `${n > 0 ? "+" : ""}${Number(n).toFixed(Math.abs(n) >= 100 ? 0 : 2)}%` : "—");
const tone = (n) => (n > 0 ? "up" : n < 0 ? "down" : "muted");

async function loadPerps() {
  if (state.rows && Date.now() - state.at < 10_000) return;
  const out = await api("/api/market-snapshot?view=perps-all", { ttl: 8_000 });
  state.rows = (out.markets ?? []).filter((m) => VENUES.has(m.venue));
  state.at = Date.now();
}

async function loadTokens(kind) {
  const have = state.tokens[kind];
  if (have && Date.now() - have.at < 25_000) return;
  const out = await api(`/api/token-discovery?sort=${kind}`, { ttl: 25_000 });
  state.tokens[kind] = { at: Date.now(), rows: out.tokens ?? [] };
}

function visiblePerps() {
  const q = state.query.trim().toLowerCase();
  let rows = state.rows ?? [];
  if (state.kind === "watch") rows = rows.filter((m) => isWatching(`perp:${m.symbol}`));
  else if (state.kind !== "all") rows = rows.filter((m) => m.kind === state.kind);
  if (q) rows = rows.filter((m) => m.symbol.toLowerCase().includes(q) || String(m.name ?? "").toLowerCase().includes(q));
  const key = state.sort, sign = state.down ? -1 : 1;
  return [...rows].sort((a, b) => (key === "symbol" ? sign * a.symbol.localeCompare(b.symbol) : sign * ((a[key] ?? -Infinity) - (b[key] ?? -Infinity))));
}

function visibleTokens() {
  const rows = state.query.trim() ? state.found ?? [] : state.tokens[state.tokenKind]?.rows ?? null;
  if (!rows || !state.tokenSort) return rows;
  const key = state.tokenSort.key, sign = state.tokenSort.down ? -1 : 1;
  return [...rows].sort((a, b) => (key === "symbol" ? sign * String(a.symbol).localeCompare(String(b.symbol)) : sign * ((a[key] ?? -Infinity) - (b[key] ?? -Infinity))));
}

/// Opens the picker under `anchor` (the name on a trading page). `current` is what's on screen;
/// `mode` is "perps" or "tokens", which list it opens on.
export function openPicker(anchor, { current = "", mode = "perps" } = {}) {
  closePicker();
  state.mode = mode;
  state.query = ""; state.found = null;
  const box = anchor.getBoundingClientRect();
  const panel = document.createElement("div");
  panel.className = "picker";
  panel.id = "picker";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Markets");
  panel.style.left = `${Math.max(8, box.left)}px`;
  panel.style.top = `${box.bottom + 6}px`;
  panel.innerHTML = `
    <div class="picker-modes" role="tablist"><button type="button" data-mode="perps">Perps</button><button type="button" data-mode="tokens">Tokens</button></div>
    <label class="picker-search"><svg><use href="#i-search"/></svg><input data-q placeholder="Search" autocomplete="off" spellcheck="false"><kbd class="kbd">esc</kbd></label>
    <div class="picker-tabs" role="tablist" data-tabs></div>
    <div class="picker-head" data-head></div>
    <div class="picker-list" data-list><div class="picker-note pulse">Reading the markets…</div></div>`;
  document.body.append(panel);
  const input = $("[data-q]", panel);
  input.focus();
  const tokens = () => state.mode === "tokens";

  const paintFrame = () => {
    $$("[data-mode]", panel).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.mode === state.mode)));
    input.placeholder = tokens() ? "Search any token, name or address" : "Search perps";
    $("[data-tabs]", panel).innerHTML = tokens()
      ? TOKEN_KINDS.map(([id, label]) => `<button type="button" role="tab" data-kind="${id}" aria-selected="${!state.query && id === state.tokenKind}">${label}</button>`).join("")
      : `<button type="button" role="tab" data-kind="watch" aria-label="Favourites" aria-selected="${state.kind === "watch"}"><svg><use href="#i-star-line"/></svg></button>`
        + PERP_KINDS.map(([id, label]) => `<button type="button" role="tab" data-kind="${id}" aria-selected="${id === state.kind}">${label}</button>`).join("");
    const columns = tokens() ? TOKEN_COLUMNS : PERP_COLUMNS;
    const on = tokens() ? state.tokenSort : { key: state.sort, down: state.down };
    $("[data-head]", panel).innerHTML = columns.map(([id, label]) => `<button type="button" data-sort="${id}" data-on="${on?.key === id ? (on.down ? "down" : "up") : ""}">${label}<i></i></button>`).join("");
  };

  const paint = () => {
    paintFrame();
    const host = $("[data-list]", panel);
    if (tokens()) {
      const rows = visibleTokens();
      if (rows == null) { host.innerHTML = `<div class="picker-note pulse">Reading the tokens…</div>`; return; }
      if (!rows.length) { host.innerHTML = `<div class="picker-note">${state.query ? "No token by that name or address." : "Nothing in this list right now."}</div>`; return; }
      host.innerHTML = rows.slice(0, 80).map((t) => {
        const href = tokenPath(t), on = String(t.contract).toLowerCase() === String(current).toLowerCase();
        return `<a class="picker-row${on ? " on" : ""}" href="${esc(href)}" data-link>
          <span></span>
          <span class="picker-id">${logo(t.logoURL, t.symbol, 24)}<b>${esc(t.symbol)}</b>${t.launchpad ? `<i class="lev">${esc(t.launchpad)}</i>` : ""}<small>${esc(t.name ?? "")}</small></span>
          <span class="num">${priceText(t.price)}</span>
          <span class="num ${tone(t.change)}">${pct(t.change)}</span>
          <span class="num">${t.marketCap > 0 ? fmtUsd(t.marketCap, { compact: true }) : "—"}</span>
        </a>`;
      }).join("");
      return;
    }
    if (!state.rows) return;
    const rows = visiblePerps();
    if (!rows.length) { host.innerHTML = `<div class="picker-note">${state.kind === "watch" && !state.query ? "Star a market to keep it here." : "No market by that name."}</div>`; return; }
    host.innerHTML = rows.map((m) => {
      const href = marketPath(m), on = m.symbol === current;
      return `<a class="picker-row${on ? " on" : ""}" href="${esc(href)}" data-link>
        <button type="button" class="picker-star" data-star="${esc(m.symbol)}" aria-pressed="${isWatching(`perp:${m.symbol}`)}" aria-label="Favourite"><svg><use href="#i-star"/></svg></button>
        <span class="picker-id">${logo(m.logo, m.symbol, 24)}<b>${esc(m.symbol)}</b><i class="lev">${esc(m.maxLeverage ?? "")}×</i><small>${esc(m.name ?? "")}</small></span>
        <span class="num">${priceText(m.price)}</span>
        <span class="num ${tone(m.change)}">${pct(m.change)}</span>
        <span class="num">${fmtUsd(m.volume, { compact: true })}</span>
      </a>`;
    }).join("");
  };

  const fail = (what) => () => { $("[data-list]", panel).innerHTML = `<div class="picker-note">The ${what} couldn't be read. Try again in a moment.</div>`; };
  const refresh = () => (tokens() ? loadTokens(state.tokenKind).then(paint).catch(fail("tokens")) : loadPerps().then(paint).catch(() => { if (!state.rows) fail("markets")(); }));
  paint();
  refresh();
  const timer = setInterval(() => { state.at = 0; if (!state.query) refresh(); }, 15_000);

  let searching = 0, searchTimer = null;
  panel.addEventListener("input", () => {
    state.query = input.value;
    if (!tokens()) { paint(); return; }
    clearTimeout(searchTimer);
    const q = state.query.trim();
    if (!q) { state.found = null; paint(); return; }
    state.found = null; paint();
    searchTimer = setTimeout(async () => {
      const mine = ++searching;
      try { const out = await api(`/api/token-discovery?q=${encodeURIComponent(q)}`, { ttl: 30_000 }); if (mine === searching) state.found = out.tokens ?? []; }
      catch { if (mine === searching) state.found = []; }
      if (mine === searching) paint();
    }, 300);
  });
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { const first = $(".picker-row", panel); if (first) { closePicker(); navigate(first.getAttribute("href")); } }
  });
  panel.addEventListener("click", (event) => {
    const mode = event.target.closest("[data-mode]");
    if (mode) { state.mode = mode.dataset.mode; state.query = input.value = ""; state.found = null; paint(); refresh(); input.focus(); return; }
    const star = event.target.closest("[data-star]");
    if (star) {
      event.preventDefault(); event.stopPropagation();
      const m = state.rows?.find((r) => r.symbol === star.dataset.star);
      star.setAttribute("aria-pressed", String(toggleWatching(`perp:${star.dataset.star}`, m ? { symbol: m.symbol, name: m.name, logo: m.logo, href: marketPath(m) } : null)));
      if (state.kind === "watch") paint();
      return;
    }
    const kind = event.target.closest("[data-kind]");
    if (kind) {
      if (tokens()) { state.tokenKind = kind.dataset.kind; state.query = input.value = ""; state.found = null; state.tokenSort = null; }
      else state.kind = kind.dataset.kind;
      save(); paint(); refresh(); return;
    }
    const sort = event.target.closest("[data-sort]");
    if (sort) {
      const key = sort.dataset.sort;
      if (tokens()) state.tokenSort = { key, down: state.tokenSort?.key === key ? !state.tokenSort.down : key !== "symbol" };
      else { state.down = state.sort === key ? !state.down : key !== "symbol"; state.sort = key; save(); }
      paint(); return;
    }
    if (event.target.closest(".picker-row")) closePicker();
  });

  const away = (event) => { if (!panel.contains(event.target) && !anchor.contains(event.target)) closePicker(); };
  const key = (event) => { if (event.key === "Escape") closePicker(); };
  setTimeout(() => document.addEventListener("pointerdown", away), 0);
  document.addEventListener("keydown", key);
  document.addEventListener("route", closePicker, { once: true });
  anchor.setAttribute("aria-expanded", "true");
  panel.close = () => {
    clearInterval(timer); clearTimeout(searchTimer);
    document.removeEventListener("pointerdown", away);
    document.removeEventListener("keydown", key);
    anchor.setAttribute("aria-expanded", "false");
  };
}

export function closePicker() {
  const panel = document.getElementById("picker");
  if (!panel) return;
  panel.close?.();
  panel.remove();
}

export const togglePicker = (anchor, options) => (document.getElementById("picker") ? closePicker() : openPicker(anchor, options));
