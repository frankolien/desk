// The price an Up or Down round is settled on: Chainlink's stream for the coin, read from the
// same public socket the market's own page reads. A perp's price sits tens of dollars away
// from it, which is more than most rounds are decided by, so nothing else stands in for it
// as it is.
//
// When that stream stays quiet (from 30 Nov 2026 it may ask for a key), the price falls back
// to Hyperliquid's best bid and ask, which run a steady 7 to 11 basis points above Chainlink.
// Each round's price to beat is Chainlink's own, so it measures that gap and the gap is taken
// off. Backtested on 890 past rounds the corrected price named the winner 94% (5 minutes) to
// 98% (15 minutes) of the time, missing only rounds that ended within about $10 of the line:
// it is approximate, the page says so, and it doesn't call a round that close. The phone does
// the same (UpDownFeed).
//
// One coin is watched at a time (the socket streams one filter per connection). What arrives
// is kept for a while, so coming back to a coin finds its last minutes still there.

const SOCKET = "wss://ws-live-data.polymarket.com";
const HL_SOCKET = "wss://api.hyperliquid.xyz/ws";
const HL_INFO = "https://api.hyperliquid.xyz/info";
const KEEP_SECONDS = 20 * 60;
/// Quiet for this long and the fallback takes over: from the start, and once it has been heard.
const QUIET_AT_START_MS = 8_000, QUIET_MS = 20_000;
/// While falling back, how often Chainlink is tried again.
const TRY_AGAIN_MS = 60_000;
/// How near the line the approximate price can't call it: 3 basis points (about $19 on BTC).
const TOO_CLOSE = 0.000_3;

const feeds = new Map();
const state = { symbol: null, socket: null, fallback: null, listeners: new Set(), retry: null, ping: null, watch: null, startedAt: 0, triedAt: 0, forced: false };

const feed = (symbol) => {
  if (!feeds.has(symbol)) feeds.set(symbol, { points: [], heardAt: 0, exactAt: 0, approximate: false, raw: [], offset: null, alignedTo: null });
  return feeds.get(symbol);
};
const clock = () => performance.now();
const tell = (symbol) => { for (const listener of state.listeners) { try { listener(symbol); } catch {} } };
const trim = (list) => { const from = (list.at(-1)?.t ?? 0) - KEEP_SECONDS; while (list.length && list[0].t < from) list.shift(); };

function note(symbol, rows) {
  const f = feed(symbol);
  for (const row of rows) {
    const t = Number(row.timestamp) / 1000, v = Number(row.value);
    if (!(t > 0) || !(v > 0)) continue;
    const last = f.points.at(-1);
    if (last && t <= last.t) { if (t === last.t) last.v = v; continue; }
    f.points.push({ t, v });
  }
  trim(f.points);
  f.heardAt = f.exactAt = clock();
  if (f.approximate) { f.approximate = false; stopFallback(); }
  tell(symbol);
}

function connect() {
  clearTimeout(state.retry);
  const symbol = state.symbol;
  if (!symbol || state.forced) return;
  let socket;
  try { socket = new WebSocket(SOCKET); } catch { state.retry = setTimeout(connect, 3_000); return; }
  state.socket = socket;
  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({ action: "subscribe", subscriptions: [{ topic: "crypto_prices_chainlink", type: "*", filters: JSON.stringify({ symbol: `${symbol.toLowerCase()}/usd` }) }] }));
  });
  socket.addEventListener("message", (event) => {
    if (!event.data || state.socket !== socket) return;
    try {
      const frame = JSON.parse(event.data);
      if (frame.topic !== "crypto_prices_chainlink" && !Array.isArray(frame.payload?.data)) return;
      const payload = frame.payload ?? {};
      if (String(payload.symbol ?? "").toLowerCase() !== `${symbol.toLowerCase()}/usd`) return;
      note(symbol, Array.isArray(payload.data) ? payload.data : [payload]);
    } catch {}
  });
  const again = () => { if (state.socket === socket) { state.socket = null; state.retry = setTimeout(connect, feed(symbol).approximate ? TRY_AGAIN_MS : 2_000); } };
  socket.addEventListener("close", again);
  socket.addEventListener("error", () => { try { socket.close(); } catch {} });
}

