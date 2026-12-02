/// The feed: what the best traders are doing, as posts.
///
/// One stream across every venue Desk trades on, newest first: a top bettor's bet and their
/// win, a top perp trader opening and closing, a rated wallet buying a token, and the news.
/// Each post names who (a wallet, which the app shows with its name and face), what they did,
/// and what to tap to do the same.
///
///   view=pulse    the feed, rebuilt once a minute

import { leaders as betLeaders } from "./_bet-leaders.mjs";
import { leaders as perpLeaders, recentTrades } from "./_jupiter-perps.mjs";
import { ownerHistory } from "./_jupiter.mjs";
import { headlines } from "./_news.mjs";
import { sharedPosts } from "./_social.mjs";

const HOUR = 3_600, DAY = 86_400;
const BETTORS = 12, PERP_TRADERS = 10;
const KEEP = 3 * DAY;
const LIMIT = 90;

const dollars = (micro) => { const n = Number(micro); return Number.isFinite(n) ? Math.round(n / 10_000) / 100 : 0; };
const eventNumber = (eventId) => /^POLY-(\d{1,12})$/.exec(String(eventId ?? ""))?.[1] ?? null;
const imageOf = (url) => (/^https:\/\//.test(String(url ?? "")) ? String(url).replace(/ /g, "%20") : null);
const cents = (n) => Math.round(n * 100) / 100;

async function each(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await work(items[i]).catch(() => null); }
  }));
  return out;
}

/// A bettor's history as posts. Fills of one side of one market within two hours are one bet,
/// payouts on one event within ten minutes are one win, and a sale is a cash-out.
export function betPosts(owner, events, { record = null } = {}) {
  const groups = new Map();
  for (const row of Array.isArray(events) ? events : []) {
    const at = Number(row?.timestamp) || 0;
    const event = eventNumber(row?.eventId);
    const meta = row?.eventMetadata ?? {}, market = row?.marketMetadata ?? {};
    if (!event || !meta.title || !at) continue;
    let kind = null, amount = 0, pnl = null;
    if (row.eventType === "order_filled" && row.isBuy) { kind = "bet"; amount = dollars(row.totalCostUsd); }
    else if (row.eventType === "order_filled" && !row.isBuy) { kind = "cashout"; amount = dollars(row.totalCostUsd); pnl = row.realizedPnl == null ? null : dollars(row.realizedPnl); }
    else if (row.eventType === "payout_claimed") { kind = "win"; amount = dollars(row.payoutAmountUsd); pnl = row.realizedPnl == null ? null : dollars(row.realizedPnl); }
    if (!kind || !(amount > 0)) continue;
    const span = kind === "bet" ? 2 * HOUR : 600;
    const key = `${kind}:${event}:${kind === "win" ? "" : market.title ?? ""}:${Math.floor(at / span)}`;
    const had = groups.get(key);
    if (had) {
      had.amount = cents(had.amount + amount);
      if (pnl != null) had.pnl = cents((had.pnl ?? 0) + pnl);
      had.at = Math.max(had.at, at);
      continue;
    }
    const fill = Number(row.avgFillPriceUsd) / 1e6;
    groups.set(key, {
      id: `${kind}:${owner}:${key}`, kind, owner, at, amount, pnl,
      side: String(market.title ?? ""), subject: String(meta.title).trim(), image: imageOf(meta.imageUrl),
      price: kind === "bet" && fill > 0 && fill < 1 ? cents(fill) : null,
      // The exact market and side, so the app can open on the one the trader took.
      marketId: /^POLY-\d+(-[01])?$/.test(String(row.marketId ?? "")) ? String(row.marketId) : null, yes: row.isYes !== false,
      event, record,
    });
  }
  return [...groups.values()];
}

