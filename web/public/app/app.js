import { isFollowing, startFollows, toggleFollow } from "./follows.js";
import { PasskeyError, RP_ORIGIN, createPasskey, passkeysAvailable, signInWithPasskey } from "./passkey.js";
import { isUnlocked, lock, onSession, restoreSession, session, unlockWithPRF } from "./session.js";
import { deriveSolanaKey } from "./keys.js";
import { MAJORS, onLive, perpMarket, perpMarkets, perpPrice, startLive } from "./live.js";
import { startBalances } from "./balance.js";
import { followDeskUser, isMe, list as socialList, socialBar, startUnread } from "./social.js";

// Glass bends light only where the browser runs SVG filters inside backdrop-filter: Chromium.
if (navigator.userAgentData?.brands?.some((b) => /Chromium/.test(b.brand))) document.documentElement.classList.add("lg-refract");

export const $ = (selector, root = document) => root.querySelector(selector);
export const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
export const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

const cache = new Map();
const inflight = new Map();

/// GET a same-origin path. `ttl` keeps a good answer that long; a request already on the
/// wire is shared rather than repeated. A caller's `signal` stops that caller waiting; the
/// request itself carries on for whoever else shares it.
export async function api(path, { ttl = 0, signal } = {}) {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const shared = inflight.get(path) ?? request(path);
  if (!signal) return shared;
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  return Promise.race([shared, new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true }))]);
}