// ---------- the fallback ----------

/// The approximate price for one of Hyperliquid's: only once the gap has been measured.
function publish(f, raw) {
  if (f.offset == null) return;
  const point = { t: raw.t, v: raw.v - f.offset };
  const last = f.points.at(-1);
  if (last && Math.floor(last.t) === Math.floor(point.t)) f.points[f.points.length - 1] = point;
  else if (!last || point.t > last.t) f.points.push(point);
}

function heard(symbol, t, v) {
  const f = feed(symbol);
  if (!f.approximate || !(t > 0) || !(v > 0)) return;
  // Several quotes a second; one point a second, like Chainlink's.
  const last = f.raw.at(-1), raw = { t, v };
  if (last && Math.floor(last.t) === Math.floor(t)) f.raw[f.raw.length - 1] = raw;
  else if (!last || t > last.t) f.raw.push(raw);
  else return;
  trim(f.raw);
  publish(f, raw);
  trim(f.points);
  f.heardAt = clock();
  tell(symbol);
}

function stopFallback() {
  const old = state.fallback;
  state.fallback = null;
  try { old?.close(); } catch {}
}

function listen(symbol) {
  let socket;
  try { socket = new WebSocket(HL_SOCKET); } catch { return; }
  state.fallback = socket;
  socket.addEventListener("open", () => socket.send(JSON.stringify({ method: "subscribe", subscription: { type: "bbo", coin: symbol.toUpperCase() } })));
  socket.addEventListener("message", (event) => {
    if (state.fallback !== socket) return;
    try {
      const frame = JSON.parse(event.data);
      const sides = frame.channel === "bbo" ? frame.data?.bbo : null;
      if (!Array.isArray(sides) || sides.length !== 2) return;
      heard(symbol, Number(frame.data.time) / 1000, (Number(sides[0]?.px) + Number(sides[1]?.px)) / 2);
    } catch {}
  });
  socket.addEventListener("close", () => { if (state.fallback === socket) { state.fallback = null; setTimeout(() => { if (state.symbol === symbol && feed(symbol).approximate && !state.fallback) listen(symbol); }, 2_000); } });
  socket.addEventListener("error", () => { try { socket.close(); } catch {} });
}

/// Hyperliquid's finished one-minute candles between two moments, each as its middle.
async function minutes(symbol, from, to) {
  const response = await fetch(HL_INFO, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "candleSnapshot", req: { coin: symbol.toUpperCase(), interval: "1m", startTime: Math.floor(from * 1000), endTime: Math.floor(to * 1000) } }) });
  const candles = response.ok ? await response.json() : [];
  const finished = Date.now() / 1000 - 60;
  return (Array.isArray(candles) ? candles : []).filter((c) => c.t / 1000 <= finished).map((c) => ({ t: c.t / 1000 + 30, v: (Number(c.o) + Number(c.c)) / 2 })).filter((p) => p.v > 0);
}

function fallBack(symbol) {
  const f = feed(symbol);
  if (f.approximate) return;
  f.approximate = true;
  // One price on screen at a time: what was heard before isn't mixed with what stands in for it.
  f.points = []; f.raw = []; f.offset = null; f.alignedTo = null;
  state.triedAt = clock();
  stopFallback();
  listen(symbol);
  // The last quarter hour in minutes, so the chart has a line before quotes arrive.
  minutes(symbol, Date.now() / 1000 - 16 * 60, Date.now() / 1000).then((history) => {
    if (!f.approximate) return;
    const first = f.raw[0]?.t ?? Infinity;
    f.raw = [...history.filter((p) => p.t < first), ...f.raw];
    if (f.offset != null) republish(f);
    tell(symbol);
  }).catch(() => {});
  tell(symbol);
}

/// Every approximate point again, after the gap was measured or history arrived.
function republish(f) {
  f.points = f.raw.map((p) => ({ t: p.t, v: p.v - f.offset }));
  trim(f.points);
}