/// A perp trader's trades as posts: opening or adding to a position, and cutting or closing it.
export function perpPosts(owner, trades, { record = null } = {}) {
  const groups = new Map();
  for (const t of Array.isArray(trades) ? trades : []) {
    if (!t?.market || !(t.size > 0) || !t.at) continue;
    const kind = /increase/i.test(t.action) ? "open" : "close";
    const key = `${kind}:${t.market}:${t.side}:${Math.floor(t.at / 600)}`;
    const had = groups.get(key);
    if (had) { had.size += t.size; if (t.pnl != null && kind === "close") had.pnl = (had.pnl ?? 0) + t.pnl; continue; }
    groups.set(key, { id: `perp:${owner}:${key}`, kind, owner, at: t.at, market: t.market, side: t.side, size: t.size, price: t.price, pnl: kind === "close" ? t.pnl : null, record });
  }
  return [...groups.values()].map((p) => ({ ...p, size: Math.round(p.size), pnl: p.pnl == null ? null : cents(p.pnl) }));
}

/// A rated wallet's token trade from the Smart Money feed.
export function tokenPost(trade) {
  if (!trade?.wallet || !trade.symbol || !(trade.usd > 0)) return null;
  return {
    id: `token:${trade.id}`, kind: trade.side === "sell" ? "sell" : "buy", owner: trade.wallet, at: Math.floor(Number(trade.time) / 1000),
    amount: Math.round(trade.usd), symbol: trade.symbol, name: trade.name ?? trade.symbol, image: trade.logoURL ?? null,
    chainIndex: String(trade.chainIndex ?? ""), chainName: trade.chainName ?? null, token: trade.token,
    change24h: trade.change24h ?? null, marketCap: trade.marketCap ?? null,
    record: trade.winRate != null ? `${Math.round(trade.winRate)}% win` : null,
  };
}

const QUOTES = new Set(["SOL", "WSOL", "USDC", "USDT", "USD1", "JUPUSD"]);

/// Known traders' memecoin trades on Solana (Solana Tracker's /trades/kols), as posts. Several
/// fills of one token on one side within ten minutes are one post.
export function kolPosts(trades) {
  const groups = new Map();
  for (const t of Array.isArray(trades) ? trades : []) {
    const side = t?.type === "sell" ? "sell" : t?.type === "buy" ? "buy" : null;
    const token = side === "buy" ? t?.meta?.to : t?.meta?.from;
    const at = Math.floor(Number(t?.time) / 1000);
    if (!side || !t.wallet || !token?.address || !token.symbol || QUOTES.has(String(token.symbol).toUpperCase()) || !(t.volume > 0) || !at) continue;
    const key = `${t.wallet}:${token.address}:${side}:${Math.floor(at / 600)}`;
    const had = groups.get(key);
    if (had) { had.amount += t.volume; had.at = Math.max(had.at, at); continue; }
    groups.set(key, {
      id: `kol:${t.tx}`, kind: side, owner: t.wallet, at, amount: t.volume,
      symbol: String(token.symbol), name: token.name ?? token.symbol, image: /^https:\/\//.test(String(token.image ?? "")) ? token.image : null,
      chainIndex: "501", chainName: "Solana", token: token.address, marketCap: null,
      record: t.identity?.twitter ? `@${String(t.identity.twitter).replace(/^@+/, "")}` : null,
    });
  }
  return [...groups.values()].map((p) => ({ ...p, amount: Math.round(p.amount) }));
}

async function kolTrades({ fetchImpl, key = process.env.SOLANA_TRACKER_API_KEY }) {
  if (!key) return [];
  const response = await fetchImpl("https://data.solanatracker.io/trades/kols?minVolume=1000&limit=200&showMeta=true", { headers: { "x-api-key": key, accept: "application/json" } });
  if (!response.ok) throw new Error(`kol trades ${response.status}`);
  return kolPosts((await response.json())?.trades);
}

export function newsPost(item) {
  if (!item?.title || !item.url) return null;
  return { id: `news:${item.url}`, kind: "news", at: Math.floor(Number(item.publishedAt) / 1000), title: item.title, source: item.source, url: item.url, image: item.image ?? null, symbols: item.symbols ?? [] };
}