function request(path) {
  const run = (async () => {
    const response = await fetch(path, { headers: { accept: "application/json" } });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const error = new Error(body?.detail ?? body?.error ?? `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    const value = body && typeof body === "object" && "data" in body && "meta" in body ? body.data : body;
    cache.set(path, { at: Date.now(), value });
    return value;
  })();
  inflight.set(path, run);
  run.catch(() => {}).finally(() => inflight.delete(path));
  return run;
}

/// Writes a number into `el` and flashes it green or red when it moved.
export function tick(el, text, direction = 0) {
  if (!el || el.textContent === text) return;
  el.textContent = text;
  if (!direction) return;
  el.classList.remove("flash-up", "flash-down");
  void el.offsetWidth;
  el.classList.add(direction > 0 ? "flash-up" : "flash-down");
}

export function poll(tick, ms) {
  let timer = null;
  let stopped = false;
  const run = async () => {
    if (stopped) return;
    try { await tick(); } catch {}
    if (!stopped) timer = setTimeout(run, document.hidden ? ms * 4 : ms);
  };
  run();
  const onVisible = () => { if (!document.hidden && !stopped) { clearTimeout(timer); run(); } };
  document.addEventListener("visibilitychange", onVisible);
  return () => { stopped = true; clearTimeout(timer); document.removeEventListener("visibilitychange", onVisible); };
}

const usd0 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function fmtUsd(value, { compact = false, cents = "auto", sign = false } = {}) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  const n = Number(value);
  const abs = Math.abs(n);
  let text;
  if (compact && abs >= 1e3) text = `$${fmtCompact(abs)}`;
  else if (cents === "never" || (cents === "auto" && abs >= 1e5)) text = usd0.format(abs);
  else if (abs > 0 && abs < 0.01) text = `$${fmtSmall(abs)}`;
  else if (abs < 1) text = `$${Number(abs.toPrecision(4)).toString()}`;
  else text = usd2.format(abs);
  if (n < 0) return `−${text}`;
  return sign && n > 0 ? `+${text}` : text;
}

export function fmtCompact(value) {
  const n = Math.abs(Number(value));
  if (n >= 1e12) return `${trim(n / 1e12)}T`;
  if (n >= 1e9) return `${trim(n / 1e9)}B`;
  if (n >= 1e6) return `${trim(n / 1e6)}M`;
  if (n >= 1e3) return `${trim(n / 1e3)}K`;
  return trim(n);
}
const trim = (n) => (n >= 100 ? n.toFixed(0) : n >= 10 ? n.toFixed(1) : n.toFixed(2)).replace(/\.0+$|(\.\d*[1-9])0+$/, "$1");

export function fmtSmall(value) {
  const n = Number(value);
  if (n === 0) return "0";
  if (n >= 0.01) return n.toPrecision(4);
  const zeros = -Math.floor(Math.log10(n)) - 1;
  const digits = Math.round(n * 10 ** (zeros + 4)).toString().replace(/0+$/, "") || "0";
  const sub = String(zeros).replace(/\d/g, (d) => "₀₁₂₃₄₅₆₇₈₉"[d]);
  return zeros >= 3 ? `0.0${sub}${digits}` : n.toFixed(zeros + 4).replace(/0+$/, "");
}

export function fmtPrice(value, decimals = 2) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  const n = Number(value);
  if (n > 0 && n < 0.01 && decimals > 4) return fmtSmall(n);
  return n.toLocaleString("en-US", { minimumFractionDigits: Math.min(decimals, 6), maximumFractionDigits: Math.min(decimals, 6) });
}

export function fmtPct(fraction, { sign = true, digits = 2 } = {}) {
  if (fraction == null || !Number.isFinite(Number(fraction))) return "—";
  const n = Number(fraction) * 100;
  const text = `${Math.abs(n).toFixed(Math.abs(n) >= 100 ? 0 : digits)}%`;
  if (n < 0) return `−${text}`;
  return sign && n > 0 ? `+${text}` : text;
}

export function fmtAmount(value, digits = 4) {
  if (value == null || !Number.isFinite(Number(value))) return "—";
  const n = Number(value);
  if (Math.abs(n) >= 1e6) return fmtCompact(n);
  return n.toLocaleString("en-US", { maximumFractionDigits: Math.abs(n) >= 1000 ? 2 : digits });
}

export const short = (address) => (address && address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address ?? "");

export function ago(ms, { suffix = true } = {}) {
  const s = Math.max(0, (Date.now() - Number(ms)) / 1000);
  const text = s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
  return suffix ? `${text} ago` : text;
}

export const dirClass = (n) => (n > 0 ? "up" : n < 0 ? "down" : "muted");

const NATIVE_LOGOS = {
  "143": "https://static.oklink.com/cdn/web3/currency/token/large/143-null-110/type=default_90_0?v=1763995219024",
  "1": "https://assets.coingecko.com/coins/images/279/small/ethereum.png",
  "501": "https://assets.coingecko.com/coins/images/4128/small/solana.png",
  "56": "https://assets.coingecko.com/coins/images/825/small/bnb-icon2_2x.png",
  "8453": "https://assets.coingecko.com/coins/images/279/small/ethereum.png",
  "42161": "https://assets.coingecko.com/coins/images/279/small/ethereum.png",
};
export const MARKET_LOGOS = {
  BTC: "https://assets.coingecko.com/coins/images/1/small/bitcoin.png",
  ETH: "https://static.oklink.com/cdn/web3/currency/token/large/4663-0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee-999/type=default_90_0?v=1783473458568",
  SOL: "https://static.oklink.com/cdn/web3/currency/token/501-11111111111111111111111111111111-1.png/type=default_350_0?v=1734571825920",
  MON: "https://static.oklink.com/cdn/web3/currency/token/large/143-null-110/type=default_90_0?v=1763995219024",
  HYPE: "https://static.oklink.com/cdn/web3/currency/token/large/501-F7eL5pudRQBgF9RtCbv6sWBf2qmSVw2H517wmL6sSwki-108/type=default_90_0?v=1789931249951",
  ZEC: "https://static.oklink.com/cdn/web3/currency/token/large/501-ABypSz8b54GVnxuZTWHg1ixXQGo9DWNvSPBCgT3xKDoM-108/type=default_90_0?v=1789934630437",
  PUMP: "https://static.oklink.com/cdn/web3/currency/token/large/501-pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn-107/type=default_90_0?v=1788753584256",
  LIT: "https://static.oklink.com/cdn/web3/currency/token/large/1-0x232ce3bd40fcd6f80f3d55a522d03f25df784ee2-110/type=default_90_0?v=1767180873311",
};
export const nativeLogo = (chainIndex) => NATIVE_LOGOS[String(chainIndex)] ?? "";

const hue = (text) => [...String(text)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 360, 7);

// Images reveal and fall back without inline handlers, which the page's CSP forbids: an image
// marked data-reveal hides the initials it sits over once it has loaded, and one marked
// data-fallback is removed if it never does. Both events are caught in the capture phase,
// since neither bubbles.
document.addEventListener("load", (event) => {
  const img = event.target;
  if (img instanceof HTMLImageElement && img.hasAttribute("data-reveal") && img.previousElementSibling) img.previousElementSibling.hidden = true;
}, true);
document.addEventListener("error", (event) => {
  const img = event.target;
  if (img instanceof HTMLImageElement && img.hasAttribute("data-fallback")) img.remove();
}, true);

export function logo(url, label, size = 32, { square = false } = {}) {
  const initials = esc(String(label ?? "?").replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "?");
  const bg = `hsl(${hue(label)} 22% 18%)`;
  // Token art is often a transparent PNG, so the initials must go once it has loaded.
  const img = url ? `<img src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-reveal data-fallback>` : "";
  return `<span class="logo logo-${size}${square ? " sq" : ""}" style="background:${bg}"><span style="position:absolute">${initials}</span>${img}</span>`;
}

const identities = new Map();
let identityQueue = new Set();
let identityTimer = null;
const identityWaiters = [];

/// EVM addresses are kept lowercase; a Solana address is case-sensitive and kept as it is.
const identityKey = (address) => { const text = String(address ?? ""); return /^0x[0-9a-fA-F]{40}$/.test(text) ? text.toLowerCase() : text; };

export function identity(address) {
  const key = identityKey(address);
  if (!/^0x[0-9a-f]{40}$/.test(key) && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(key)) return Promise.resolve(null);
  if (identities.has(key)) return Promise.resolve(identities.get(key));
  identityQueue.add(key);
  return new Promise((resolve) => {
    identityWaiters.push({ key, resolve });
    clearTimeout(identityTimer);
    identityTimer = setTimeout(flushIdentities, 30);
  });
}

async function flushIdentities() {
  const batch = [...identityQueue].slice(0, 40);
  batch.forEach((key) => identityQueue.delete(key));
  let found = {};
  try {
    const out = await api(`/api/traders?view=identity&addresses=${batch.join(",")}`);
    found = out?.identities ?? {};
  } catch {}
  for (const key of batch) identities.set(key, found[key] ?? null);
  for (let i = identityWaiters.length - 1; i >= 0; i -= 1) {
    const waiter = identityWaiters[i];
    if (batch.includes(waiter.key)) { identityWaiters.splice(i, 1); waiter.resolve(identities.get(waiter.key)); }
  }
  if (identityQueue.size) identityTimer = setTimeout(flushIdentities, 10);
}

export const knownIdentity = (address) => identities.get(identityKey(address)) ?? null;

export function person(address, id = knownIdentity(address), { size = 24, via = true, link = true } = {}) {
  const name = id?.name ?? short(address);
  const face = id?.avatar
    ? `<span class="logo logo-${size}"><img src="${esc(id.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer" data-fallback></span>`
    : `<span class="logo logo-${size}" style="background:linear-gradient(135deg,hsl(${hue(address)} 60% 45%),hsl(${(hue(address) + 40) % 360} 60% 30%))"></span>`;
  const label = id?.name ? `<b>${esc(name)}</b>` : `<span class="addr">${esc(name)}</span>`;
  const source = via && id?.source ? `<span class="via">${esc(SOURCE_LABEL[id.source] ?? id.source)}</span>` : "";
  const inner = `${face}${label}${source}`;
  return link ? `<a class="person" href="/app/wallet/${esc(address)}" data-link data-person="${esc(address)}">${inner}</a>` : `<span class="person" data-person="${esc(address)}">${inner}</span>`;
}
const SOURCE_LABEL = { nad: ".nad", nadfun: "nad.fun", ens: "ENS", farcaster: "Farcaster" };

export function hydratePeople(root) {
  for (const el of $$("[data-person]", root)) {
    const address = el.dataset.person;
    if (knownIdentity(address)) continue;
    identity(address).then((id) => {
      if (!id || !el.isConnected) return;
      const size = Number((el.querySelector(".logo")?.className.match(/logo-(\d+)/) ?? [])[1] ?? 24);
      const link = el.tagName === "A";
      el.outerHTML = person(address, id, { size, link, via: el.dataset.via !== "off" });
    });
  }
}

export function sparkline(values, { width = 96, height = 28, up = null } = {}) {
  const points = (values ?? []).map(Number).filter(Number.isFinite);
  if (points.length < 2) return `<svg class="spark" viewBox="0 0 ${width} ${height}"></svg>`;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const step = (width - 6) / (points.length - 1);
  const coords = points.map((v, i) => [3 + i * step, 3 + (height - 6) * (1 - (v - min) / span)]);
  const d = coords.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const rising = up ?? points[points.length - 1] >= points[0];
  const color = rising ? "var(--rise)" : "var(--fall)";
  const [lx, ly] = coords[coords.length - 1];
  return `<svg class="spark" viewBox="0 0 ${width} ${height}" aria-hidden="true">
    <path class="fill" d="${d} L${lx.toFixed(1)},${height} L3,${height} Z" fill="${color}"/>
    <path d="${d}" stroke="${color}"/>
    <circle cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" fill="${color}"/>
  </svg>`;
}

/// Candle colours: a preset or the person's own pair, remembered in this browser. CANDLE_UP and
/// CANDLE_DOWN are live bindings, so every importer reads the current pair.
export const CANDLE_PRESETS = [
  ["classic", "Classic", "#26a69a", "#ef5350"],
  ["vivid", "Vivid", "#22c55e", "#ef4444"],
  ["mono", "Black & white", "#ececee", "#55555c"],
  ["muted", "Muted", "#8fcfb0", "#d8919a"],
  ["contrast", "Blue & orange", "#3b82f6", "#f59e0b"],
];
const CANDLE_KEY = "desk.web.candles";
const isHex = (c) => /^#[0-9a-f]{6}$/i.test(String(c ?? ""));
function savedCandles() {
  try { const c = JSON.parse(localStorage.getItem(CANDLE_KEY) ?? "null"); if (isHex(c?.up) && isHex(c?.down)) return c; } catch {}
  return { up: CANDLE_PRESETS[0][2], down: CANDLE_PRESETS[0][3] };
}
export let CANDLE_UP = savedCandles().up;
export let CANDLE_DOWN = savedCandles().down;
const liveCandles = new Set();
/// Keeps a candlestick series in step with the colours as they change.
export function trackCandles(series) { if (series) liveCandles.add(new WeakRef(series)); return series; }
export function setCandleColors(up, down) {
  if (!isHex(up) || !isHex(down)) return;
  CANDLE_UP = up; CANDLE_DOWN = down;
  try { localStorage.setItem(CANDLE_KEY, JSON.stringify({ up, down })); } catch {}
  for (const ref of liveCandles) {
    const series = ref.deref();
    if (!series) { liveCandles.delete(ref); continue; }
    try { series.applyOptions(candleOptions()); } catch { liveCandles.delete(ref); }
  }
  document.dispatchEvent(new CustomEvent("candlecolors", { detail: { up, down } }));
}
export const tint = (hex, alpha) => `rgba(${parseInt(hex.slice(1, 3), 16)},${parseInt(hex.slice(3, 5), 16)},${parseInt(hex.slice(5, 7), 16)},${alpha})`;

export function chartOptions(LW, extra = {}) {
  return {
    layout: { background: { type: "solid", color: "transparent" }, textColor: "#b2b5be", fontFamily: getComputedStyle(document.body).fontFamily, fontSize: 12 },
    grid: { vertLines: { color: "rgba(255,255,255,0.05)", style: LW.LineStyle.Dotted }, horzLines: { color: "rgba(255,255,255,0.05)", style: LW.LineStyle.Dotted } },
    rightPriceScale: { borderColor: "rgba(255,255,255,0.12)", scaleMargins: { top: 0.1, bottom: 0.24 }, entireTextOnly: true },
    timeScale: { borderColor: "rgba(255,255,255,0.12)", timeVisible: true, secondsVisible: false, rightOffset: 6, barSpacing: 8, minBarSpacing: 2 },
    crosshair: { mode: LW.CrosshairMode.Normal, vertLine: { color: "rgba(255,255,255,0.45)", width: 1, style: LW.LineStyle.Dashed, labelBackgroundColor: "#26262a" }, horzLine: { color: "rgba(255,255,255,0.45)", width: 1, style: LW.LineStyle.Dashed, labelBackgroundColor: "#26262a" } },
    handleScale: { axisPressedMouseMove: true },
    ...extra,
  };
}

export const candleOptions = (extra = {}) => ({ upColor: CANDLE_UP, downColor: CANDLE_DOWN, borderUpColor: CANDLE_UP, borderDownColor: CANDLE_DOWN, wickUpColor: CANDLE_UP, wickDownColor: CANDLE_DOWN, ...extra });
export const volumeColor = (up) => tint(up ? CANDLE_UP : CANDLE_DOWN, 0.32);

export function chartLegend(host, { title, bar, format }) {
  const el = document.createElement("div");
  el.className = "chart-legend";
  host.appendChild(el);
  return {
    update(candle, previous, barLabel = bar) {
      if (!candle) { el.innerHTML = `<b>${esc(title)}</b> · ${esc(barLabel)} · Desk`; return; }
      const ref = previous?.close ?? candle.open;
      const delta = candle.close - ref;
      const pct = ref ? delta / ref : 0;
      const tone = candle.close >= candle.open ? "up" : "down";
      el.innerHTML = `<b>${esc(title)}</b> · ${esc(barLabel)} · Desk <span class="${tone}">O<i>${format(candle.open)}</i> H<i>${format(candle.high)}</i> L<i>${format(candle.low)}</i> C<i>${format(candle.close)}</i> ${delta >= 0 ? "+" : "−"}${format(Math.abs(delta))} (${fmtPct(pct)})</span>${candle.volume != null ? ` <span class="vol">Vol<i>$${fmtCompact(candle.volume)}</i></span>` : ""}`;
    },
    remove() { el.remove(); },
  };
}

export function chartCountdown(host, { barSeconds, y }) {
  const el = document.createElement("div");
  el.className = "chart-countdown";
  host.appendChild(el);
  const tick = () => {
    const seconds = barSeconds();
    // Weeks start on Monday, four days into the epoch; every other bar on a multiple of itself.
    const offset = seconds === 604800 ? 345600 : 0;
    const left = seconds - ((Math.floor(Date.now() / 1000) - offset) % seconds);
    const h = Math.floor(left / 3600), m = Math.floor((left % 3600) / 60), s = left % 60;
    el.textContent = seconds >= 3600 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    const top = y();
    if (top == null || el.dataset.off === "1") { el.hidden = true; return; }
    el.hidden = false;
    el.style.top = `${top + 11}px`;
  };
  tick();
  const timer = setInterval(tick, 1000);
  return { tick, remove() { clearInterval(timer); el.remove(); } };
}

export function toast({ logoHTML = "", title, sub = "", amount = "", ttl = 6000 }) {
  const host = $("#toast");
  const el = document.createElement("div");
  el.innerHTML = `${logoHTML}<div><b>${esc(title)}</b><small>${esc(sub)}</small></div><span class="amt">${esc(amount)}</span>`;
  host.prepend(el);
  while (host.children.length > 3) host.lastChild.remove();
  setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity .3s"; setTimeout(() => el.remove(), 320); }, ttl);
}

export const APP_URL = "https://testflight.apple.com/join/zjQdZzMX";

/// The web cannot sign. Anything that would be an order opens this instead.
export function handoff({ title = "Trade this in Desk", sub = "In the app, Face ID unlocks the key that signs your orders. Scan to get Desk on your iPhone." } = {}) {
  $("#handoff-title").textContent = title;
  $("#handoff-sub").textContent = sub;
  const box = $("#handoff-qr");
  if (!box.firstChild && window.qrcode) {
    const qr = window.qrcode(0, "M");
    qr.addData(APP_URL);
    qr.make();
    box.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
  }
  $("#handoff").hidden = false;
}

// Read-only: the web watches an address and never holds a key.

const WALLET_KEY = "desk.web.connected";
let wallet = null;
try { wallet = JSON.parse(localStorage.getItem(WALLET_KEY) ?? "null"); } catch { wallet = null; }
export const connectedWallet = () => wallet;

function setWallet(next) {
  wallet = next;
  try { next ? localStorage.setItem(WALLET_KEY, JSON.stringify(next)) : localStorage.removeItem(WALLET_KEY); } catch {}
  paintWalletButton();
  document.dispatchEvent(new CustomEvent("wallet", { detail: next }));
}

function paintWalletButton() {
  const button = $("#connect");
  if (!wallet) { button.className = "btn btn-primary"; button.textContent = "Sign in"; return; }
  const id = knownIdentity(wallet.address);
  const face = id?.avatar
    ? `<span class="logo logo-28"><img src="${esc(id.avatar)}" alt="" referrerpolicy="no-referrer" data-fallback></span>`
    : `<span class="logo logo-28" style="background:linear-gradient(135deg,hsl(${hue(wallet.address)} 60% 45%),hsl(${(hue(wallet.address) + 40) % 360} 60% 30%))"></span>`;
  button.className = "wallet-pill";
  const key = wallet.via === "passkey" ? `<i class="key ${isUnlocked() ? "on" : "off"}" title="${isUnlocked() ? "Signed in on this browser. Lock from the menu." : "Locked. Unlock with your passkey to trade."}"></i>` : "";
  button.innerHTML = `${face}${id?.name ? `<span>${esc(id.name)}</span>` : wallet.via === "passkey" ? `<span>Account</span>` : `<span class="addr">${esc(short(wallet.address))}</span>`}${key}<svg width="14" height="14" style="color:var(--muted);transform:rotate(90deg)"><use href="#i-chevron"/></svg>`;
  const menu = $("#wallet-menu");
  if (menu) {
    $("[data-lock]", menu).hidden = !(wallet.via === "passkey" && isUnlocked());
    $("[data-unlock]", menu).hidden = !(wallet.via === "passkey" && !isUnlocked());
  }
  if (!id) identity(wallet.address).then((found) => { if (found && wallet) paintWalletButton(); });
}

function startWallet() {
  const sheet = $("#connect-sheet");
  const menu = $("#wallet-menu");
  const note = $("#connect-note");
  const NOTE = "Accounts live in the app and sign with Face ID.";
  const open = () => { note.textContent = NOTE; sheet.hidden = false; };
  const close = () => { sheet.hidden = true; };

  $("#connect").addEventListener("click", (event) => {
    event.stopPropagation();
    if (wallet) menu.hidden = !menu.hidden; else open();
  });
  document.addEventListener("click", (event) => { if (!event.target.closest("#wallet-menu")) menu.hidden = true; });
  menu.addEventListener("click", (event) => {
    if (event.target.closest("[data-disconnect]")) { lock("disconnect"); setWallet(null); menu.hidden = true; }
    else if (event.target.closest("[data-lock]")) { lock(); menu.hidden = true; }
    else if (event.target.closest("[data-unlock]")) { menu.hidden = true; passkeyFlow("signin"); }
    else if (event.target.closest("a")) menu.hidden = true;
  });
  onSession(() => { paintWalletButton(); document.dispatchEvent(new CustomEvent("session", { detail: session() })); });
  // A page that needs the keys (the ticket, a Close button) asks for the passkey this way.
  document.addEventListener("desk:unlock", () => { if (wallet?.via === "passkey" || !wallet) { if (!wallet) open(); passkeyFlow("signin"); } });
  if (new URLSearchParams(location.search).get("signin")) setTimeout(open, 300);
  // Signed in before on this browser: the keys come back with no prompt.
  if (wallet?.via === "passkey" && !isUnlocked()) restoreSession(wallet.address);

  /// The passkey ceremony, then the keys into memory, then the account on screen. A browser
  /// that will not use Desk's passkey from this origin is sent to the relying party's own.
  async function passkeyFlow(kind) {
    if (!passkeysAvailable()) { note.textContent = "This browser has no passkeys. Use Desk on your iPhone, or Safari and Chrome on a Mac."; return; }
    note.textContent = kind === "create" ? "Creating your passkey…" : "Waiting for your passkey…";
    try {
      const { prf } = kind === "create" ? await createPasskey("Desk") : await signInWithPasskey();
      const current = unlockWithPRF(prf);
      // The Solana address (where bets and Solana trades live) is public; it's kept so pages can
      // read them without the passkey. Its key is wiped at once.
      const solanaKey = deriveSolanaKey(prf);
      const solana = solanaKey.address;
      linkSolana(current, solanaKey);
      solanaKey.seed.fill(0);
      prf.fill(0);
      // Unlocking the account already on screen stays on the page; a new account lands on its portfolio.
      if (wallet?.address?.toLowerCase() === current.address.toLowerCase()) { setWallet({ ...wallet, via: "passkey", solana, at: Date.now() }); close(); }
      else adopt(current.address, "passkey", solana, { stay: true });
      toast({ title: kind === "create" ? "Your account is open" : "Signed in", sub: `${short(current.address)} · you stay signed in here until you lock or sign out` });
    } catch (error) {
      if (error instanceof PasskeyError && error.code === "origin") {
        note.innerHTML = `This browser only uses Desk's passkey on its home address. <a href="${RP_ORIGIN}${location.pathname}?signin=1" style="text-decoration:underline">Continue there</a>.`;
        sheet.hidden = false;
        return;
      }
      note.textContent = error instanceof PasskeyError ? error.message : "The passkey step didn't finish.";
      sheet.hidden = false;
    }
  }
  /// Once per Solana address: both keys sign, so the account's Desk name shows on its Solana
  /// address too. Signed while the seed is still here; the post goes on in the background.
  function linkSolana(current, solanaKey) {
    const evm = current.address.toLowerCase(), solana = solanaKey.address, stored = `desk.link.${solana}`;
    try { if (localStorage.getItem(stored) === evm) return; } catch { return; }
    const timestamp = Date.now();
    const message = `Desk link\n${evm}\n${solana}\n${timestamp}`;
    const solanaSignature = btoa(String.fromCharCode(...solanaKey.sign(new TextEncoder().encode(message))));
    current.wallet.account.signMessage({ message })
      .then((signature) => fetch("/api/traders?view=link", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: evm, solana, timestamp, signature, solanaSignature }) }))
      .then((response) => { if (response.ok) localStorage.setItem(stored, evm); })
      .catch(() => {});
  }
  document.addEventListener("click", (event) => { if (!sheet.hidden && !event.target.closest("#connect-sheet, #connect")) close(); });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !sheet.hidden) close(); });

  // Signing in with the passkey leaves you on the page you were about to trade on.
  const adopt = (address, via, solana = null, { stay = false } = {}) => {
    setWallet({ address, via, ...(solana ? { solana } : {}), at: Date.now() });
    close();
    if (!stay) navigate("/app/portfolio");
  };

  sheet.addEventListener("click", async (event) => {
    const row = event.target.closest("[data-connect]");
    if (!row) return;
    if (row.dataset.connect === "passkey") { await passkeyFlow("signin"); return; }
    if (row.dataset.connect === "create") {
      if (passkeysAvailable()) { await passkeyFlow("create"); return; }
      close();
      handoff({ title: "Create your account in Desk", sub: "Your account is a passkey. Scan to get Desk and make it there." });
      return;
    }
    if (row.dataset.connect === "desk") {
      close();
      handoff({ title: "Desk on iPhone", sub: "The same passkey signs in here and in the app. Scan to get Desk." });
      return;
    }
    if (row.dataset.connect === "watch") {
      const form = $("#watch-form");
      form.hidden = !form.hidden;
      row.setAttribute("aria-expanded", String(!form.hidden));
      if (!form.hidden) $("#watch-input").focus();
      return;
    }
    if (!window.ethereum) { note.textContent = "No browser wallet found on this device."; return; }
    try {
      const accounts = await window.ethereum.request({ method: "eth_requestAccounts" });
      const address = String(accounts?.[0] ?? "");
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) { note.textContent = "The wallet gave no address."; return; }
      adopt(address, "browser");
    } catch (error) {
      note.textContent = error?.code === 4001 ? "Request dismissed." : "The wallet did not answer.";
    }
  });

  $("#watch-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const q = $("#watch-input").value.trim();
    if (!q) return;
    if (/^0x[0-9a-fA-F]{40}$/.test(q) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(q)) return adopt(q, "watch");
    note.textContent = "Looking up…";
    try {
      const out = await api(`/api/traders?view=lookup&q=${encodeURIComponent(q)}`, { ttl: 60_000 });
      if (out?.address) return adopt(out.address, "watch");
      note.textContent = "No wallet by that name.";
    } catch { note.textContent = "No wallet by that name."; }
  });

  window.ethereum?.on?.("accountsChanged", (accounts) => {
    if (wallet?.via !== "browser") return;
    const address = String(accounts?.[0] ?? "");
    if (/^0x[0-9a-fA-F]{40}$/.test(address)) setWallet({ ...wallet, address }); else setWallet(null);
  });

  paintWalletButton();
}

