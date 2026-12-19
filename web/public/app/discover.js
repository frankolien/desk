import { $, $$, esc, api, poll, fmtUsd, fmtPrice, fmtSmall, logo, MARKET_LOGOS, navigate, openPerson, identity, knownIdentity, short, tick } from "./app.js";
import { MAJORS, onLive, perpLimits, perpMarkets, perpPrice } from "./live.js";
import { closeAlerts, openAlerts } from "./follows.js";

// The markets panel: everything that can be opened, in one list that stays put while the
// page beside it changes. Rows are built when their data changes and only their numbers
// are rewritten on a tick.

const PANEL_KEY = "desk.web.panel";
const WATCH_KEY = "desk.web.watch";
const WATCH_META_KEY = "desk.web.watchmeta";
const TABS = [["tokens", "Tokens"], ["perps", "Perps"], ["updown", "Up/Down"], ["traders", "Traders"]];
const TOKEN_SORTS = [["trending", "Trending"], ["crypto", "Crypto"]];
const WINDOWS = [["5m", "5 min"], ["15m", "15 min"]];
const COINS = ["btc", "eth", "sol", "xrp"];
/// Below this width the panel floats over the page and starts put away.
const PHONE = "(max-width: 1180px)";

const state = {
  tab: "perps", collapsed: false, sort: "trending", window: "5m",
  tokens: { trending: null, crypto: null }, perps: null, rounds: {}, traders: null, watchRows: null,
  scroll: {}, failed: {}, stops: [], painted: null,
};

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(PANEL_KEY) ?? "{}");
    if (["following", "watch", ...TABS.map(([id]) => id)].includes(saved.tab)) state.tab = saved.tab;
    if (TOKEN_SORTS.some(([id]) => id === saved.sort)) state.sort = saved.sort;
    if (WINDOWS.some(([id]) => id === saved.window)) state.window = saved.window;
    state.collapsed = Boolean(saved.collapsed);
  } catch {}
  if (matchMedia(PHONE).matches) state.collapsed = true;
}
function save() {
  try { localStorage.setItem(PANEL_KEY, JSON.stringify({ tab: state.tab, sort: state.sort, window: state.window, collapsed: matchMedia(PHONE).matches ? false : state.collapsed })); } catch {}
}

// ---------- the watchlist ----------

const readJSON = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key) ?? "") ?? fallback; } catch { return fallback; } };
export const watchList = () => { const list = readJSON(WATCH_KEY, []); return Array.isArray(list) ? list : []; };
export const isWatching = (key) => watchList().includes(key);

/// Stars or unstars `key` ("perp:BTC", or a token's "chain:address"). `meta` is what a row
/// needs before any price arrives: { symbol, name, logo, href }.
export function toggleWatching(key, meta = null) {
  const list = watchList().filter((k) => k !== key);
  const on = list.length === watchList().length;
  if (on) list.push(key);
  const metas = readJSON(WATCH_META_KEY, {});
  if (on && meta) metas[key] = meta; else if (!on) delete metas[key];
  try { localStorage.setItem(WATCH_KEY, JSON.stringify(list)); localStorage.setItem(WATCH_META_KEY, JSON.stringify(metas)); } catch {}
  state.watchRows = null;
  document.dispatchEvent(new CustomEvent("watching", { detail: { key, on } }));
  if (state.tab === "watch" && list()) activate();
  return on;
}

/// What the panel already knows about a token, for a page whose own lookup is slow or fails.
export function knownToken(chainIndex, contract) {
  const same = (t) => String(t.chainIndex) === String(chainIndex) && String(t.contract).toLowerCase() === String(contract).toLowerCase();
  for (const list of Object.values(state.tokens)) { const found = list?.find(same); if (found) return found; }
  const meta = readJSON(WATCH_META_KEY, {})[`${chainIndex}:${contract}`];
  return meta ? { chainIndex: String(chainIndex), contract, symbol: meta.symbol, name: meta.name, logoURL: meta.logo } : null;
}

// ---------- rows ----------