/// Lines the approximate price up with Chainlink's using a round's price to beat, which is
/// Chainlink's average over the minute before `start`. Does nothing while the price is exact.
export async function alignSpot(symbol, beat, start) {
  const f = feed(symbol);
  if (!f.approximate || !(beat > 0) || f.alignedTo === start) return;
  f.alignedTo = start;
  const before = f.raw.filter((p) => p.t >= start - 60 && p.t < start);
  let average = before.length >= 20 ? before.reduce((sum, p) => sum + p.v, 0) / before.length : null;
  if (average == null) {
    try { average = (await minutes(symbol, start - 60, start - 1)).at(-1)?.v ?? null; } catch { average = null; }
    if (average == null) { if (f.alignedTo === start) f.alignedTo = null; return; }
  }
  if (!f.approximate || f.alignedTo !== start) return;
  f.offset = average - beat;
  republish(f);
  tell(symbol);
}

/// Run every two seconds while someone listens: falls back when Chainlink has gone quiet, and
/// while falling back tries Chainlink again once a minute.
export function spotTick(now = clock()) {
  const symbol = state.symbol;
  if (!symbol) return;
  const f = feed(symbol);
  if (!f.approximate) {
    const quiet = f.exactAt ? now - f.exactAt > QUIET_MS : now - state.startedAt > QUIET_AT_START_MS;
    if (quiet) fallBack(symbol);
  } else if (!state.socket && now - state.triedAt > TRY_AGAIN_MS) {
    state.triedAt = now;
    connect();
  }
}

/// Starts (or switches to) `symbol` and calls `listener` whenever a price arrives. Returns the
/// function that stops listening; the sockets close when nobody is.
export function watchSpot(symbol, listener, { approximate = false } = {}) {
  state.listeners.add(listener);
  // Asked for, the approximate price is shown without Chainlink's being listened for at all.
  state.forced = approximate;
  if (state.symbol !== symbol || !state.socket) {
    const before = state.symbol;
    state.symbol = symbol;
    state.startedAt = clock();
    const old = state.socket;
    state.socket = null;
    try { old?.close(); } catch {}
    if (before !== symbol) { stopFallback(); if (before) feed(before).approximate = false; feed(symbol).approximate = false; feed(symbol).exactAt = 0; }
    connect();
  }
  if (approximate) fallBack(symbol);
  if (!state.ping) {
    state.ping = setInterval(() => {
      if (state.socket?.readyState === WebSocket.OPEN) state.socket.send("PING");
      if (state.fallback?.readyState === WebSocket.OPEN) state.fallback.send(JSON.stringify({ method: "ping" }));
    }, 10_000);
  }
  if (!state.watch) state.watch = setInterval(() => spotTick(), 2_000);
  return () => {
    state.listeners.delete(listener);
    if (state.listeners.size) return;
    clearTimeout(state.retry); clearInterval(state.ping); clearInterval(state.watch); state.ping = null; state.watch = null;
    const old = state.socket;
    if (state.symbol) feed(state.symbol).approximate = false;
    state.socket = null; state.symbol = null;
    try { old?.close(); } catch {}
    stopFallback();
  };
}

/// Every price heard for the coin in the last twenty minutes, one a second, oldest first.
export const spotPoints = (symbol) => feed(symbol).points;
export const spotPrice = (symbol) => feed(symbol).points.at(-1)?.v ?? null;

/// Whether the price shown is the fallback's, lined up with Chainlink's, and not Chainlink's own.
export const spotApproximate = (symbol) => feed(symbol).approximate;
/// Whether `gap` from the line is too small for the approximate price to say which side it is on.
export const spotTooClose = (symbol, gap, beat) => feed(symbol).approximate && Math.abs(gap) < beat * TOO_CLOSE;

/// The stream's own clock, carried forward since its last message: seconds, with fractions.
export function spotNow(symbol) {
  const f = feed(symbol), last = f.points.at(-1);
  if (!last) return Date.now() / 1000;
  return last.t + Math.min(3, (clock() - f.heardAt) / 1000);
}

/// Seconds since the last price arrived; Infinity before the first.
export const spotAge = (symbol) => { const f = feed(symbol); return f.heardAt ? (clock() - f.heardAt) / 1000 : Infinity; };