/// The feed from what each source gives: nothing older than three days, newest first, and no
/// more than four posts from one wallet, so one busy trader doesn't fill it.
export function compose({ bets = [], perps = [], tokens = [], news = [], shared = [], now = Date.now() }) {
  const from = now / 1000 - KEEP;
  const all = [...shared, ...bets, ...perps, ...tokens, ...news].filter((p) => p && p.at >= from && p.at <= now / 1000 + 60).sort((a, b) => b.at - a.at);
  const out = [], seen = new Map();
  for (const post of all) {
    if (post.owner && !post.shared) {
      const count = seen.get(post.owner) ?? 0;
      if (count >= 4) continue;
      seen.set(post.owner, count + 1);
    }
    out.push(post);
    if (out.length >= LIMIT) break;
  }
  return out;
}

async function heldSmartMoney(store) {
  if (!store) return [];
  const raw = await store.get("swr:smart-money").catch(() => null);
  try {
    const held = typeof raw === "string" ? JSON.parse(raw) : raw;
    return [...(held?.value?.monad ?? []), ...(held?.value?.trades ?? [])];
  } catch { return []; }
}

/// Where the built feed is kept, for the pulse view and the feed push alike.
export const PULSE_KEY = "swr:pulse:1";

export async function pulse({ fetchImpl = fetch, store = null, now = Date.now() }) {
  const [bettors, perpBoard, smart, items, shared, kols] = await Promise.all([
    betLeaders({ fetchImpl }).then((b) => b.traders.slice(0, BETTORS)).catch(() => []),
    perpLeaders({ fetchImpl, now }).then((out) => (out.status === 200 ? out.body.traders.slice(0, PERP_TRADERS) : [])).catch(() => []),
    heldSmartMoney(store),
    store ? headlines({ store, fetchImpl, now }).catch(() => []) : [],
    sharedPosts(store).catch(() => []),
    kolTrades({ fetchImpl }).catch((error) => { console.warn(`pulse: ${error.message}`); return []; }),
  ]);
  const [betRows, perpRows] = await Promise.all([
    each(bettors, 4, async (t) => betPosts(t.owner, (await ownerHistory({ fetchImpl, owner: t.owner, pages: 1, size: 40 }))?.events, { record: `${t.wins}/${t.bets} won` })),
    each(perpBoard, 4, async (t) => perpPosts(t.owner, await recentTrades({ fetchImpl, owner: t.owner }), { record: `+$${Math.round(t.pnl).toLocaleString("en-US")} this week` })),
  ]);
  return {
    posts: compose({
      bets: betRows.flat().filter(Boolean), perps: perpRows.flat().filter(Boolean),
      tokens: [...kols, ...smart.map(tokenPost).filter(Boolean)], news: (items ?? []).slice(0, 12).map(newsPost).filter(Boolean), shared, now,
    }),
  };
}

/// Whether a Desk trader's Solana account made the trade they are sharing, within the last half
/// hour, read from the venue: their bet from Jupiter's history of their bets, their perp from
/// Jupiter Perps' list of their trades. Returns the post it makes, or null.
export async function verifyShare({ fetchImpl = fetch, owner, kind, input, now = Date.now() }) {
  const since = now / 1000 - 30 * 60;
  if (kind === "bet") {
    const event = String(input?.event ?? "");
    if (!/^\d{1,12}$/.test(event)) return null;
    const read = await ownerHistory({ fetchImpl, owner, pages: 1, size: 30 }).catch(() => null);
    const posts = betPosts(owner, read?.events).filter((p) => p.kind === "bet" && p.event === event && p.at >= since);
    return posts.sort((a, b) => b.at - a.at)[0] ?? null;
  }
  const market = String(input?.market ?? "").toUpperCase();
  const posts = perpPosts(owner, await recentTrades({ fetchImpl, owner }).catch(() => [])).filter((p) => p.kind === "open" && p.market === market && p.at >= since);
  return posts.sort((a, b) => b.at - a.at)[0] ?? null;
}