const pct = (percent) => (percent == null || !Number.isFinite(Number(percent)) ? "" : `${Number(percent) >= 0 ? "▲" : "▼"} ${Math.abs(Number(percent)).toFixed(Math.abs(Number(percent)) >= 100 ? 0 : 2)}%`);
const dir = (n) => (Number(n) > 0 ? "up" : Number(n) < 0 ? "down" : "muted");
const tokenPrice = (n) => (n == null ? "—" : n >= 1 ? `$${fmtPrice(n, n >= 1000 ? 0 : 2)}` : n >= 0.01 ? `$${Number(n.toPrecision(4))}` : `$${fmtSmall(n)}`);
const perpPriceText = (n, decimals) => (n == null ? "—" : `$${fmtPrice(n, decimals ?? (n >= 1000 ? 0 : n >= 100 ? 1 : n >= 1 ? 3 : 5))}`);

function row({ id, href, art, name, tag = "", sub, value, change, changeClass, person = null }) {
  return `<a class="drow" href="${esc(href)}" data-link data-id="${esc(id)}"${person ? ` data-open-person="${esc(person)}"` : ""}>
    ${art}
    <span class="dn"><b><span>${esc(name)}</span>${tag}</b><small data-sub>${sub}</small></span>
    <span class="dv"><b data-value>${value}</b><small data-change class="${changeClass}">${change}</small></span>
  </a>`;
}

const skeleton = (n = 9) => Array.from({ length: n }, () => `<div class="drow drow-skel"><span class="skel" style="width:36px;height:36px;border-radius:50%"></span><span class="dn"><span class="skel" style="width:70px"></span><span class="skel" style="width:96px;height:10px"></span></span><span class="dv"><span class="skel" style="width:64px"></span><span class="skel" style="width:44px;height:10px"></span></span></div>`).join("");
const empty = (text, retry = false) => `<div class="disc-empty">${text}${retry ? `<button class="btn btn-ghost btn-xs" type="button" data-retry>Try again</button>` : ""}</div>`;

function tokenHref(t) {
  // The majors that can't be bought as a token here are traded as a perp.
  if (t.buyable === false && MAJORS.includes(t.symbol)) return `/app/perps/${t.symbol}`;
  return `/app/token/${t.chainIndex}/${t.contract}`;
}

function tokenRows(list) {
  return list.map((t) => row({
    id: `token:${t.chainIndex}:${t.contract}`, href: tokenHref(t),
    art: logo(t.logoURL, t.symbol, 36), name: t.symbol,
    sub: tokenPrice(t.price),
    value: t.marketCap > 0 ? `${fmtUsd(t.marketCap, { compact: true })} <i>MC</i>` : "—",
    change: pct(t.change), changeClass: dir(t.change),
  })).join("");
}

/// One row an asset, on the venue the server picked for it (view=perps-all, as the phone's
/// one perps list): Jupiter's majors priced live, Phoenix's markets on their own page, and
/// Perpl only for what no Solana venue lists. Before that list arrives, the majors alone.
function perpList() {
  const live = (m) => perpPrice(m.symbol) ?? m.price;
  if (state.perps?.length) {
    return state.perps.map((m) => {
      const symbol = m.venueSymbol ?? m.symbol;
      const href = m.venue === "jupiter" && MAJORS.includes(symbol) ? `/app/perps/${symbol}` : m.venue === "phoenix" ? `/app/phoenix/${symbol}` : `/app/trade/${symbol}`;
      return { id: `perp:${m.symbol}`, symbol: m.symbol, href, logo: m.logo, leverage: m.maxLeverage, volume: m.volume, price: m.venue === "jupiter" ? live(m) : m.price, change: m.change, decimals: null };
    });
  }
  return perpMarkets().map((m) => ({ id: `perp:${m.symbol}`, symbol: m.symbol, href: `/app/perps/${m.symbol}`, leverage: perpLimits().maxLeverage, volume: m.volume, price: live(m), change: m.change, decimals: null }));
}

async function loadPerps() {
  try {
    const out = await api("/api/market-snapshot?view=perps-all", { ttl: 8_000 });
    if (Array.isArray(out.markets) && out.markets.length) state.perps = out.markets;
  } catch {}
  if (state.tab === "perps") paintPerps();
}

function perpRows(list) {
  return list.map((m) => row({
    id: m.id, href: m.href, art: logo(MARKET_LOGOS[m.symbol] ?? m.logo, m.symbol, 36), name: m.symbol,
    tag: m.leverage ? `<i class="lev">${Math.round(m.leverage)}×</i>` : "",
    sub: m.volume > 0 ? `${fmtUsd(m.volume, { compact: true })} Vol` : "Perpetual",
    value: perpPriceText(m.price, m.decimals), change: pct(m.change), changeClass: dir(m.change),
  })).join("");
}