// `asset` routes are things to trade: the last one opened is where /app lands next time.
const ROUTES = [
  { pattern: /^\/(app\/?)?$/, view: "home", section: "perps", params: () => ({}) },
  { pattern: /^\/app\/markets\/?$/, view: "home", section: "perps", params: () => ({}) },
  { pattern: /^\/app\/trade\/([A-Za-z0-9]{1,12})\/?$/, view: "trade", section: "perps", asset: "perps", params: (m) => ({ market: m[1].toUpperCase() }) },
  { pattern: /^\/app\/traders\/?$/, view: "traders", section: "traders", params: () => ({}) },
  { pattern: /^\/app\/predict\/?$/, view: "predictions", section: "predict", params: () => ({}) },
  { pattern: /^\/app\/predict\/([A-Za-z0-9_-]{1,64})\/?$/, view: "event", section: "predict", asset: "predict", params: (m) => ({ id: m[1] }) },
  { pattern: /^\/app\/updown\/?$/, view: "predict", section: "predict", asset: "predict", params: () => ({}) },
  { pattern: /^\/app\/perps\/?$/, view: "home", section: "perps", params: () => ({ kind: "perps" }) },
  { pattern: /^\/app\/perps\/([A-Za-z]{2,6})\/?$/, view: "perps", section: "perps", asset: "perps", params: (m) => ({ market: m[1].toUpperCase() }) },
  { pattern: /^\/app\/phoenix\/([A-Za-z0-9]{1,12})\/?$/, view: "phoenix", section: "perps", asset: "perps", params: (m) => ({ market: m[1].toUpperCase() }) },
  { pattern: /^\/app\/spot\/?$/, view: "home", section: "spot", params: () => ({ kind: "spot" }) },
  { pattern: /^\/app\/portfolio\/?$/, view: "wallet", section: "portfolio", params: () => ({}) },
  { pattern: /^\/app\/wallet\/([A-Za-z0-9]{20,64})\/?$/, view: "wallet", section: "portfolio", params: (m) => ({ address: m[1] }) },
  { pattern: /^\/app\/token\/(\d{1,10})\/([A-Za-z0-9]{20,64})\/?$/, view: "token", section: "spot", asset: "spot", params: (m) => ({ chainIndex: m[1], address: m[2] }) },
  { pattern: /^\/app\/messages\/?$/, view: "messages", section: "messages", params: () => ({}) },
  { pattern: /^\/app\/messages\/(0x[0-9a-fA-F]{40})\/?$/, view: "messages", section: "messages", params: (m) => ({ address: m[1] }) },
  { pattern: /^\/app\/docs\/?$/, view: "docs", section: "docs", params: () => ({}) },
  { pattern: /^\/app\/position\/([A-Za-z0-9]{20,64})\/([a-z0-9]{1,16})\/([A-Za-z0-9:]{1,64})\/?$/, view: "position", section: "traders", params: (m) => ({ address: m[1], venue: m[2], asset: m[3] }) },
  // trydesk.trade/@frank: the link on a share card's QR. Resolved to the wallet page.
  { pattern: /^\/@([A-Za-z][A-Za-z0-9_]{2,19})\/?$/, view: "tag", section: "portfolio", params: (m) => ({ tag: m[1].toLowerCase() }) },
];

