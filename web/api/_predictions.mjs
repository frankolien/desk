/// Prediction markets, read from Polymarket's public data: its events API for what is being
/// asked and the order book's price history for how the odds moved. Read-only: nothing here
/// places an order.
///
/// An event is one question ("UEFA Champions League: 2027 Champion") with one market per
/// answer; each market is a Yes/No pair priced in cents on the dollar. A two-sided market with
/// named sides (a match) carries its own labels in place of Yes and No.

import ODDS from "./_updown-odds.mjs";

const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";
const DATA = "https://data-api.polymarket.com";
const SITE = "https://polymarket.com";

/// Desk's categories and the Polymarket tag each reads. Trending is every tag.
export const CATEGORIES = [
  { id: "trending", name: "Trending", tag: null },
  { id: "soon", name: "Live & soon", tag: null, soon: true },
  { id: "sports", name: "Sports", tag: "sports" },
  { id: "crypto", name: "Crypto", tag: "crypto" },
  { id: "politics", name: "Politics", tag: "politics" },
  { id: "tech", name: "Tech", tag: "tech" },
  { id: "finance", name: "Finance", tag: "finance" },
  { id: "culture", name: "Culture", tag: "pop-culture" },
  { id: "esports", name: "Esports", tag: "esports" },
  { id: "weather", name: "Weather", tag: "weather" },
];
const BY_ID = new Map(CATEGORIES.map((c) => [c.id, c]));

export const RANGES = {
  "4H": { interval: "1d", bucket: 300, seconds: 4 * 3600 },
  "1D": { interval: "1d", bucket: 900, seconds: 86_400 },
  "1W": { interval: "1w", bucket: 3600, seconds: 7 * 86_400 },
  ALL: { interval: "all", bucket: 43_200, seconds: null },
};

const number = (value) => { const n = Number(value); return Number.isFinite(n) ? n : null; };
const list = (value) => { try { const out = typeof value === "string" ? JSON.parse(value) : value; return Array.isArray(out) ? out : []; } catch { return []; } };
const image = (value) => { const url = String(value ?? ""); return /^https:\/\/[a-z0-9.-]+\/[^\s]+$/i.test(url) ? url : null; };
const clamp = (price) => (price == null ? null : Math.round(Math.min(1, Math.max(0, price)) * 10_000) / 10_000);
/// An answer priced at a certainty either way has been decided in all but name.
const settled = (outcome) => outcome.chance != null && (outcome.chance >= 0.995 || outcome.chance <= 0.005);

/// One answer: what it costs to buy each side now. The ask where the book has one, since that
/// is what a buyer pays; the last price otherwise.
export function outcomeOf(market) {
  const labels = list(market?.outcomes).map(String);
  const prices = list(market?.outcomePrices).map(number);
  const tokens = list(market?.clobTokenIds).map(String);
  if (labels.length !== 2 || tokens.length !== 2) return null;
  const ask = number(market.bestAsk), bid = number(market.bestBid);
  const live = ask != null && bid != null && ask > 0 && bid > 0 && ask >= bid;
  const first = clamp(live ? ask : prices[0]);
  const second = clamp(live ? 1 - bid : prices[1]);
  if (first == null || second == null) return null;
  return {
    id: String(market.id),
    label: String(market.groupItemTitle || market.question || "").trim(),
    chance: clamp(prices[0] ?? first),
    change24h: number(market.oneDayPriceChange),
    volume: number(market.volumeNum ?? market.volume) ?? 0,
    sides: [
      { label: labels[0], price: first, token: tokens[0] },
      { label: labels[1], price: second, token: tokens[1] },
    ],
  };
}

