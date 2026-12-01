/// Every perp Desk can trade, once: one row per asset, on the venue that trades it most.
///
/// Jupiter, Phoenix and Perpl list some of the same assets. The person only wants "BTC", so
/// each asset goes to the venue with the most 24-hour volume, and stays there until another
/// venue has at least half again as much on two daily checks in a row, so a quiet day doesn't
/// move a market back and forth. The choice and its history are kept in Redis.
///
///   GET view=perps-all   { markets: [row], observedAt }

import { COVER_COINS } from "./_cover.mjs";
import { markets as jupiterMarkets, MAX_LEVERAGE as JUPITER_MAX } from "./_jupiter-perps.mjs";
import { createMarkets } from "./_markets.mjs";
import { markets as phoenixMarkets } from "./_phoenix.mjs";
import { redisStore } from "./_store.mjs";
import { lastGood } from "./_swr.mjs";

export const VENUES = ["jupiter", "phoenix", "perpl"];
export const SWITCH_RATIO = 1.5;
export const SWITCH_DAYS = 2;

const DESK_MAX_LEVERAGE = 50;
const num = (value) => { const n = Number(value); return Number.isFinite(n) ? n : null; };

/// Wrapped and bridged forms of one coin, by the symbol traders know it as. Anything not listed
/// matches only itself: kPEPE is a thousand PEPE, not PEPE.
const ALIASES = { WBTC: "BTC", CBBTC: "BTC", XBT: "BTC", WETH: "ETH", WSOL: "SOL", WMON: "MON" };

export function canonical(symbol) {
  const raw = String(symbol ?? "").trim().replace(/[-_/](PERP|USD|USDC|USDT)$/i, "");
  if (!raw) return null;
  const upper = raw.toUpperCase();
  return ALIASES[upper] ?? (/^k[A-Z]/.test(raw) ? `k${raw.slice(1).toUpperCase()}` : upper);
}

/// Each venue's markets as rows of one shape.
export function venueRows({ jupiter = [], phoenix = [], perpl = [] }) {
  const rows = [];
  for (const m of jupiter ?? []) {
    rows.push({ venue: "jupiter", symbol: m.symbol, name: m.name, kind: "crypto", logo: null, price: num(m.price), change: num(m.change), volume: num(m.volume) ?? 0, maxLeverage: JUPITER_MAX });
  }
  for (const m of phoenix ?? []) {
    if (m.open === false) continue;
    rows.push({ venue: "phoenix", symbol: m.symbol, name: m.name, kind: m.kind ?? "crypto", logo: m.logo ?? null, price: num(m.price), change: num(m.change), volume: num(m.volume) ?? 0, maxLeverage: num(m.maxLeverage) });
  }
  for (const m of perpl ?? []) {
    if (m.isOpen === false) continue;
    const change = num(m.change);
    rows.push({ venue: "perpl", symbol: m.name, name: m.name, kind: "crypto", logo: null, price: num(m.mark), change: change == null ? null : Math.round(change * 10_000) / 100, volume: num(m.volume24h) ?? 0, maxLeverage: num(m.maxLeverage) });
  }
  return rows.filter((r) => canonical(r.symbol));
}

const day = (now) => new Date(now).toISOString().slice(0, 10);
const yesterday = (now) => day(now - 86_400_000);

/// Which venue an asset trades on, given what each venue did in the last day and the choice so
/// far. A venue that stops listing the asset loses it at once; otherwise a challenger needs
/// SWITCH_RATIO times the current venue's volume on SWITCH_DAYS daily checks running.
export function choose(offers, held, now = Date.now()) {
  const byVolume = [...offers].sort((a, b) => b.volume - a.volume || VENUES.indexOf(a.venue) - VENUES.indexOf(b.venue));
  const best = byVolume[0];
  const today = day(now);
  if (!held || !offers.some((o) => o.venue === held.venue)) {
    return { venue: best.venue, since: today, checked: today, challenger: null, streak: 0, changed: Boolean(held) };
  }
  if (held.checked === today) return { ...held, changed: false };
  const current = offers.find((o) => o.venue === held.venue);
  const ahead = best.venue !== held.venue && best.volume >= SWITCH_RATIO * Math.max(current.volume, 1);
  if (!ahead) return { ...held, checked: today, challenger: null, streak: 0, changed: false };
  const streak = held.challenger === best.venue && held.checked === yesterday(now) ? held.streak + 1 : 1;
  if (streak >= SWITCH_DAYS) return { venue: best.venue, since: today, checked: today, challenger: null, streak: 0, changed: true };
  return { ...held, checked: today, challenger: best.venue, streak, changed: false };
}

