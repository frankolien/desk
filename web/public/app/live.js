 import { api, poll } from "./app.js";

// Live prices for the majors' perps, shared by the markets panel, the status bar and the
// perps page. Jupiter's own price is read every few seconds; between reads it moves with
// Hyperliquid's mid, scaled by the ratio the two had at the last read, so the number shown
// is Jupiter's and it ticks.

export const MAJORS = ["BTC", "ETH", "SOL"];
const HL_INFO = "https://api.hyperliquid.xyz/info";
const HL_WS = "wss://api.hyperliquid.xyz/ws";

const state = { markets: [], maxLeverage: 50, minimum: 10, mids: {}, all: {}, ratio: {}, listeners: new Set(), socket: null, heard: 0, started: false, queued: false };

export const perpMarkets = () => state.markets;
export const perpLimits = () => ({ maxLeverage: state.maxLeverage, minimum: state.minimum });
export const perpMarket = (symbol) => state.markets.find((m) => m.symbol === symbol) ?? null;

export function perpPrice(symbol) {
  const mid = state.mids[symbol], ratio = state.ratio[symbol];
  return mid && ratio ? mid * ratio : perpMarket(symbol)?.price ?? null;
}

/// Hyperliquid's price is `ratio` away from Jupiter's; candles drawn from Hyperliquid are
/// scaled by it so the chart and the price agree.
export const perpRatio = (symbol) => state.ratio[symbol] ?? 1;

export function onLive(listener) {
  state.listeners.add(listener);
  return () => state.listeners.delete(listener);
}

function emit() {
  if (state.queued) return;
  state.queued = true;
  setTimeout(() => {
    state.queued = false;
    for (const listener of state.listeners) { try { listener(); } catch {} }
  }, 200);
}

/// A fresh read of Jupiter's markets, from here or from a page that asked with an owner.
export function noteMarkets(out) {
  if (!out?.markets?.length) return;
  state.markets = out.markets;
  if (out.maxLeverage) state.maxLeverage = out.maxLeverage;
  if (out.minimum) state.minimum = out.minimum;
  for (const m of state.markets) {
    const mid = state.mids[m.symbol];
    if (!m.price || !mid) continue;
    const ratio = m.price / mid;
    if (Math.abs(ratio - 1) < 0.01) state.ratio[m.symbol] = state.ratio[m.symbol] ? state.ratio[m.symbol] * 0.6 + ratio * 0.4 : ratio;
  }
  emit();
}

/// Hyperliquid's own mid for any coin it lists, unscaled: what a round's price is watched by.
export const midPrice = (symbol) => { const n = Number(state.all[symbol]); return n > 0 ? n : null; };

function noteMids(mids) {
  if (mids && typeof mids === "object") state.all = mids;
  let moved = Boolean(mids);
  for (const symbol of MAJORS) {
    const mid = Number(mids?.[symbol]);
    if (mid > 0 && mid !== state.mids[symbol]) { state.mids[symbol] = mid; moved = true; }
  }
  state.heard = Date.now();
  if (moved) emit();
}

function connect() {
  let socket;
  try { socket = new WebSocket(HL_WS); } catch { return; }
  state.socket = socket;
  socket.addEventListener("open", () => socket.send(JSON.stringify({ method: "subscribe", subscription: { type: "allMids" } })));
  socket.addEventListener("message", (event) => {
    try {
      const frame = JSON.parse(event.data);
      if (frame.channel === "allMids") noteMids(frame.data?.mids);
    } catch {}
  });
  const again = () => { if (state.socket === socket) { state.socket = null; setTimeout(connect, 3_000); } };
  socket.addEventListener("close", again);
  socket.addEventListener("error", () => { try { socket.close(); } catch {} });
}

export async function hyperliquid(body) {
  const response = await fetch(HL_INFO, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

export function startLive() {
  if (state.started) return;
  state.started = true;
  connect();
  // The socket is the feed; a plain read stands in whenever it has been quiet.
  poll(async () => {
    if (Date.now() - state.heard < 4_000) return;
    noteMids(await hyperliquid({ type: "allMids" }));
  }, 2_000);
  setInterval(() => { if (state.socket?.readyState === WebSocket.OPEN) state.socket.send(JSON.stringify({ method: "ping" })); }, 45_000);
  poll(async () => noteMarkets(await api("/api/market-snapshot?view=perps", { ttl: 4_000 })), 8_000);
}

export const liveAge = () => (state.heard ? Date.now() - state.heard : Infinity);