/// An event as the app lists it. Answers still open, the likeliest first when they compete for
/// one result, the most traded first when they're separate questions (a match's side bets).
export function eventOf(event, { limit = 3 } = {}) {
  const open = (Array.isArray(event?.markets) ? event.markets : []).filter((m) => m && m.active !== false && !m.closed && !m.archived);
  const outcomes = open.map(outcomeOf).filter(Boolean);
  if (!outcomes.length) return null;
  // Side bets already decided go last: a finished first game shouldn't lead a live match.
  outcomes.sort(event.negRisk ? (a, b) => (b.chance ?? 0) - (a.chance ?? 0) : (a, b) => settled(a) - settled(b) || b.volume - a.volume);
  const tags = (Array.isArray(event.tags) ? event.tags : []).map((t) => String(t?.slug ?? ""));
  const category = CATEGORIES.find((c) => c.tag && tags.includes(c.tag));
  const single = outcomes.length === 1;
  return {
    id: String(event.id),
    title: String(event.title ?? "").trim(),
    image: image(event.image) ?? image(event.icon),
    category: category?.name ?? null,
    volume: number(event.volume) ?? 0,
    volume24h: number(event.volume24hr) ?? 0,
    endsAt: Date.parse(event.endDate ?? "") || null,
    live: event.live === true && event.ended !== true,
    count: outcomes.length,
    // A lone Yes/No question has nothing to label its one answer with but the question itself.
    outcomes: outcomes.slice(0, limit).map((o) => (single ? { ...o, label: "" } : o)),
  };
}