/// Where each section opens when nothing of its kind was opened before.
const FIRST = { perps: "/app/perps/BTC", predict: "/app/predict", spot: "/app/token/501/JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" };

const LAST_KEY = "desk.web.last";
/// The pages built as a trading page (chart, table, ticket), which fill the window.
const TERMINALS = new Set(["perps", "phoenix", "token", "predict", "trade", "event"]);
let unmount = null;
let mountToken = 0;

/// Mounts the page on screen again, reading everything anew: for a page whose numbers just
/// changed because of something done on it.
export function refreshView() {
  cache.clear();
  render();
}

export function navigate(path, { replace = false } = {}) {
  if (path === location.pathname + location.search) return;
  history[replace ? "replaceState" : "pushState"]({}, "", path);
  render();
}

async function render() {
  const path = location.pathname;
  const route = ROUTES.find((r) => r.pattern.test(path));
  if (!route) return navigate("/app", { replace: true });
  const params = { ...route.params(path.match(route.pattern)), query: Object.fromEntries(new URLSearchParams(location.search)) };
  if (route.view === "home") {
    // The terminal opens on what was traded last: in that section, or anywhere.
    const kind = params.kind ?? null;
    let last = null;
    try { last = localStorage.getItem(kind ? `${LAST_KEY}.${kind}` : LAST_KEY); } catch {}
    const known = last && last !== path && ROUTES.some((r) => r.asset && (!kind || r.asset === kind) && r.pattern.test(last.split("?")[0]));
    history.replaceState({}, "", known ? last : FIRST[kind ?? "perps"]);
    return render();
  }
  if (route.asset) { try { localStorage.setItem(LAST_KEY, path + location.search); localStorage.setItem(`${LAST_KEY}.${route.asset}`, path + location.search); } catch {} }
  // ?person=0x… opens that trader's drawer over the page, so a trader can be linked to.
  if (/^0x[0-9a-fA-F]{40}$/.test(params.query.person ?? "")) openPerson(params.query.person);
  const token = ++mountToken;
  if (unmount) { try { unmount(); } catch {} unmount = null; }
  for (const link of $$("#top-nav a")) {
    if (link.dataset.section === route.section) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
  }
  const view = $("#view");
  // A trading page fills the window and scrolls inside its panels; any other page scrolls whole.
  view.dataset.kind = TERMINALS.has(route.view) ? "terminal" : "page";
  document.dispatchEvent(new CustomEvent("route", { detail: { path, view: route.view } }));
  view.scrollTop = 0;
  window.scrollTo(0, 0);
  if (route.view === "tag") {
    view.innerHTML = `<div class="empty">Finding @${esc(params.tag)}…</div>`;
    try {
      const found = await api(`/api/traders?view=lookup&q=${encodeURIComponent("@" + params.tag)}`, { ttl: 60_000 });
      if (token !== mountToken) return;
      if (found?.address && found.chain !== "solana") return navigate(`/app/wallet/${found.address}`, { replace: true });
    } catch {}
    if (token !== mountToken) return;
    view.innerHTML = `<div class="empty">Nobody on Desk answers to @${esc(params.tag)}.<br><span class="faint">Tags are claimed in the Desk app.</span></div>`;
    return;
  }
  try {
    const module = await import(`/app/views/${route.view}.js`);
    if (token !== mountToken) return;
    // Each mount gets its own node. A view that finishes mounting after the next one began
    // paints into a node that has already left the page, and is torn down at once.
    const host = document.createElement("div");
    host.className = "view-host";
    view.replaceChildren(host);
    const stop = (await module.default(host, params)) ?? null;
    if (token !== mountToken) { try { stop?.(); } catch {} return; }
    unmount = stop;
  } catch (error) {
    if (token !== mountToken) return;
    view.innerHTML = `<div class="empty">This page could not load.<br><span class="faint">${esc(error.message)}</span></div>`;
  }
}

