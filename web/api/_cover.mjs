/// Liquidation cover: a prediction market bought with a perp trade, that pays when the coin
/// touches the price where the trade would be liquidated.
///
/// Polymarket lists "What price will Bitcoin hit <span>?" for a day, a week and a month, as one
/// Yes/No market per level ("↓ 56,000"). A level pays $1 a share once any one-minute Binance
/// candle reaches it during the span. That is how a liquidation happens too: on a touch, at any
/// moment, not on where the price ends. So the Yes of the level just inside a trade's
/// liquidation price pays out if, and before, the trade is liquidated.
///
/// Two things keep it honest. The level is chosen a little inside the liquidation price,
/// because the market settles on Binance and Jupiter liquidates on its own oracle. And the
/// liquidation price used is the one the trade will have when the span ends, since borrow fees
/// move it toward the entry every hour.

import { JUPITER_FEE, polymarketRate, sharesFor } from "./_fairodds.mjs";
import { MIN_USD, jupiterEvent, searchEvents } from "./_jupiter.mjs";

export const COVER_COINS = { BTC: "Bitcoin", ETH: "Ethereum", SOL: "Solana" };

/// Jupiter liquidates this much of the entry before the margin is gone (fees, and its floor).
export const LIQUIDATES_INSIDE = 0.0027;
/// How far inside the liquidation price a level must sit, for the two price sources.
export const SOURCE_GAP = 0.003;
/// A level likelier than not to be touched isn't cover, it's a bet; one at 2c or less can't be
/// bought (the bets route treats it as decided).
export const DEAREST = 0.5;
export const CHEAPEST = 0.025;
/// A span with less than this left covers nothing worth paying for.
export const SHORTEST_HOURS = 6;

const micro = (value) => { const n = Number(value); return Number.isFinite(n) ? n / 1_000_000 : null; };

/// "What price will Bitcoin hit November 23-29?" → "week". The yearly one is left out: too far
/// away to be about one trade.
export function spanOf(title, name) {
  const rest = new RegExp(`^What price will ${name} hit (.+)\\?$`).exec(String(title ?? "").trim())?.[1];
  if (!rest || /\d{4}/.test(rest) || /^before /.test(rest)) return null;
  if (/^on /.test(rest)) return "day";
  if (/^in /.test(rest)) return "month";
  return "week";
}

/// "↓ 56,000" → { down: true, level: 56000 }.
export function levelOf(title) {
  const m = /^([↑↓])\s*\$?([\d,]+(?:\.\d+)?)$/.exec(String(title ?? "").trim());
  if (!m) return null;
  const level = Number(m[2].replace(/,/g, ""));
  return level > 0 ? { down: m[1] === "↓", level } : null;
}

/// Where a trade opened at `price` is liquidated after `hours` of borrow fees. `borrowPerHour`
/// is a fraction of the position's size (Jupiter quotes it in percent).
export function liquidationAt({ price, leverage, long, borrowPerHour = 0, hours = 0 }) {
  const margin = 1 / leverage - LIQUIDATES_INSIDE - Math.max(0, borrowPerHour) * Math.max(0, hours);
  return long ? price * (1 - margin) : price * (1 + margin);
}

/// The level to buy: the one nearest the liquidation price that the coin reaches first, among
/// those still ahead of the price and dear enough to be bought. Null when there is none.
export function pickLevel({ markets, long, price, liquidation }) {
  const edge = long ? liquidation * (1 + SOURCE_GAP) : liquidation * (1 - SOURCE_GAP);
  const levels = (Array.isArray(markets) ? markets : []).flatMap((m) => {
    const read = levelOf(m?.title), cost = micro(m?.pricing?.buyYesPriceUsd);
    const id = /^POLY-(\d+)$/.exec(String(m?.marketId ?? ""))?.[1];
    if (!read || !id || m?.status !== "open" || read.down !== long || !(cost > CHEAPEST && cost < 1)) return [];
    const ahead = long ? read.level < price : read.level > price;
    const inside = long ? read.level >= edge : read.level <= edge;
    return ahead && inside ? [{ ...read, id, cost, label: String(m.title).trim() }] : [];
  });
  levels.sort((a, b) => (long ? a.level - b.level : b.level - a.level));
  return levels[0] ?? null;
}