const CHOICE = (asset) => `perps:venue:1:${asset}`;
const HISTORY = "perps:venue:1:history";

export async function unified({ jupiter, phoenix, perpl, store = null, now = Date.now() }) {
  const groups = new Map();
  for (const row of venueRows({ jupiter, phoenix, perpl })) {
    const asset = canonical(row.symbol);
    if (!groups.has(asset)) groups.set(asset, []);
    groups.get(asset).push(row);
  }
  const assets = [...groups.keys()];
  const held = store ? await store.mget(assets.map(CHOICE)).catch(() => assets.map(() => null)) : assets.map(() => null);
  const markets = [];
  const writes = [];
  assets.forEach((asset, i) => {
    const offers = groups.get(asset);
    let before = null;
    try { before = held?.[i] ? JSON.parse(held[i]) : null; } catch { before = null; }
    // Solana first: Perpl (Monad) carries an asset only when no Solana venue lists it.
    const solana = offers.filter((o) => o.venue !== "perpl");
    const choice = choose(solana.length ? solana : offers, before, now);
    const { changed, ...kept } = choice;
    if (store && JSON.stringify(kept) !== JSON.stringify(before)) writes.push(["SET", CHOICE(asset), JSON.stringify(kept)]);
    if (store && changed) writes.push(["LPUSH", HISTORY, JSON.stringify({ asset, from: before?.venue ?? null, to: kept.venue, at: now, volumes: Object.fromEntries(offers.map((o) => [o.venue, Math.round(o.volume)])) })]);
    const pick = offers.find((o) => o.venue === kept.venue);
    // The venue's own name for the asset opens its page; names and logos come from whoever has them.
    const named = offers.find((o) => o.name && o.name !== o.symbol) ?? pick;
    markets.push({
      symbol: asset,
      venueSymbol: pick.symbol,
      name: named.name,
      kind: offers.find((o) => o.venue === "phoenix")?.kind ?? pick.kind,
      logo: pick.logo ?? offers.find((o) => o.logo)?.logo ?? null,
      price: pick.price,
      change: pick.change,
      volume: Math.round(pick.volume),
      venue: pick.venue,
      maxLeverage: Math.min(DESK_MAX_LEVERAGE, pick.maxLeverage ?? 1),
      cover: Boolean(COVER_COINS[asset]) && pick.venue !== "perpl",
      alsoOn: offers.filter((o) => o.venue !== pick.venue).map((o) => ({ venue: o.venue, symbol: o.symbol, volume: Math.round(o.volume) })),
    });
  });
  if (writes.length) {
    writes.push(["LTRIM", HISTORY, "0", "199"]);
    await store.pipeline(writes).catch(() => {});
  }
  markets.sort((a, b) => b.volume - a.volume || a.symbol.localeCompare(b.symbol));
  return markets;
}

let perpl;
export async function allPerps({ fetchImpl = fetch, store = redisStore(), now = Date.now() } = {}) {
  perpl ??= createMarkets({ fetchImpl });
  const [jupiter, phoenix, monad] = await Promise.all([
    jupiterMarkets({ fetchImpl }).catch(() => []),
    phoenixMarkets({ fetchImpl }).catch(() => []),
    perpl.context().then((c) => c.markets).catch(() => []),
  ]);
  if (!jupiter.some((m) => m.price) && !phoenix.length && !monad.length) throw new Error("no venue answered");
  return unified({ jupiter: jupiter.filter((m) => m.price), phoenix, perpl: monad, store, now });
}

export async function handlePerpsAll(req, res, { fetchImpl = fetch, store = redisStore() } = {}) {
  try {
    const { value } = await lastGood(store, "swr:perps-all:1", { freshMs: 15_000, keepS: 3_600 }, () => allPerps({ fetchImpl, store }));
    res.setHeader("Cache-Control", "public, s-maxage=10, stale-while-revalidate=60");
    return res.status(200).json({ observedAt: Date.now(), markets: value });
  } catch {
    return res.status(502).json({ error: "Perps couldn't be read right now." });
  }
}
