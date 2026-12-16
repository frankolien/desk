import { $, $$, esc, api, fmtUsd, fmtPrice, logo, navigate } from "./app.js";
import { isWatching, toggleWatching } from "./discover.js";

// The market picker: every perp Desk trades, each once on the venue that trades it most (the
// server's view=perps-all, as the phone's list), opened from the market's name on a trading page.

const KINDS = [["all", "All"], ["crypto", "Crypto"], ["stock", "Stocks"], ["commodity", "Commodities"], ["fx", "FX"]];
const COLUMNS = [["symbol", "Market"], ["price", "Mark price"], ["change", "24H change"], ["volume", "24H volume"]];
const STATE_KEY = "desk.web.picker";
const VENUES = new Set(["jupiter", "phoenix"]);

const state = { kind: "all", sort: "volume", down: true, query: "", rows: null, at: 0 };
try { Object.assign(state, JSON.parse(localStorage.getItem(STATE_KEY) ?? "{}"), { query: "", rows: null, at: 0 }); } catch {}
const save = () => { try { localStorage.setItem(STATE_KEY, JSON.stringify({ kind: state.kind, sort: state.sort, down: state.down })); } catch {} };

export const marketPath = (m) => (m.venue === "jupiter" ? `/app/perps/${m.symbol}` : `/app/phoenix/${m.venueSymbol ?? m.symbol}`);
const priceText = (n) => (n == null ? "—" : `$${fmtPrice(n, n >= 1000 ? 1 : n >= 100 ? 2 : n >= 1 ? 3 : n >= 0.01 ? 5 : 7)}`);

async function load() {
  if (state.rows && Date.now() - state.at < 10_000) return state.rows;
  const out = await api("/api/market-snapshot?view=perps-all", { ttl: 8_000 });
  state.rows = (out.markets ?? []).filter((m) => VENUES.has(m.venue));
  state.at = Date.now();
  return state.rows;
}

function visible() {
  const q = state.query.trim().toLowerCase();
  let rows = state.rows ?? [];
  if (state.kind === "watch") rows = rows.filter((m) => isWatching(`perp:${m.symbol}`));
  else if (state.kind !== "all") rows = rows.filter((m) => m.kind === state.kind);
  if (q) rows = rows.filter((m) => m.symbol.toLowerCase().includes(q) || String(m.name ?? "").toLowerCase().includes(q));
  const key = state.sort, sign = state.down ? -1 : 1;
  return [...rows].sort((a, b) => (key === "symbol" ? sign * a.symbol.localeCompare(b.symbol) : sign * ((a[key] ?? -Infinity) - (b[key] ?? -Infinity))));
}

/// Opens the picker under `anchor` (the market's name). `current` is the symbol on screen.
export function openPicker(anchor, { current = "" } = {}) {
  closePicker();
  const box = anchor.getBoundingClientRect();
  const panel = document.createElement("div");
  panel.className = "picker";
  panel.id = "picker";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "Markets");
  panel.style.left = `${Math.max(8, box.left)}px`;
  panel.style.top = `${box.bottom + 6}px`;
  panel.innerHTML = `
    <label class="picker-search"><svg><use href="#i-search"/></svg><input data-q placeholder="Search" autocomplete="off" spellcheck="false"><kbd class="kbd">esc</kbd></label>
    <div class="picker-tabs" role="tablist">
      <button type="button" role="tab" data-kind="watch" aria-label="Favourites"><svg><use href="#i-star-line"/></svg></button>
      ${KINDS.map(([id, label]) => `<button type="button" role="tab" data-kind="${id}">${label}</button>`).join("")}
    </div>
    <div class="picker-head">${COLUMNS.map(([id, label]) => `<button type="button" data-sort="${id}">${label}<i></i></button>`).join("")}</div>
    <div class="picker-list" data-list><div class="picker-note pulse">Reading the markets…</div></div>`;
  document.body.append(panel);
  const input = $("[data-q]", panel);
  input.focus();

  const paint = () => {
    $$("[data-kind]", panel).forEach((b) => b.setAttribute("aria-selected", String(b.dataset.kind === state.kind)));
    $$("[data-sort]", panel).forEach((b) => { b.dataset.on = b.dataset.sort === state.sort ? (state.down ? "down" : "up") : ""; });
    const host = $("[data-list]", panel);
    if (!state.rows) return;
    const rows = visible();
    if (!rows.length) {
      host.innerHTML = `<div class="picker-note">${state.kind === "watch" && !state.query ? "Star a market to keep it here." : "No market by that name."}</div>`;
      return;
    }
    host.innerHTML = rows.map((m) => {
      const href = marketPath(m), on = m.symbol === current;
      const change = Number(m.change);
      return `<a class="picker-row${on ? " on" : ""}" href="${esc(href)}" data-link>
        <button type="button" class="picker-star" data-star="${esc(m.symbol)}" aria-pressed="${isWatching(`perp:${m.symbol}`)}" aria-label="Favourite"><svg><use href="#i-star"/></svg></button>
        <span class="picker-id">${logo(m.logo, m.symbol, 24)}<b>${esc(m.symbol)}</b><i class="lev">${esc(m.maxLeverage ?? "")}×</i><small>${esc(m.name ?? "")}</small></span>
        <span class="num">${priceText(m.price)}</span>
        <span class="num ${change > 0 ? "up" : change < 0 ? "down" : "muted"}">${Number.isFinite(change) ? `${change > 0 ? "+" : ""}${change.toFixed(2)}%` : "—"}</span>
        <span class="num">${fmtUsd(m.volume, { compact: true })}</span>
      </a>`;
    }).join("");
  };

  const refresh = () => load().then(paint).catch(() => { if (!state.rows) $("[data-list]", panel).innerHTML = `<div class="picker-note">The markets couldn't be read. Try again in a moment.</div>`; });
  paint();
  refresh();
  const timer = setInterval(() => { state.at = 0; refresh(); }, 10_000);

  panel.addEventListener("input", () => { state.query = input.value; paint(); });
  panel.addEventListener("keydown", (event) => {
    if (event.key === "Enter") { const first = $(".picker-row", panel); if (first) { closePicker(); navigate(first.getAttribute("href")); } }
  });
  panel.addEventListener("click", (event) => {
    const star = event.target.closest("[data-star]");
    if (star) {
      event.preventDefault(); event.stopPropagation();
      const m = state.rows?.find((r) => r.symbol === star.dataset.star);
      star.setAttribute("aria-pressed", String(toggleWatching(`perp:${star.dataset.star}`, m ? { symbol: m.symbol, name: m.name, logo: m.logo, href: marketPath(m) } : null)));
      if (state.kind === "watch") paint();
      return;
    }
    const kind = event.target.closest("[data-kind]");
    if (kind) { state.kind = kind.dataset.kind; save(); paint(); return; }
    const sort = event.target.closest("[data-sort]");
    if (sort) { state.down = state.sort === sort.dataset.sort ? !state.down : sort.dataset.sort !== "symbol"; state.sort = sort.dataset.sort; save(); paint(); return; }
    if (event.target.closest(".picker-row")) closePicker();
  });

  const away = (event) => { if (!panel.contains(event.target) && !anchor.contains(event.target)) closePicker(); };
  const key = (event) => { if (event.key === "Escape") closePicker(); };
  setTimeout(() => document.addEventListener("pointerdown", away), 0);
  document.addEventListener("keydown", key);
  document.addEventListener("route", closePicker, { once: true });
  anchor.setAttribute("aria-expanded", "true");
  panel.close = () => {
    clearInterval(timer);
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
