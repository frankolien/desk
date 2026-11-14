/// Prediction markets, read from Polymarket's public data: its events API for what is being
/// asked and the order book's price history for how the odds moved. Read-only: nothing here
/// places an order.
///
/// An event is one question ("UEFA Champions League: 2027 Champion") with one market per
/// answer; each market is a Yes/No pair priced in cents on the dollar. A two-sided market with
/// named sides (a match) carries its own labels in place of Yes and No.

const GAMMA = "https://gamma-api.polymarket.com";
const CLOB = "https://clob.polymarket.com";

/// Desk's categories and the Polymarket tag each reads. Trending is every tag.
export const CATEGORIES = [
  { id: "trending", name: "Trending", tag: null },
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
  "4H": { interval: "6h", fidelity: 5, seconds: 4 * 3600 },
  "1D": { interval: "1d", fidelity: 15, seconds: 86_400 },
  "1W": { interval: "1w", fidelity: 120, seconds: 7 * 86_400 },
  ALL: { interval: "max", fidelity: 720, seconds: null },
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
    count: outcomes.length,
    // A lone Yes/No question has nothing to label its one answer with but the question itself.
    outcomes: outcomes.slice(0, limit).map((o) => (single ? { ...o, label: "" } : o)),
  };
}

async function read(fetchImpl, url, timeoutMs = 8_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`polymarket ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

export async function listEvents({ fetchImpl = fetch, category = "trending", limit = 20 } = {}) {
  const chosen = BY_ID.get(category) ?? BY_ID.get("trending");
  const query = new URLSearchParams({ active: "true", closed: "false", archived: "false", order: "volume24hr", ascending: "false", limit: String(Math.min(40, limit) + 10) });
  if (chosen.tag) query.set("tag_slug", chosen.tag);
  const rows = await read(fetchImpl, `${GAMMA}/events?${query}`);
  const events = (Array.isArray(rows) ? rows : []).map((row) => eventOf(row)).filter(Boolean).slice(0, limit);
  return { category: chosen.id, categories: CATEGORIES.map(({ id, name }) => ({ id, name })), events };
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
      const body = await read(fetchImpl, `${CLOB}/prices-history?market=${token}&interval=${span.interval}&fidelity=${span.fidelity}`);
      const points = (Array.isArray(body?.history) ? body.history : [])
        .map((p) => [number(p.t), clamp(number(p.p))]).filter(([t, p]) => t != null && p != null && t >= since);
      return { token, points };
    } catch {
      return { token, points: [] };
    }
  }));
  return { range: RANGES[range] ? range : "ALL", series };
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
    const body = await history({ fetchImpl, tokens: req.query.tokens, range: String(req.query.range ?? "ALL") });
    res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
    return res.status(200).json(body);
  } catch {
    return res.status(502).json({ error: "Prediction markets could not be read right now." });
  }
}
