// The price an Up or Down round is settled on: Chainlink's stream for the coin, read from the
// same public socket the market's own page reads. A perp's price sits tens of dollars away
// from it, which is more than most rounds are decided by, so nothing else stands in for it.
//
// One coin is watched at a time (the socket streams one filter per connection). What arrives
// is kept for a while, so coming back to a coin finds its last minutes still there.

const SOCKET = "wss://ws-live-data.polymarket.com";
const KEEP_SECONDS = 20 * 60;

const feeds = new Map();
const state = { symbol: null, socket: null, listeners: new Set(), retry: null, ping: null };

const feed = (symbol) => {
  if (!feeds.has(symbol)) feeds.set(symbol, { points: [], heardAt: 0 });
  return feeds.get(symbol);
};

function note(symbol, rows) {
  const f = feed(symbol);
  for (const row of rows) {
    const t = Number(row.timestamp) / 1000, v = Number(row.value);
    if (!(t > 0) || !(v > 0)) continue;
    const last = f.points.at(-1);
    if (last && t <= last.t) { if (t === last.t) last.v = v; continue; }
    f.points.push({ t, v });
  }
  const from = (f.points.at(-1)?.t ?? 0) - KEEP_SECONDS;
  while (f.points.length && f.points[0].t < from) f.points.shift();
  f.heardAt = performance.now();
  for (const listener of state.listeners) { try { listener(symbol); } catch {} }
}

function connect() {
  clearTimeout(state.retry);
  const symbol = state.symbol;
  if (!symbol) return;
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
  const again = () => { if (state.socket === socket) { state.socket = null; state.retry = setTimeout(connect, 2_000); } };
  socket.addEventListener("close", again);
  socket.addEventListener("error", () => { try { socket.close(); } catch {} });
}

/// Starts (or switches to) `symbol` and calls `listener` whenever a price arrives. Returns the
/// function that stops listening; the socket closes when nobody is.
export function watchSpot(symbol, listener) {
  state.listeners.add(listener);
  if (state.symbol !== symbol || !state.socket) {
    state.symbol = symbol;
    const old = state.socket;
    state.socket = null;
    try { old?.close(); } catch {}
    connect();
  }
  if (!state.ping) state.ping = setInterval(() => { if (state.socket?.readyState === WebSocket.OPEN) state.socket.send("PING"); }, 10_000);
  return () => {
    state.listeners.delete(listener);
    if (state.listeners.size) return;
    clearTimeout(state.retry); clearInterval(state.ping); state.ping = null;
    const old = state.socket;
    state.socket = null; state.symbol = null;
    try { old?.close(); } catch {}
  };
}

/// Every price heard for the coin in the last twenty minutes, one a second, oldest first.
export const spotPoints = (symbol) => feed(symbol).points;
export const spotPrice = (symbol) => feed(symbol).points.at(-1)?.v ?? null;

/// The stream's own clock, carried forward since its last message: seconds, with fractions.
export function spotNow(symbol) {
  const f = feed(symbol), last = f.points.at(-1);
  if (!last) return Date.now() / 1000;
  return last.t + Math.min(3, (performance.now() - f.heardAt) / 1000);
}

/// Seconds since the last price arrived; Infinity before the first.
export const spotAge = (symbol) => { const f = feed(symbol); return f.heardAt ? (performance.now() - f.heardAt) / 1000 : Infinity; };
