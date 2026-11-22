// What Up and Down cost right now, from the market's own order book as it changes. Desk's
// API reads the same book, but through a cache and a poll: several seconds behind, which in
// the last minutes of a round is the difference between 28¢ and 60¢. The page listens to the
// book itself and keeps the API's figures only until the first frame arrives.

const SOCKET = "wss://ws-subscriptions-clob.polymarket.com/ws/market";
const clamp = (p) => Math.min(0.99, Math.max(0.01, p));

/// A side's price the way the market shows it, and the way the API works it out: the middle
/// of the book while the spread is ten cents or less, the last trade when it is wider.
export function displayPrice({ bid, ask, last }) {
  if (bid != null && ask != null && ask >= bid && ask - bid <= 0.1 + 1e-9) return clamp((bid + ask) / 2);
  return last != null && last > 0 ? clamp(last) : null;
}

/// Listens to the two sides' books and calls `listener({ up, down })` with their prices, at
/// most four times a second. Returns the function that stops it.
export function watchOdds({ up, down }, listener) {
  const sides = new Map([[up, { bid: null, ask: null, last: null }], [down, { bid: null, ask: null, last: null }]]);
  let socket = null, stopped = false, queued = false, retry = null;
  const number = (value) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? n : null; };

  const emit = () => {
    if (queued || stopped) return;
    queued = true;
    setTimeout(() => {
      queued = false;
      if (stopped) return;
      const prices = { up: displayPrice(sides.get(up)), down: displayPrice(sides.get(down)) };
      if (prices.up != null || prices.down != null) listener(prices);
    }, 250);
  };

  function note(frame) {
    if (frame.event_type === "book") {
      const side = sides.get(frame.asset_id);
      if (!side) return;
      const bids = (frame.bids ?? []).map((b) => number(b.price)).filter(Boolean), asks = (frame.asks ?? []).map((a) => number(a.price)).filter(Boolean);
      side.bid = bids.length ? Math.max(...bids) : null;
      side.ask = asks.length ? Math.min(...asks) : null;
    } else if (frame.event_type === "price_change") {
      for (const change of frame.price_changes ?? []) {
        const side = sides.get(change.asset_id);
        if (!side) continue;
        side.bid = number(change.best_bid);
        side.ask = number(change.best_ask);
      }
    } else if (frame.event_type === "last_trade_price") {
      const side = sides.get(frame.asset_id);
      if (side) side.last = number(frame.price);
    } else return;
    emit();
  }

  function connect() {
    if (stopped) return;
    try { socket = new WebSocket(SOCKET); } catch { retry = setTimeout(connect, 3_000); return; }
    const mine = socket;
    mine.addEventListener("open", () => mine.send(JSON.stringify({ assets_ids: [up, down], type: "market" })));
    mine.addEventListener("message", (event) => {
      if (stopped || socket !== mine) return;
      try {
        const frames = JSON.parse(event.data);
        for (const frame of Array.isArray(frames) ? frames : [frames]) note(frame);
      } catch {}
    });
    mine.addEventListener("close", () => { if (!stopped && socket === mine) retry = setTimeout(connect, 2_000); });
    mine.addEventListener("error", () => { try { mine.close(); } catch {} });
  }
  connect();
  const ping = setInterval(() => { if (socket?.readyState === WebSocket.OPEN) socket.send("PING"); }, 10_000);

  return () => {
    stopped = true;
    clearTimeout(retry); clearInterval(ping);
    try { socket?.close(); } catch {}
  };
}