const clock = (seconds) => { const s = Math.max(0, Math.round(seconds)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const cents = (price) => (price > 0 ? `${Math.round(price * 100)}¢` : "—");

function roundRows() {
  return COINS.map((coin) => {
    const r = state.rounds[`${coin}:${state.window}`];
    const href = `/app/updown?coin=${coin}&window=${state.window}`;
    const symbol = coin.toUpperCase();
    if (!r) return row({ id: `round:${coin}:${state.window}`, href, art: logo(MARKET_LOGOS[symbol], symbol, 36), name: symbol, sub: "Up or Down", value: "—", change: "", changeClass: "muted" });
    return `<a class="drow" href="${href}" data-link data-id="round:${coin}:${state.window}">
      ${logo(MARKET_LOGOS[symbol] ?? r.image, symbol, 36)}
      <span class="dn"><b><span>${esc(symbol)}</span><i class="lev">${esc(r.window)}</i></b><small data-clock="${r.end}">closes in ${clock(r.end - Date.now() / 1000)}</small></span>
      <span class="dv"><b class="up">Up ${cents(r.up?.price)}</b><small class="down">Down ${cents(r.down?.price)}</small></span>
    </a>`;
  }).join("");
}

const hue = (text) => [...String(text)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);
function face(address, size = 36) {
  const id = knownIdentity(address);
  return id?.avatar
    ? `<span class="logo logo-${size}"><img src="${esc(id.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-fallback></span>`
    : `<span class="logo logo-${size}" style="background:linear-gradient(135deg,hsl(${hue(address)} 60% 45%),hsl(${(hue(address) + 40) % 360} 60% 30%))"></span>`;
}

function traderRows(list) {
  return list.map((t, i) => {
    const pnl = Number(t.pnl);
    const top = [...(t.positions ?? [])].sort((a, b) => Number(b.value) - Number(a.value))[0];
    const holding = top ? `${top.side === "short" ? "Short" : "Long"} ${top.market}${t.positions.length > 1 ? ` +${t.positions.length - 1}` : ""}` : "No open trades";
    return `<a class="drow" href="/app/wallet/${esc(t.address)}" data-link data-id="trader:${esc(t.address.toLowerCase())}" data-open-person="${esc(t.address)}">
      <i class="rank">${i + 1}</i>${face(t.address)}
      <span class="dn"><b><span data-name="${esc(t.address.toLowerCase())}">${esc(knownIdentity(t.address)?.name ?? short(t.address))}</span></b><small>${esc(holding)}</small></span>
      <span class="dv"><b class="${dir(pnl)}">${fmtUsd(pnl, { sign: true, compact: Math.abs(pnl) >= 1e5 })}</b><small class="muted">open profit</small></span>
    </a>`;
  }).join("");
}

function watchRows(rows) {
  return rows.map((w) => row({
    id: w.id, href: w.href, art: logo(w.logo, w.symbol, 36), name: w.symbol,
    tag: w.leverage ? `<i class="lev">${Math.round(w.leverage)}×</i>` : "",
    sub: w.sub ?? "", value: w.value ?? "—", change: pct(w.change), changeClass: dir(w.change),
  })).join("");
}

// ---------- painting ----------

const list = () => $("#disc-list");

function setList(html, signature) {
  const host = list();
  if (!host) return;
  if (state.painted === signature && !host.querySelector(".drow-skel")) return false;
  const top = host.scrollTop;
  host.innerHTML = html;
  host.scrollTop = top;
  state.painted = signature;
  markActive();
  return true;
}

export function markActive() {
  const here = location.pathname + location.search;
  for (const el of $$(".drow[data-link]", list() ?? document.createElement("div"))) {
    const href = el.getAttribute("href");
    const on = href === here || href === location.pathname || (href.startsWith("/app/updown") && location.pathname === "/app/updown" && !location.search && href.endsWith("coin=btc&window=5m"));
    if (on) el.setAttribute("aria-current", "true"); else el.removeAttribute("aria-current");
  }
}

function paintChips() {
  const host = $("#disc-chips");
  const chips = state.tab === "tokens" ? TOKEN_SORTS.map(([id, label]) => `<button class="dchip" type="button" data-sort="${id}" aria-pressed="${state.sort === id}">${label}</button>`)
    : state.tab === "updown" ? WINDOWS.map(([id, label]) => `<button class="dchip" type="button" data-window="${id}" aria-pressed="${state.window === id}">${label}</button>`)
    : [];
  host.innerHTML = chips.join("");
  host.hidden = chips.length === 0;
}

function paintTabs() {
  for (const button of $$("#discover [data-tab]")) button.setAttribute("aria-selected", String(button.dataset.tab === state.tab));
}

function paintTokens() {
  const rows = state.tokens[state.sort];
  if (!rows) return setList(state.failed.tokens ? empty("The list couldn't be read right now.", true) : skeleton(), `tokens:${state.sort}:wait:${Boolean(state.failed.tokens)}`);
  setList(tokenRows(rows) || empty("Nothing here right now."), `tokens:${state.sort}:${rows.map((t) => t.id).join(",")}`);
}

function paintPerps() {
  const rows = perpList();
  if (!rows.length) return setList(skeleton(6), "perps:wait");
  if (setList(perpRows(rows), `perps:${rows.map((m) => m.id).join(",")}`) === false) tickPerps(rows);
}

function tickPerps(rows) {
  const host = list();
  for (const m of rows) {
    const el = host.querySelector(`[data-id="${m.id}"]`);
    if (!el) continue;
    const value = $("[data-value]", el);
    const next = perpPriceText(m.price, m.decimals);
    const was = Number(el.dataset.price);
    if (value.textContent !== next) tick(value, next, Number.isFinite(was) ? Math.sign(m.price - was) : 0);
    el.dataset.price = m.price;
    const change = $("[data-change]", el);
    const text = pct(m.change);
    if (change.textContent !== text) { change.textContent = text; change.className = dir(m.change); }
  }
}

function paintRounds() {
  setList(roundRows(), `rounds:${state.window}:${COINS.map((c) => { const r = state.rounds[`${c}:${state.window}`]; return r ? `${r.id}:${r.up?.price}:${r.down?.price}` : "-"; }).join(",")}`);
}

function paintTraders() {
  if (!state.traders) return setList(state.failed.traders ? empty("Traders couldn't be read right now.", true) : skeleton(), `traders:wait:${Boolean(state.failed.traders)}`);
  const html = traderRows(state.traders) + `<a class="disc-more" href="/app/traders" data-link>Full leaderboard</a>`;
  setList(html, `traders:${state.traders.map((t) => `${t.address}:${Math.round(Number(t.pnl))}`).join(",")}`);
  for (const t of state.traders) {
    if (knownIdentity(t.address)) continue;
    identity(t.address).then((id) => {
      if (!id) return;
      const el = list()?.querySelector(`[data-id="trader:${t.address.toLowerCase()}"]`);
      if (!el) return;
      if (id.name) $("[data-name]", el).textContent = id.name;
      if (id.avatar) $(".logo", el).outerHTML = face(t.address);
    });
  }
}

function paintWatch() {
  if (!watchList().length) return setList(empty("Tap ☆ on anything to keep it here."), "watch:none");
  if (!state.watchRows) return setList(skeleton(Math.min(6, watchList().length)), "watch:wait");
  setList(watchRows(state.watchRows), `watch:${state.watchRows.map((w) => `${w.id}:${w.value}:${w.change}`).join(",")}`);
}

function paintFollowing() {
  const host = list();
  if (!host.querySelector("#alerts")) {
    host.innerHTML = `<div id="alerts" class="disc-following"><div class="al-body" id="alerts-body"></div></div>`;
    state.painted = "following";
  }
  openAlerts();
}

// ---------- loading ----------

async function loadTokens() {
  const sort = state.sort;
  try {
    const out = await api(`/api/token-discovery?sort=${sort}`, { ttl: 25_000 });
    state.tokens[sort] = (out?.tokens ?? []).filter((t) => t.contract && t.symbol);
    state.failed.tokens = false;
  } catch { if (!state.tokens[sort]) state.failed.tokens = true; }
  if (state.tab === "tokens" && state.sort === sort) paintTokens();
}

/// Prices for the rows in view, a batch at a time.
async function tickTokens() {
  const host = list();
  const rows = state.tokens[state.sort];
  if (!host || !rows?.length || state.tab !== "tokens") return;
  const height = host.querySelector(".drow")?.offsetHeight || 56;
  const first = Math.max(0, Math.floor(host.scrollTop / height) - 1);
  const seen = rows.slice(first, first + Math.min(20, Math.ceil(host.clientHeight / height) + 2));
  if (!seen.length) return;
  const out = await api(`/api/token-details?view=prices&tokens=${seen.map((t) => `${t.chainIndex}:${t.contract}`).join(",")}`);
  for (const p of out?.prices ?? []) {
    const t = rows.find((r) => String(r.chainIndex) === String(p.chainIndex) && r.contract === p.contract);
    const el = host.querySelector(`[data-id="token:${p.chainIndex}:${p.contract}"]`);
    if (!t || !el || !(p.price > 0)) continue;
    const was = t.price;
    t.price = p.price;
    if (p.change24h != null) t.change = p.change24h;
    if (p.marketCap > 0) t.marketCap = p.marketCap;
    tick($("[data-sub]", el), tokenPrice(p.price), Math.sign(p.price - was));
    if (t.marketCap > 0) $("[data-value]", el).innerHTML = `${fmtUsd(t.marketCap, { compact: true })} <i>MC</i>`;
    const change = $("[data-change]", el);
    change.textContent = pct(t.change); change.className = dir(t.change);
  }
}

async function loadRounds() {
  const window = state.window;
  await Promise.all(COINS.map(async (coin) => {
    try {
      const out = await api(`/api/market-snapshot?view=updown&coin=${coin}&window=${window}`, { ttl: 4_000 });
      if (out?.round) state.rounds[`${coin}:${window}`] = out.round;
    } catch {}
  }));
  if (state.tab === "updown" && state.window === window) paintRounds();
}

function tickClocks() {
  if (state.tab !== "updown") return;
  let ended = false;
  for (const el of $$("[data-clock]", list())) {
    const left = Number(el.dataset.clock) - Date.now() / 1000;
    el.textContent = left > 0 ? `closes in ${clock(left)}` : "settling…";
    if (left < -2) ended = true;
  }
  if (ended) loadRounds();
}

async function loadTraders() {
  try {
    const out = await api("/api/traders?view=top", { ttl: 25_000 });
    state.traders = (out?.traders ?? []).filter((t) => /^0x[0-9a-fA-F]{40}$/.test(t.address ?? "")).slice(0, 25);
    state.failed.traders = false;
  } catch { if (!state.traders) state.failed.traders = true; }
  if (state.tab === "traders") paintTraders();
}

async function loadWatch() {
  const keys = watchList();
  const metas = readJSON(WATCH_META_KEY, {});
  const perps = perpList();
  const tokens = keys.filter((k) => !k.startsWith("perp:"));
  let prices = [];
  if (tokens.length) {
    try { prices = (await api(`/api/token-details?view=prices&tokens=${tokens.slice(0, 20).join(",")}`, { ttl: 4_000 }))?.prices ?? []; } catch {}
  }
  // A token starred before names were kept is looked up once.
  await Promise.all(tokens.filter((k) => !metas[k]).slice(0, 6).map(async (k) => {
    const [chainIndex, contract] = k.split(":");
    try {
      const found = (await api(`/api/token-discovery?q=${encodeURIComponent(contract)}`, { ttl: 300_000 }))?.tokens?.find((t) => String(t.chainIndex) === chainIndex && String(t.contract).toLowerCase() === contract.toLowerCase());
      if (found) metas[k] = { symbol: found.symbol, name: found.name, logo: found.logoURL };
    } catch {}
  }));
  try { localStorage.setItem(WATCH_META_KEY, JSON.stringify(metas)); } catch {}
  state.watchRows = keys.map((key) => {
    if (key.startsWith("perp:")) {
      const m = perps.find((p) => p.id === key);
      const symbol = key.slice(5);
      return { id: key, href: m?.href ?? `/app/perps/${symbol}`, symbol, logo: MARKET_LOGOS[symbol], leverage: m?.leverage, sub: "Perpetual", value: perpPriceText(m?.price, m?.decimals), change: m?.change };
    }
    const [chainIndex, contract] = key.split(":");
    const p = prices.find((x) => String(x.chainIndex) === chainIndex && String(x.contract).toLowerCase() === contract.toLowerCase());
    const meta = metas[key] ?? {};
    return { id: `token:${key}`, href: `/app/token/${chainIndex}/${contract}`, symbol: meta.symbol ?? short(contract), logo: meta.logo, sub: p ? tokenPrice(p.price) : "", value: p?.marketCap > 0 ? `${fmtUsd(p.marketCap, { compact: true })} <i>MC</i>` : "—", change: p?.change24h };
  });
  if (state.tab === "watch") paintWatch();
}

// ---------- tabs ----------

function stopAll() { state.stops.forEach((stop) => stop()); state.stops = []; }

/// Starts the open tab's reads; a hidden panel reads nothing.
function activate() {
  stopAll();
  const host = list();
  if (!host) return;
  if (state.tab !== "following" && host.querySelector("#alerts")) { closeAlerts(); host.innerHTML = ""; }
  state.painted = null;
  paintTabs();
  paintChips();
  if (state.collapsed) return;
  if (state.tab === "tokens") { paintTokens(); state.stops.push(poll(loadTokens, 30_000), poll(tickTokens, 5_000)); }
  else if (state.tab === "perps") { paintPerps(); state.stops.push(poll(loadPerps, 10_000)); state.stops.push(onLive(() => { if (state.tab === "perps") paintPerps(); })); const on = () => { if (state.tab === "perps") paintPerps(); }; document.addEventListener("markets", on); document.addEventListener("marks", on); state.stops.push(() => { document.removeEventListener("markets", on); document.removeEventListener("marks", on); }); }
  else if (state.tab === "updown") { paintRounds(); state.stops.push(poll(loadRounds, 8_000)); const timer = setInterval(tickClocks, 1_000); state.stops.push(() => clearInterval(timer)); }
  else if (state.tab === "traders") { paintTraders(); state.stops.push(poll(loadTraders, 30_000)); }
  else if (state.tab === "watch") { paintWatch(); if (watchList().length) state.stops.push(poll(loadWatch, 6_000)); }
  else if (state.tab === "following") paintFollowing();
  host.scrollTop = state.scroll[state.tab] ?? 0;
}

export function showTab(tab) {
  const host = list();
  if (host) state.scroll[state.tab] = host.scrollTop;
  state.tab = tab;
  if (state.collapsed) setCollapsed(false); else activate();
  save();
}

export function setCollapsed(collapsed) {
  state.collapsed = collapsed;
  $("#app").dataset.disc = collapsed ? "off" : "on";
  save();
  activate();
  // Charts beside the panel size themselves to the room they are given.
  requestAnimationFrame(() => window.dispatchEvent(new Event("resize")));
}

export const discoverTab = () => state.tab;

export function startDiscover() {
  load();
  const host = $("#discover");
  host.innerHTML = `
    <div class="disc-tabs" role="tablist">
      <button class="ico" type="button" role="tab" data-tab="following" id="alerts-open" aria-label="Following" title="Following"><svg><use href="#i-bell"/></svg><i class="badge" id="alerts-badge" hidden></i></button>
      <button class="ico" type="button" role="tab" data-tab="watch" aria-label="Watchlist" title="Watchlist"><svg><use href="#i-star-line"/></svg></button>
      ${TABS.map(([id, label]) => `<button type="button" role="tab" data-tab="${id}">${label}</button>`).join("")}
    </div>
    <div class="disc-chips scroll-hidden" id="disc-chips" hidden></div>
    <div class="disc-list" id="disc-list"></div>`;
  $("#app").dataset.disc = state.collapsed ? "off" : "on";

  host.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-tab]");
    if (tab) { showTab(tab.dataset.tab); return; }
    if (event.target.closest("[data-collapse]")) { setCollapsed(true); return; }
    const sort = event.target.closest("[data-sort]");
    if (sort) { state.sort = sort.dataset.sort; save(); activate(); return; }
    const window = event.target.closest("[data-window]");
    if (window) { state.window = window.dataset.window; save(); activate(); return; }
    if (event.target.closest("[data-retry]")) { state.failed = {}; activate(); return; }
    const who = event.target.closest("[data-open-person]");
    if (who && !event.metaKey && !event.ctrlKey && !event.shiftKey) { event.preventDefault(); event.stopPropagation(); openPerson(who.dataset.openPerson); return; }
    // On a phone the list covers the page; choosing something puts it away.
    if (event.target.closest(".drow[data-link]") && matchMedia(PHONE).matches) setCollapsed(true);
  });
  $("#disc-open").addEventListener("click", () => setCollapsed(!state.collapsed));
  document.addEventListener("keydown", (event) => {
    if (event.key !== "[" || event.metaKey || event.ctrlKey || event.altKey) return;
    const target = event.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    setCollapsed(!state.collapsed);
  });
  document.addEventListener("route", markActive);
  activate();
}