async function read(fetchImpl, url, timeoutMs = 8_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, headers: { accept: "application/json", "accept-encoding": "gzip" } });
    if (!response.ok) throw new Error(`polymarket ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

/// Back-to-back price windows are their own page, and a week out isn't soon.
const SOON_DAYS = 7;
const WINDOW_SLUG = /-updown-\d+m-\d+$/;

/// What can be bet on and settled shortly: games being played now first, then the most traded
/// events in order of how soon they end. Out of the day's most traded, so nothing is a ghost town.
export function soonest(rows, now = Date.now()) {
  const until = now + SOON_DAYS * 86_400_000;
  return rows
    .filter((row) => !WINDOW_SLUG.test(String(row?.slug ?? "")))
    .map((row) => eventOf(row))
    .filter((e) => e && (e.live || (e.endsAt != null && e.endsAt > now && e.endsAt <= until)))
    .sort((a, b) => Number(b.live) - Number(a.live) || (a.live ? b.volume24h - a.volume24h : a.endsAt - b.endsAt));
}

export async function listEvents({ fetchImpl = fetch, category = "trending", limit = 20, now = Date.now() } = {}) {
  const chosen = BY_ID.get(category) ?? BY_ID.get("trending");
  const categories = CATEGORIES.map(({ id, name }) => ({ id, name }));
  if (chosen.soon) {
    // Pages over 50 are served gzipped only.
    const query = new URLSearchParams({ active: "true", closed: "false", archived: "false", order: "volume24hr", ascending: "false", limit: "150" });
    const rows = await read(fetchImpl, `${GAMMA}/events?${query}`);
    return { category: chosen.id, categories, events: soonest(Array.isArray(rows) ? rows : [], now).slice(0, limit) };
  }
  const query = new URLSearchParams({ active: "true", closed: "false", archived: "false", order: "volume24hr", ascending: "false", limit: String(Math.min(40, limit) + 10) });
  if (chosen.tag) query.set("tag_slug", chosen.tag);
  const rows = await read(fetchImpl, `${GAMMA}/events?${query}`);
  const events = (Array.isArray(rows) ? rows : []).map((row) => eventOf(row)).filter(Boolean).slice(0, limit);
  return { category: chosen.id, categories, events };
}

export async function eventDetail({ fetchImpl = fetch, id }) {
  if (!/^\d{1,12}$/.test(String(id ?? ""))) return null;
  const row = await read(fetchImpl, `${GAMMA}/events/${id}`);
  const event = eventOf(row, { limit: 40 });
  if (!event) return null;
  return { ...event, rules: String(row.description ?? "").trim().slice(0, 4_000) };
}

/// How each answer's price moved: one line per token (four at most), as [seconds, price].
export async function history({ fetchImpl = fetch, tokens, range = "ALL", now = Date.now() }) {
  const wanted = [...new Set(String(tokens ?? "").split(",").filter((t) => /^\d{1,90}$/.test(t)))].slice(0, 4);
  const span = RANGES[range] ?? RANGES.ALL;
  const since = span.seconds ? Math.floor(now / 1000) - span.seconds : 0;
  const series = await Promise.all(wanted.map(async (token) => {
    try {
      const body = await read(fetchImpl, `${DATA}/v2/prices-history?tokenId=${token}&interval=${span.interval}&bucketSeconds=${span.bucket}`);
      const points = (Array.isArray(body?.data) ? body.data : [])
        .map((p) => [number(p.timestamp), clamp(number(p.price))]).filter(([t, p]) => t != null && p != null && t >= since);
      return { token, points };
    } catch {
      return { token, points: [] };
    }
  }));
  return { range: RANGES[range] ? range : "ALL", series };
}

/// Up or Down: one market per window per coin, asking whether the coin ends the window at or
/// above where it started. Windows follow each other back to back and are named
/// `<coin>-updown-<window>-<start in unix seconds>`.
export const UPDOWN_COINS = { btc: "BTC", eth: "ETH", sol: "SOL", xrp: "XRP" };
export const UPDOWN_WINDOWS = { "5m": { seconds: 300, variant: "fiveminute" }, "15m": { seconds: 900, variant: "fifteen" } };
const PAST = 6;

const slugFor = (coin, window, start) => `${coin}-updown-${window}-${start}`;
const iso = (seconds) => new Date(seconds * 1000).toISOString().replace(".000Z", "Z");

/// What one window settled as, from its market once Polymarket has paid it out.
export function settledSide(market) {
  if (!market?.closed) return null;
  const prices = list(market.outcomePrices).map(number);
  if (prices[0] === 1) return "up";
  if (prices[1] === 1) return "down";
  return null;
}

/// The price a window has to beat: the oracle's price as the window opened.
async function openPrice(fetchImpl, coin, window, start) {
  const { seconds, variant } = UPDOWN_WINDOWS[window];
  const query = new URLSearchParams({ symbol: UPDOWN_COINS[coin], eventStartTime: iso(start), variant, endDate: iso(start + seconds) });
  try {
    const body = await read(fetchImpl, `${SITE}/api/crypto/crypto-price?${query}`, 4_000);
    return number(body?.openPrice);
  } catch {
    return null;
  }
}

/// A side's price right now, the way Polymarket shows it: the middle of the book while the
/// spread is 10 cents or less, the last trade when it's wider (a thin book near a window's end
/// keeps stray 99-cent asks on the losing side). Gamma's prices trail the book by minutes,
/// which a five-minute window can't afford; it is the last resort.
export function displayPrice(book, lastTrade) {
  const bids = (Array.isArray(book?.bids) ? book.bids : []).map((b) => number(b?.price)).filter((p) => p != null && p > 0);
  const asks = (Array.isArray(book?.asks) ? book.asks : []).map((a) => number(a?.price)).filter((p) => p != null && p > 0);
  const bid = bids.length ? Math.max(...bids) : null;
  const ask = asks.length ? Math.min(...asks) : null;
  if (bid != null && ask != null && ask >= bid && ask - bid <= 0.1 + 1e-9) return clamp((bid + ask) / 2);
  return lastTrade != null && lastTrade > 0 ? clamp(lastTrade) : null;
}

async function livePrice(fetchImpl, token) {
  const [book, last] = await Promise.all([
    read(fetchImpl, `${CLOB}/book?token_id=${token}`, 3_000).catch(() => null),
    read(fetchImpl, `${CLOB}/last-trade-price?token_id=${token}`, 3_000).then((b) => number(b?.price)).catch(() => null),
  ]);
  return displayPrice(book, last);
}

/// How sides priced like this one did before: of the sides seen at this price (5-cent buckets)
/// with this much of the window left, how many won. Null where the history is too thin to say.
export function pastOdds(window, price, secondsLeft) {
  const table = ODDS[window];
  if (!table || !(price > 0 && price < 1)) return null;
  const phase = table.phases.find(([, lo, hi]) => secondsLeft > lo && secondsLeft <= hi);
  const cell = phase ? table.counts[phase[0]]?.[String(Math.min(19, Math.floor(price * 20)) * 5)] : null;
  if (!cell || cell[1] < 50) return null;
  return { won: cell[0], of: cell[1], rate: Math.round((cell[0] / cell[1]) * 1000) / 1000 };
}

export async function upDown({ fetchImpl = fetch, coin = "btc", window = "5m", now = Date.now() }) {
  if (!UPDOWN_COINS[coin] || !UPDOWN_WINDOWS[window]) return null;
  const { seconds } = UPDOWN_WINDOWS[window];
  const start = Math.floor(now / 1000 / seconds) * seconds;
  const starts = [start, ...Array.from({ length: PAST }, (_, i) => start - (i + 1) * seconds)];
  const query = new URLSearchParams({ limit: String(starts.length) });
  for (const s of starts) query.append("slug", slugFor(coin, window, s));
  const [rows, beat] = await Promise.all([read(fetchImpl, `${GAMMA}/events?${query}`), openPrice(fetchImpl, coin, window, start)]);
  const bySlug = new Map((Array.isArray(rows) ? rows : []).map((row) => [row.slug, row]));
  const current = bySlug.get(slugFor(coin, window, start));
  const market = current?.markets?.[0];
  const outcome = market ? outcomeOf(market) : null;
  if (!outcome) return null;
  const left = start + seconds - now / 1000;
  const [up, down] = await Promise.all(outcome.sides.map(async (side) => {
    const price = (await livePrice(fetchImpl, side.token)) ?? side.price;
    return { ...side, price, past: pastOdds(window, price, left) };
  }));
  return {
    coin, symbol: UPDOWN_COINS[coin], window,
    id: String(current.id),
    market: String(market.id),
    title: String(current.title ?? "").trim(),
    image: image(current.image) ?? image(current.icon),
    start, end: start + seconds,
    priceToBeat: beat,
    volume: number(market.volumeNum ?? market.volume) ?? 0,
    up,
    down,
    // Oldest first, the way they're read left to right; a window not yet paid out is skipped.
    past: starts.slice(1).reverse().map((s) => settledSide(bySlug.get(slugFor(coin, window, s))?.markets?.[0])).filter(Boolean),
    rules: String(current.description ?? "").trim().slice(0, 2_000),
  };
}

/// The 15-minute window that protects a trade opened at `now`: this one, or the next when fewer
/// than five minutes are left, since a window that ends straight away protects nothing.
export async function protectionWindow({ fetchImpl = fetch, coin, now = Date.now() }) {
  if (!UPDOWN_COINS[coin]) return null;
  const { seconds } = UPDOWN_WINDOWS["15m"];
  const current = Math.floor(now / 1000 / seconds) * seconds;
  const start = current + seconds - now / 1000 < 300 ? current + seconds : current;
  const rows = await read(fetchImpl, `${GAMMA}/events?slug=${slugFor(coin, "15m", start)}`);
  const event = Array.isArray(rows) ? rows[0] : null;
  const market = event?.markets?.[0];
  if (!event?.id || !market?.id) return null;
  const beat = start === current ? await openPrice(fetchImpl, coin, "15m", start) : null;
  return { id: String(event.id), market: String(market.id), start, end: start + seconds, priceToBeat: beat };
}

/// `view=predictions` (a category's events), `view=prediction` (one event, every answer and its
/// rules) and `view=prediction-history` (the odds lines), served by the market-snapshot function.
export async function handlePredictions(req, res, { fetchImpl = fetch } = {}) {
  const view = req.query.view;
  try {
    if (view === "predictions") {
      const body = await listEvents({ fetchImpl, category: String(req.query.category ?? "trending"), limit: Math.min(40, Math.max(1, Number(req.query.limit) || 20)) });
      res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
      return res.status(200).json({ observedAt: Date.now(), ...body });
    }
    if (view === "prediction") {
      const event = await eventDetail({ fetchImpl, id: req.query.id });
      if (!event) return res.status(404).json({ error: "That market isn't open." });
      res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=60");
      return res.status(200).json({ observedAt: Date.now(), event });
    }
    if (view === "updown") {
      const round = await upDown({ fetchImpl, coin: String(req.query.coin ?? "btc").toLowerCase(), window: String(req.query.window ?? "5m") });
      if (!round) return res.status(404).json({ error: "That market isn't open right now." });
      res.setHeader("Cache-Control", "public, s-maxage=1, stale-while-revalidate=2");
      return res.status(200).json({ observedAt: Date.now(), round });
    }
    const body = await history({ fetchImpl, tokens: req.query.tokens, range: String(req.query.range ?? "ALL") });
    res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
    return res.status(200).json(body);
  } catch {
    return res.status(502).json({ error: "Prediction markets could not be read right now." });
  }
}