const LISTS = new Map(), EVENTS = new Map();
const LIST_MS = 10 * 60_000, EVENT_MS = 5_000;

async function kept(map, key, ms, now, read) {
  const had = map.get(key);
  if (had && now - had.at < ms) return had.value;
  const value = await read().catch(() => null);
  if (value != null) map.set(key, { at: now, value });
  return value ?? had?.value ?? null;
}

/// The coin's day, week and month events that still have time on them, soonest first.
export async function listedSpans({ fetchImpl = fetch, symbol, now = Date.now() }) {
  const name = COVER_COINS[symbol];
  if (!name) return [];
  const found = await kept(LISTS, symbol, LIST_MS, now, () => searchEvents({ fetchImpl, query: `What price will ${name} hit` }));
  const spans = new Map();
  for (const event of found ?? []) {
    const span = spanOf(event?.metadata?.title, name);
    const id = /^POLY-(\d+)$/.exec(String(event?.eventId ?? ""))?.[1];
    const end = Date.parse(event?.metadata?.closeTime ?? "") / 1000;
    if (!span || !id || event?.isActive === false || !(end - now / 1000 >= SHORTEST_HOURS * 3_600)) continue;
    // Tomorrow's is listed beside today's; the one that ends first is the one meant.
    if (!spans.has(span) || spans.get(span).end > end) spans.set(span, { span, id, end, title: String(event.metadata.title) });
  }
  return [...spans.values()].sort((a, b) => a.end - b.end);
}

/// Cover for a trade, one offer for each span that has a level for it, and the one to show
/// first: the week when it has a day or more left, else the longest, among those worth buying.
export async function cover({ fetchImpl = fetch, symbol, long, leverage, price, borrowPerHour = 0, liquidationPrice = null, now = Date.now() }) {
  const lev = Number(leverage);
  if (!COVER_COINS[symbol] || !(lev >= 1.1) || !(price > 0)) return { status: 400, body: { error: "A market, a side and a leverage are required.", reason: "invalid" } };
  const listed = await listedSpans({ fetchImpl, symbol, now });
  const offers = (await Promise.all(listed.map(async (span) => {
    const event = await kept(EVENTS, span.id, EVENT_MS, now, () => jupiterEvent({ fetchImpl, polymarketEventId: span.id }));
    const hours = (span.end - now / 1000) / 3_600;
    // A venue that names its own liquidation price (Phoenix) is taken at its word.
    const liquidation = liquidationPrice ?? liquidationAt({ price, leverage: lev, long, borrowPerHour, hours });
    const picked = pickLevel({ markets: event?.markets, long, price, liquidation });
    if (!picked) return null;
    const pays = sharesFor(1, picked.cost, polymarketRate(now));
    return {
      kind: "cover", span: span.span, title: span.title,
      event: span.id, market: picked.id, side: 0, label: picked.label,
      level: picked.level, liquidation: Math.round((liquidationPrice ?? liquidationAt({ price, leverage: lev, long })) * 100) / 100,
      start: Math.floor(now / 1000), end: span.end, priceToBeat: null,
      price: picked.cost, fee: JUPITER_FEE, pays: Math.floor(pays * 10_000) / 10_000,
      minimum: MIN_USD, worth: picked.cost <= DEAREST,
    };
  }))).filter(Boolean);
  if (!offers.length) {
    return listed.length
      ? { status: 404, body: { error: `No listed price sits between ${symbol} now and where a ${Math.round(lev)}x trade is liquidated. Lower leverage can be covered.`, reason: "leverage" } }
      : { status: 404, body: { error: "Cover isn't listed for this market right now.", reason: "unlisted" } };
  }
  const worth = offers.filter((o) => o.worth);
  const week = worth.find((o) => o.span === "week" && o.end - now / 1000 >= 24 * 3_600);
  const first = week ?? worth.at(-1) ?? offers.at(-1);
  return { status: 200, body: { ...first, spans: offers } };
}