// The candle colours: a small panel under the chart's colour button, with the presets and a
// pair of pickers for any other colours.
function openCandleColors(button) {
  const open = $("#cpop");
  const wasOpen = Boolean(open) && button.getAttribute("aria-expanded") === "true";
  if (open) open.remove();
  $$("[data-candle-colors]").forEach((b) => b.setAttribute("aria-expanded", "false"));
  if (wasOpen) return;
  const box = button.getBoundingClientRect();
  const pop = document.createElement("div");
  pop.id = "cpop"; pop.className = "cpop";
  pop.setAttribute("role", "dialog"); pop.setAttribute("aria-label", "Candle colours");
  const paint = () => {
    const custom = !CANDLE_PRESETS.some(([, , up, down]) => up === CANDLE_UP && down === CANDLE_DOWN);
    pop.innerHTML = `<div class="cpop-title">Candle colours</div>
      ${CANDLE_PRESETS.map(([id, name, up, down]) => `<button type="button" class="cpop-row" data-preset="${id}" aria-pressed="${up === CANDLE_UP && down === CANDLE_DOWN}">
        <span class="cpop-sw"><i style="background:${up}"></i><i style="background:${down}"></i></span>${esc(name)}<svg class="cpop-on"><use href="#i-check"/></svg></button>`).join("")}
      <div class="cpop-custom${custom ? " on" : ""}"><span>Your own</span>
        <label>Up <input type="color" data-pick-up value="${CANDLE_UP}"></label>
        <label>Down <input type="color" data-pick-down value="${CANDLE_DOWN}"></label></div>`;
  };
  paint();
  document.body.append(pop);
  const width = 240;
  pop.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, box.right - width))}px`;
  pop.style.top = `${box.bottom + 6}px`;
  button.setAttribute("aria-expanded", "true");
  const apply = (up, down) => {
    setCandleColors(up, down);
    for (const b of $$("[data-candle-colors]")) b.innerHTML = `<i style="background:${up}"></i><i style="background:${down}"></i>`;
  };
  pop.addEventListener("click", (event) => {
    const preset = event.target.closest("[data-preset]");
    if (!preset) return;
    const [, , up, down] = CANDLE_PRESETS.find(([id]) => id === preset.dataset.preset);
    apply(up, down); paint();
  });
  pop.addEventListener("input", () => apply($("[data-pick-up]", pop).value, $("[data-pick-down]", pop).value));
  pop.addEventListener("change", paint);
  const close = () => { pop.remove(); button.setAttribute("aria-expanded", "false"); document.removeEventListener("pointerdown", away); };
  const away = (event) => { if (!pop.contains(event.target) && !event.target.closest("[data-candle-colors]")) close(); };
  setTimeout(() => document.addEventListener("pointerdown", away), 0);
  document.addEventListener("route", close, { once: true });
}
document.addEventListener("click", (event) => {
  const colors = event.target.closest("[data-candle-colors]");
  if (colors) { event.preventDefault(); openCandleColors(colors); }
});

document.addEventListener("click", (event) => {
  const who = event.target.closest("a.person[data-person]");
  if (who && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.button === 0) {
    event.preventDefault();
    openPerson(who.dataset.person);
    return;
  }
  const link = event.target.closest("a[data-link]");
  if (!link || event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
  const url = new URL(link.href, location.origin);
  if (url.origin !== location.origin) return;
  event.preventDefault();
  navigate(url.pathname + url.search);
});
window.addEventListener("popstate", render);

let marketsNow = [];
let headNow = null;
export const markets = () => marketsNow;
export const head = () => headNow;

/// The markets that carry an order book, read for every page that lists or trades them.
function startMarkets() {
  poll(async () => {
    const out = await api("/api/v1/markets");
    marketsNow = out.markets ?? [];
    headNow = out.head ?? headNow;
    document.dispatchEvent(new CustomEvent("markets", { detail: marketsNow }));
  }, 10_000);
  poll(async () => {
    if (!marketsNow.length) return;
    const out = await api("/api/v1/markets/marks");
    const marks = out?.marks ?? {};
    for (const m of marketsNow) {
      const mark = marks[m.name];
      if (mark == null || mark === m.mark) continue;
      m.mark = mark;
      m.change = m.prev > 0 ? (mark - m.prev) / m.prev : m.change;
    }
    document.dispatchEvent(new CustomEvent("marks", { detail: { marks, at: out?.at ?? Date.now() } }));
  }, 2_000);
}

/// The strip along the bottom: the majors' prices and whether prices are arriving.
function startStatus() {
  const host = $("#st-prices");
  const last = {};
  const money = (n) => `$${fmtPrice(n, n >= 1000 ? 2 : n >= 1 ? 2 : 4)}`;
  const paint = () => {
    const rows = perpMarkets();
    if (!rows.length) return;
    if (!host.childElementCount) {
      host.innerHTML = MAJORS.map((symbol) => `<a href="/app/perps/${symbol}" data-link data-st="${symbol}">${logo(MARKET_LOGOS[symbol], symbol, 16)}<b class="num" data-price>—</b><small class="num" data-change></small></a>`).join("");
    }
    for (const symbol of MAJORS) {
      const el = $(`[data-st="${symbol}"]`, host);
      const now = perpPrice(symbol);
      if (!el || !now) continue;
      tick($("[data-price]", el), money(now), last[symbol] ? Math.sign(now - last[symbol]) : 0);
      last[symbol] = now;
      const change = perpMarket(symbol)?.change;
      const small = $("[data-change]", el);
      const text = change == null ? "" : `${change >= 0 ? "▲" : "▼"} ${Math.abs(change).toFixed(2)}%`;
      if (small.textContent !== text) { small.textContent = text; small.className = `num ${dirClass(change)}`; }
    }
  };
  onLive(paint);
  let heard = Date.now();
  onLive(() => { heard = Date.now(); });
  setInterval(() => {
    const quiet = Date.now() - heard > 15_000 || !navigator.onLine;
    $("#st-dot").className = quiet ? "dot amber" : "dot";
    $("#st-state").textContent = quiet ? "Reconnecting…" : "Live";
  }, 3_000);
}

function startSearch() {
  const overlay = $("#search");
  const input = $("#search-input");
  const body = $("#search-body");
  let seq = 0;
  let selected = 0;
  let rows = [];

  const open = () => { overlay.hidden = false; input.value = ""; body.innerHTML = hint(); rows = []; setTimeout(() => input.focus(), 0); };
  const close = () => { overlay.hidden = true; };
  const hint = () => `<div class="search-section">Try</div>${["BTC", "SOL", "PEPE", "vitalik.eth"].map((q) => `<div class="search-row" data-q="${q}"><span class="logo logo-28"><span>${q[0]}</span></span><div class="name"><b>${q}</b></div></div>`).join("")}`;

  $("#search-open").addEventListener("click", open);
  overlay.addEventListener("click", (event) => { if (event.target === overlay) close(); });
  document.addEventListener("keydown", (event) => {
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName ?? "");
    if (event.key === "/" && !typing && overlay.hidden) { event.preventDefault(); open(); }
    else if (event.key === "Escape" && !overlay.hidden) close();
    else if (event.key === "Escape" && !$("#handoff").hidden) $("#handoff").hidden = true;
    else if (!overlay.hidden && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      selected = Math.max(0, Math.min(rows.length - 1, selected + (event.key === "ArrowDown" ? 1 : -1)));
      paintSelection();
    } else if (!overlay.hidden && event.key === "Enter") {
      const row = $$(".search-row", body)[selected];
      if (row) row.click();
    }
  });
  const paintSelection = () => $$(".search-row", body).forEach((el, i) => el.setAttribute("aria-selected", String(i === selected)));

  body.addEventListener("click", (event) => {
    const row = event.target.closest(".search-row");
    if (!row) return;
    if (row.dataset.q) { input.value = row.dataset.q; input.dispatchEvent(new Event("input")); return; }
    if (row.dataset.href) {
      close();
      const who = row.dataset.href.match(/^\/app\/wallet\/(0x[0-9a-fA-F]{40})$/);
      if (who) openPerson(who[1]); else navigate(row.dataset.href);
    }
  });

  let timer = null;
  input.addEventListener("input", () => {
    clearTimeout(timer);
    const q = input.value.trim();
    if (!q) { body.innerHTML = hint(); rows = []; return; }
    timer = setTimeout(() => lookup(q), 180);
  });

  async function lookup(q) {
    const mine = ++seq;
    const wantsPerson = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|@[\w.-]+|[\w-]+\.(nad|eth))$/i.test(q);
    body.innerHTML = `<div class="skel-row"><div class="skel"></div><div class="skel"></div><div class="skel"></div><div class="skel"></div></div><div class="skel-row"><div class="skel"></div><div class="skel"></div><div class="skel"></div><div class="skel"></div></div>`;
    const [tokens, people, all] = await Promise.all([
      api(`/api/token-discovery?q=${encodeURIComponent(q)}`, { ttl: 30_000 }).then((out) => out.tokens ?? []).catch(() => []),
      wantsPerson ? api(`/api/traders?view=lookup&q=${encodeURIComponent(q)}`, { ttl: 60_000 }).catch(() => null) : Promise.resolve(null),
      api("/api/market-snapshot?view=perps-all", { ttl: 30_000 }).then((out) => out.markets ?? []).catch(() => []),
    ]);
    if (mine !== seq) return;
    const starts = (name) => name.toLowerCase().startsWith(q.toLowerCase());
    const majors = perpMarkets().filter((m) => starts(m.symbol) || starts(m.name ?? "")).map((m) => ({ name: m.symbol, href: `/app/perps/${m.symbol}`, leverage: 50, price: `$${fmtPrice(perpPrice(m.symbol) ?? m.price, 2)}`, change: m.change / 100 }));
    const venueHref = (m) => { const v = m.venueSymbol ?? m.symbol; return m.venue === "jupiter" ? `/app/perps/${v}` : m.venue === "phoenix" ? `/app/phoenix/${v}` : `/app/trade/${v}`; };
    const perps = all.length
      ? all.filter((m) => starts(m.symbol) || starts(m.name ?? "")).slice(0, 8).map((m) => ({ name: m.symbol, logo: m.logo, href: venueHref(m), leverage: m.maxLeverage, price: `$${fmtPrice(m.venue === "jupiter" ? perpPrice(m.symbol) ?? m.price : m.price, m.price >= 100 ? 2 : 4)}`, change: (m.change ?? 0) / 100 }))
      : [...majors, ...marketsNow.filter((m) => starts(m.name) && !majors.some((x) => x.name === m.name)).map((m) => ({ name: m.name, href: `/app/trade/${m.name}`, leverage: m.maxLeverage, price: `$${fmtPrice(m.mark, m.priceDecimals)}`, change: m.change }))];
    let html = "";
    rows = [];
    if (people?.address) {
      const id = people.identity ?? {};
      html += `<div class="search-section">People</div><div class="search-row" data-href="/app/wallet/${esc(people.address)}">
        ${id.avatar ? `<span class="logo logo-28"><img src="${esc(id.avatar)}" alt="" referrerpolicy="no-referrer" data-fallback></span>` : `<span class="logo logo-28" style="background:linear-gradient(135deg,var(--brand-deep),#221a55)"></span>`}
        <div class="name"><b>${esc(id.name ?? short(people.address))}</b><span>${esc(short(people.address))} · via ${esc(SOURCE_LABEL[people.via] ?? people.via ?? "address")}</span></div>
        <div class="right"><small class="muted">Wallet</small></div></div>`;
      rows.push(1);
    }
    if (perps.length) {
      html += `<div class="search-section">Perps</div>` + perps.map((m) => { rows.push(1); return `<div class="search-row" data-href="${esc(m.href)}">
        ${logo(MARKET_LOGOS[m.name] ?? m.logo, m.name, 28)}<div class="name"><b>${esc(m.name)}</b><span>Long or short, up to ${Math.round(m.leverage)}×</span></div>
        <div class="right"><b class="num">${m.price}</b><small class="num ${dirClass(m.change)}">${fmtPct(m.change)}</small></div></div>`; }).join("");
    }
    if (tokens.length) {
      html += `<div class="search-section">Tokens</div>` + tokens.slice(0, 12).map((t) => { rows.push(1); return `<div class="search-row" data-href="/app/token/${esc(t.chainIndex)}/${esc(t.contract)}">
        ${logo(t.logoURL, t.symbol, 28)}<div class="name"><b>${esc(t.symbol)} <span class="muted" style="font-weight:500">${esc(t.name)}</span></b><span>${t.marketCap > 0 ? `${fmtUsd(t.marketCap, { compact: true })} market cap` : esc(short(t.contract))}</span></div>
        <div class="right"><b class="num">${fmtUsd(t.price)}</b><small class="num ${dirClass(t.change)}">${fmtPct(t.change == null ? null : t.change / 100)}</small></div></div>`; }).join("");
    }
    body.innerHTML = html || `<div class="empty">Nothing by that name.</div>`;
    selected = 0;
    paintSelection();
  }
}

startWallet();
$("#handoff").addEventListener("click", (event) => { if (event.target === $("#handoff") || event.target.closest("[data-close]")) $("#handoff").hidden = true; });
startLive();
startMarkets();
startStatus();
startBalances();
startSearch();
// A trader in a drawer over the current page: who they are, what they have open on Jupiter
// and Phoenix, and what they closed. The page underneath does not move; the full page is one tap away.

const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
let personAddress = null;
let personTab = "positions";
let personData = { positions: null, history: null, list: null, token: 0 };
let personBar = null;

/// `tab` "followers" or "following" opens on that list of a Desk user.
export function openPerson(address, { tab = "positions" } = {}) {
  const evm = /^0x[0-9a-fA-F]{40}$/.test(address ?? "");
  if (!evm && !SOLANA_ADDRESS.test(address ?? "")) return;
  personAddress = address;
  personTab = "positions";
  personData = { positions: null, history: null, list: null, token: personData.token + 1 };
  const token = personData.token;
  const mine = () => personData.token === token;
  $("#person").hidden = false;
  $("#person-full").setAttribute("href", `/app/wallet/${address}`);
  $$("#person-tabs [data-ptab]").forEach((b) => b.setAttribute("aria-selected", String(b.dataset.ptab === personTab)));
  personBar?.destroy();
  personBar = null;
  personBar = socialBar($("#person-social"), address, { onList: showPersonList, onChange: paintPersonFollow });
  if (evm && (tab === "followers" || tab === "following")) showPersonList(tab);
  paintPersonHead();
  paintPersonBody();
  const id = knownIdentity(address);
  if (!id) identity(address).then(() => { if (mine()) paintPersonHead(); });
  // Desk's perps are on Solana; an Ethereum-style address has none to show.
  if (evm) {
    personData.positions = [];
    personData.history = { trades: [] };
    paintPersonHead(); paintPersonBody();
    return;
  }
  const owner = encodeURIComponent(address);
  Promise.all([
    api(`/api/market-snapshot?view=perps&owner=${owner}`, { ttl: 10_000 }).catch(() => null),
    api(`/api/market-snapshot?view=phx-account&owner=${owner}`, { ttl: 10_000 }).catch(() => null),
  ]).then(([jupiter, phoenix]) => {
    if (!mine()) return;
    if (!jupiter && !phoenix) { personData.positions = { failed: true }; paintPersonBody(); return; }
    personData.positions = [
      ...(jupiter?.positions ?? []).map((p) => ({ symbol: p.market, logo: MARKET_LOGOS[p.market], venue: "Jupiter", href: `/app/position/${personAddress}/jupiter/${p.market}?side=${p.side}`, side: p.side, leverage: p.leverage, value: p.value, pnl: p.pnl, pnlPercent: p.pnlPercent, entry: p.entry, liquidation: p.liquidation })),
      ...(phoenix?.positions ?? []).filter((p) => p.isolated).map((p) => ({ symbol: p.symbol, logo: p.logo ?? MARKET_LOGOS[p.symbol], venue: "Phoenix", href: `/app/position/${personAddress}/phoenix/${encodeURIComponent(p.symbol)}?side=${p.side}`, side: p.side, leverage: p.leverage, value: p.value, pnl: p.pnl, pnlPercent: p.pnlPercent, entry: p.entry, liquidation: p.liquidation })),
    ];
    paintPersonHead(); paintPersonBody();
  });
  api(`/api/market-snapshot?view=perp-trader&owner=${owner}`, { ttl: 60_000 })
    .then((out) => {
      if (!mine()) return;
      const trades = (out?.trades ?? []).filter((t) => t.pnl != null && /decrease|close|liquidat/i.test(t.action));
      personData.history = { trades, winRate: out?.month?.winRate ?? null, month: out?.month ?? null };
      paintPersonHead(); if (personTab === "closed") paintPersonBody();
    })
    .catch(() => { if (mine()) { personData.history = { trades: [], failed: true }; if (personTab === "closed") paintPersonBody(); } });
}

export function closePerson() {
  $("#person").hidden = true;
  personAddress = null;
  personBar?.destroy();
  personBar = null;
}

function showPersonList(which) {
  if (!personAddress) return;
  const address = personAddress;
  const token = personData.token;
  personTab = which;
  personData.list = null;
  $$("#person-tabs [data-ptab]").forEach((b) => b.setAttribute("aria-selected", "false"));
  paintPersonBody();
  socialList(address, which)
    .then((rows) => { personData.list = { rows }; })
    .catch(() => { personData.list = { failed: true }; })
    .finally(() => { if (personData.token === token && personTab === which) paintPersonBody(); });
}

function paintPersonHead() {
  if (!personAddress) return;
  const id = knownIdentity(personAddress);
  const open = Array.isArray(personData.positions) ? personData.positions : null;
  $("#person-title").innerHTML = person(personAddress, id, { size: 44, via: true, link: false });
  const value = open ? open.reduce((sum, p) => sum + Math.max(0, Number(p.value) || 0), 0) : null;
  const pnl = open ? open.reduce((sum, p) => sum + (Number(p.pnl) || 0), 0) : null;
  const winRate = personData.history?.winRate;
  $("#person-stats").innerHTML = `
    <div class="person-stat"><span>Open value</span><b class="num">${value == null ? "—" : fmtUsd(value, { compact: true })}</b></div>
    <div class="person-stat"><span>Open PnL</span><b class="num ${pnl == null ? "muted" : dirClass(pnl)}">${pnl == null ? "—" : fmtUsd(pnl, { sign: true, compact: true })}</b></div>
    <div class="person-stat"><span>Win rate</span><b class="num">${winRate == null ? "—" : fmtPct(winRate, { sign: false, digits: 0 })}</b></div>`;
  paintPersonFollow();
}

function paintPersonFollow() {
  const button = $("#person-follow");
  if (!button || !personAddress) return;
  button.hidden = isMe(personAddress);
  // A Desk user is followed on Desk itself; any other wallet is followed for alerts here.
  const on = personBar?.desk() ? personBar.following() : isFollowing(personAddress);
  button.textContent = on ? "Following" : "Follow";
  button.classList.toggle("btn-primary", !on);
  button.classList.toggle("btn-line", on);
}
document.addEventListener("follows", () => { if (personAddress) paintPersonFollow(); });

function paintPersonBody() {
  const body = $("#person-body");
  if (!personAddress) return;
  const price = (n) => (n == null ? "—" : `$${fmtPrice(Number(n), Number(n) >= 1 ? 2 : 4)}`);
  if (personTab === "followers" || personTab === "following") {
    const list = personData.list;
    const head = `<div class="al-h" style="padding-top:6px">${personTab === "followers" ? "Followers" : "Following"}</div>`;
    if (!list) { body.innerHTML = head + `<div class="skel-row"><div class="skel"></div><div class="skel"></div></div>`.repeat(3); return; }
    if (list.failed) { body.innerHTML = head + `<div class="empty">This list could not be read right now.</div>`; return; }
    if (!list.rows.length) { body.innerHTML = head + `<div class="empty">${personTab === "followers" ? "No followers yet." : "Not following anyone on Desk yet."}</div>`; return; }
    body.innerHTML = head + list.rows.map((row) => {
      const id = row.name || row.tag ? { name: row.name ?? `@${row.tag}`, avatar: row.avatar } : knownIdentity(row.address);
      const button = isMe(row.address) ? "" : `<button class="btn btn-xs ${row.viewerFollows ? "btn-line" : "btn-primary"}" type="button" data-soc-follow="${esc(row.address)}">${row.viewerFollows ? "Following" : "Follow"}</button>`;
      return `<div class="al-row">${person(row.address, id ?? undefined, { size: 28, via: false })}${button}</div>`;
    }).join("");
    $$("[data-person]", body).forEach((el) => { el.dataset.via = "off"; });
    hydratePeople(body);
    return;
  }
  if (personTab === "positions") {
    const open = personData.positions;
    if (!open) { body.innerHTML = `<div class="skel-row"><div class="skel"></div><div class="skel"></div></div><div class="skel-row"><div class="skel"></div><div class="skel"></div></div>`; return; }
    if (open.failed) { body.innerHTML = `<div class="empty">Positions could not be read right now.</div>`; return; }
    if (!open.length) { body.innerHTML = `<div class="empty">No open positions.</div>`; return; }
    body.innerHTML = [...open].sort((a, b) => (Number(b.value) || 0) - (Number(a.value) || 0)).map((p) => {
      const pnl = Number(p.pnl) || 0;
      return `<a class="person-row" href="${esc(p.href)}" data-link>
        <span class="mkt">${logo(p.logo, p.symbol, 18)}${p.side === "long" ? "Long" : "Short"} ${esc(p.symbol)}${p.leverage ? ` · ${Math.round(p.leverage)}×` : ""}</span>
        <b class="num ${dirClass(pnl)}">${fmtUsd(pnl, { sign: true })}</b>
        <span class="meta"><span>Liq. ${price(p.liquidation)} · ${p.venue}</span><span>${fmtUsd(p.value, { compact: true })}</span><span>entry ${price(p.entry)}</span>${p.pnlPercent == null ? "" : `<span class="${dirClass(pnl)}">${fmtPct(p.pnlPercent / 100)}</span>`}</span>
      </a>`;
    }).join("");
    return;
  }
  const h = personData.history;
  if (!h) { body.innerHTML = `<div class="skel-row"><div class="skel"></div><div class="skel"></div></div>`; return; }
  if (h.failed) { body.innerHTML = `<div class="empty">Closed trades could not be read right now.</div>`; return; }
  const trades = h.trades.slice(0, 20);
  if (!trades.length) { body.innerHTML = `<div class="empty">No closed trades on record.</div>`; return; }
  const m = h.month;
  const line = m?.closes ? `<div class="meta" style="padding:6px 0 10px;font-size:11px;color:var(--muted)">30 days · ${m.closes} closed · realised <b class="${dirClass(m.pnl)}">${fmtUsd(m.pnl, { sign: true, compact: true })}</b></div>` : "";
  body.innerHTML = line + trades.map((x) => {
    const pnl = Number(x.pnl);
    return `<a class="person-row" href="/app/position/${esc(personAddress)}/jupiter/${esc(x.market)}?side=${esc(x.side)}${x.at ? `&closed=${Number(x.at) * 1000}` : ""}" data-link>
      <span class="mkt">${logo(MARKET_LOGOS[x.market], x.market, 18)}${esc(x.market)} <span class="side-chip ${x.side}">${x.side}</span></span>
      <b class="num ${dirClass(pnl)}">${fmtUsd(pnl, { sign: true })}</b>
      <span class="meta"><span>${fmtUsd(x.size, { compact: true })} at ${price(x.price)}</span>${x.at ? `<span>${ago(x.at * 1000)}</span>` : ""}${/liquidat/i.test(x.action) ? `<span class="down">liquidated</span>` : ""}</span>
    </a>`;
  }).join("");
}

function startPerson() {
  const overlay = $("#person");
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay || event.target.closest("[data-close]")) { closePerson(); return; }
    const tab = event.target.closest("[data-ptab]");
    if (tab) {
      personTab = tab.dataset.ptab;
      $$("#person-tabs [data-ptab]").forEach((b) => b.setAttribute("aria-selected", String(b === tab)));
      paintPersonBody();
      return;
    }
    if (event.target.closest("#person-follow")) {
      if (personBar?.desk()) personBar.follow(knownIdentity(personAddress)?.name ?? null).then(paintPersonFollow);
      else toggleFollow(personAddress, knownIdentity(personAddress)?.name ?? null);
      paintPersonFollow();
      return;
    }
    // Message went to the conversation (the bar navigates first); the drawer leaves with it.
    if (event.target.closest("[data-soc-message]") && location.pathname.startsWith("/app/messages/")) { closePerson(); return; }
    const follow = event.target.closest("[data-soc-follow]");
    if (follow) {
      const row = personData.list?.rows?.find((r) => r.address === follow.dataset.socFollow);
      if (!row) return;
      follow.disabled = true;
      followDeskUser(row.address, !row.viewerFollows, row.name ?? null).then((problem) => {
        if (problem) toast({ title: "That didn't go through", sub: problem });
        else row.viewerFollows = !row.viewerFollows;
        paintPersonBody();
      });
      return;
    }
    // A link inside the drawer (a market, the full page) navigates; the drawer leaves first.
    if (event.target.closest("a[data-link]")) closePerson();
  });
  document.addEventListener("keydown", (event) => { if (event.key === "Escape" && !overlay.hidden) closePerson(); });
}
startPerson();
startFollows();
startUnread();
// The first paint comes last: a ?person= link opens the drawer, whose state is declared above.
render();
