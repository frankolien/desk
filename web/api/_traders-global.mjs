/// Top traders from every venue Desk can read a real ranking from, and what one of them has
/// open, has closed, and did inside one position.
///
///   view=top-traders                    the week's best across every source, one ranking
///   view=trader-record&address=         win rate, 7D profit, average hold, open and closed
///   view=trader-position&address=…      one position: its fills and the price around them
///
/// Perps are read from Hyperliquid's own leaderboard and fills. Token trades on Ethereum, Base,
/// BNB Chain, Solana and the rest are read from Mobula: one row per closed buy-to-flat cycle,
/// open positions with what they are worth, every swap, and candles. Known Solana traders come
/// from Solana Tracker, perps and prediction rankings from Jupiter.

import { leaderboard } from "./_jupiter.mjs";
import { MARKETS as JUPITER_MARKETS, jupiterCycles, leaders as jupiterPerpLeaders, marketHistory as jupiterHistory, openPositions as jupiterOpen, traderProfile as jupiterPerpProfile } from "./_jupiter-perps.mjs";
import { account as phoenixAccount, candles as phoenixCandles, historyOf as phoenixFills, leaders as phoenixLeaders, phoenixCycles } from "./_phoenix.mjs";
import { leaderOf, MIN_BETS } from "./_bet-leaders.mjs";
import { kolLeaders } from "./_kols.mjs";
import { redisStore } from "./_store.mjs";
import { lastGood } from "./_swr.mjs";
import { waitUntil } from "@vercel/functions";

const MOBULA = "https://api.mobula.io";
const HYPERLIQUID = "https://api.hyperliquid.xyz/info";
const HYPERLIQUID_BOARD = "https://stats-data.hyperliquid.xyz/Mainnet/leaderboard";
const DAY = 86_400_000;

const num = (value) => { const n = Number(value); return Number.isFinite(n) ? n : null; };
const cents = (value) => Math.round((num(value) ?? 0) * 100) / 100;
const ms = (value) => { const t = typeof value === "number" ? value : Date.parse(value ?? ""); return Number.isFinite(t) ? t : null; };
export const evmAddress = (value) => /^0x[0-9a-fA-F]{40}$/.test(String(value ?? ""));
export const solanaAddress = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value ?? ""));
const httpsURL = (value) => (/^https:\/\/[^\s"<>]+$/.test(String(value ?? "")) ? String(value) : null);

/// Mobula's chain ids, the name a person knows each by, and Desk's own index for the chain.
const CHAIN_NAMES = { "evm:1": "Ethereum", "evm:8453": "Base", "evm:56": "BNB Chain", "evm:42161": "Arbitrum", "evm:10": "Optimism", "evm:137": "Polygon", "evm:43114": "Avalanche", "evm:143": "Monad", "evm:59144": "Linea", "evm:130": "Unichain", "solana:solana": "Solana" };
export const chainName = (chainId, fallback = null) => CHAIN_NAMES[chainId] ?? (fallback ? String(fallback) : String(chainId ?? ""));
export const chainIndex = (chainId) => (chainId === "solana:solana" ? "501" : /^evm:\d+$/.test(String(chainId)) ? String(chainId).slice(4) : null);

async function mobula(fetchImpl, path, { key = process.env.MOBULA_API_KEY ?? process.env.MOBULA, timeoutMs = 25_000 } = {}) {
  if (!key) throw new Error("no mobula key");
  const response = await fetchImpl(`${MOBULA}${path}`, { headers: { Authorization: key, accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`mobula ${response.status}`);
  return response.json();
}

async function hyperliquid(fetchImpl, body, { timeoutMs = 15_000 } = {}) {
  const response = await fetchImpl(HYPERLIQUID, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`hyperliquid ${response.status}`);
  return response.json();
}

async function each(items, limit, work) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) { const i = next++; out[i] = await work(items[i], i).catch(() => null); }
  }));
  return out;
}

// ---------- the ranking ----------

/// Hyperliquid's board lists every account, vaults and market makers included. A trader is
/// someone who traded this week, and whose volume isn't a hundred times what they hold.
export function rankHyperliquid(rows, { limit = 25 } = {}) {
  return (Array.isArray(rows) ? rows : []).map((row) => {
    const week = Object.fromEntries(Array.isArray(row?.windowPerformances) ? row.windowPerformances : []).week ?? {};
    return { address: String(row?.ethAddress ?? "").toLowerCase(), name: String(row?.displayName ?? "").trim() || null, pnl: num(week.pnl) ?? 0, volume: num(week.vlm) ?? 0, value: num(row?.accountValue) ?? 0 };
  })
    .filter((t) => evmAddress(t.address) && t.pnl > 0 && t.volume >= 100_000 && t.value > 0 && t.volume <= t.value * 100)
    .sort((a, b) => b.pnl - a.pnl).slice(0, limit)
    .map((t) => ({ address: t.address, name: t.name, avatar: null, pnl: cents(t.pnl), source: "hyperliquid", from: "Perps on Hyperliquid", note: `${compact(t.volume)} traded` }));
}

const HYPERLIQUID_NAMES = "hl:names";

/// The names accounts gave themselves on Hyperliquid's board, kept so a profile can show one.
async function keepNames(store, rows) {
  const pairs = rows.filter((row) => evmAddress(row?.ethAddress) && String(row?.displayName ?? "").trim()).flatMap((row) => [row.ethAddress.toLowerCase(), String(row.displayName).trim().slice(0, 40)]);
  for (let i = 0; i < pairs.length; i += 400) await store.pipeline([["HSET", HYPERLIQUID_NAMES, ...pairs.slice(i, i + 400)]]);
}

export async function hyperliquidLeaders({ fetchImpl = fetch, store = null } = {}) {
  const response = await fetchImpl(HYPERLIQUID_BOARD, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`hyperliquid board ${response.status}`);
  const rows = (await response.json())?.leaderboardRows;
  const candidates = rankHyperliquid(rows);
  if (!candidates.length) throw new Error("hyperliquid board empty");
  if (store) await keepNames(store, rows).catch(() => {});
  // The board's week and an account's own last seven days can be millions apart. The account's
  // own figure is what its profile shows, so it is what ranks it here.
  const weeks = await each(candidates, 4, async (t) => accountWeek(fetchImpl, t.address, await hyperliquidSubs(fetchImpl, t.address, { store })));
  const traders = candidates.map((t, i) => (weeks[i] == null ? t : { ...t, pnl: cents(weeks[i]) })).filter((t) => t.pnl > 0).sort((a, b) => b.pnl - a.pnl);
  if (!traders.length) throw new Error("hyperliquid board empty");
  return traders;
}

const SPOT_CHAINS = [{ id: "evm:1", name: "Ethereum" }, { id: "evm:8453", name: "Base" }, { id: "evm:56", name: "BNB Chain" }];
/// Dollars, wrapped majors and staked ether change hands all day without anyone trading them.
const NOT_A_TRADE = /USD|^DAI$|^FRAX|^GHO$|EUR|BTC|ETH|^W?BNB$|^W?SOL$|^PAXG$|^XAUT$/i;
const NOT_A_PERSON = new Set(["cex", "dex", "mev", "bridge", "lending-decentralized", "derivatives", "liquid-staking", "stablecoin", "yield", "misc", "hacker"]);

/// Who made the most from tokens on one chain this week. Mobula has no such board, so it is
/// built: the chain's most traded tokens, each one's most profitable wallets that traded in
/// the last week, and then each wallet's own week, which is what ranks it.
export async function spotLeadersOn(chain, { fetchImpl = fetch, now = Date.now(), tokens = 16, candidates = 30 } = {}) {
  const pairs = await mobula(fetchImpl, `/api/1/market/blockchain/pairs?blockchain=${chain.id}&sortBy=trades_24h&sortOrder=desc&limit=100`);
  const traded = new Map();
  for (const row of Array.isArray(pairs?.data) ? pairs.data : []) {
    for (const token of [row?.pair?.token0, row?.pair?.token1]) {
      if (token?.address && !NOT_A_TRADE.test(String(token.symbol ?? "")) && !traded.has(token.address) && traded.size < tokens) traded.set(token.address, String(token.symbol ?? ""));
    }
  }
  const wallets = new Map();
  await each([...traded.keys()], 4, async (address) => {
    const body = await mobula(fetchImpl, `/api/2/token/trader-positions?address=${address}&blockchain=${chain.id}&limit=100`);
    for (const row of Array.isArray(body?.data) ? body.data : []) {
      const wallet = String(row?.walletAddress ?? "").toLowerCase();
      if (!evmAddress(wallet) || (ms(row.lastTradeAt ?? row.lastActivityAt) ?? 0) < now - 7 * DAY) continue;
      if (!(num(row.sells) > 0) || NOT_A_PERSON.has(String(row.walletMetadata?.entityType ?? ""))) continue;
      wallets.set(wallet, (wallets.get(wallet) ?? 0) + (num(row.realizedPnlUSD) ?? 0));
    }
  });
  const picked = [...wallets].sort((a, b) => b[1] - a[1]).slice(0, candidates).map(([wallet]) => wallet);
  const rated = await each(picked, 3, async (wallet) => {
    const body = await mobula(fetchImpl, `/api/2/wallet/analysis?wallet=${wallet}&blockchains=${chain.id}&period=7d`);
    const stat = body?.data?.stat ?? {};
    const pnl = num(stat.periodRealizedPnlUSD) ?? 0, trades = (num(stat.periodBuys) ?? 0) + (num(stat.periodSells) ?? 0);
    const entity = body?.data?.walletMetadata ?? {};
    // A week with no sale has taken no profit; hundreds of trades is a program, not a person.
    if (pnl <= 0 || !(num(stat.periodSells) > 0) || trades > 300 || NOT_A_PERSON.has(String(entity.entityType ?? ""))) return null;
    return { address: wallet, name: entity.entityType === "individual" || entity.entityType === "fund" ? String(entity.entityName ?? "").trim() || null : null, avatar: null, pnl: cents(pnl), source: "spot", from: `Tokens on ${chain.name}`, note: `${num(stat.periodTradingTokens) ?? 0} token${stat.periodTradingTokens === 1 ? "" : "s"} · ${trades} trades` };
  });
  return rated.filter(Boolean).sort((a, b) => b.pnl - a.pnl);
}

export async function spotLeaders({ fetchImpl = fetch, now = Date.now() } = {}) {
  const boards = await Promise.all(SPOT_CHAINS.map((chain) => spotLeadersOn(chain, { fetchImpl, now }).catch(() => null)));
  if (!boards.some(Boolean)) throw new Error("spot boards");
  return boards.filter(Boolean).flat().sort((a, b) => b.pnl - a.pnl);
}

async function kolRows({ fetchImpl, store }) {
  const { traders } = await kolLeaders({ fetchImpl, store, period: "7d", limit: 50 });
  return traders.map((t) => ({ address: t.owner, name: t.name, avatar: t.avatar, pnl: t.pnl, source: "kol", from: "Tokens on Solana", note: [t.x ? `@${t.x}` : null, t.volume ? `${compact(t.volume)} traded` : null].filter(Boolean).join(" · ") }));
}

async function jupiterPerpRows({ fetchImpl, now }) {
  const { status, body } = await jupiterPerpLeaders({ fetchImpl, now });
  if (status !== 200) throw new Error("jupiter perps");
  return body.traders.filter((t) => t.pnl > 0).map((t) => ({ address: t.owner, name: null, avatar: null, pnl: t.pnl, source: "jupiter-perps", from: "Perps on Jupiter", note: `${t.markets.join(", ")} · ${compact(t.volume)} traded` }));
}

async function phoenixRows({ fetchImpl }) {
  return (await phoenixLeaders({ fetchImpl })).map((t) => ({ address: t.owner, name: null, avatar: null, pnl: t.pnl, source: "phoenix", from: "Perps on Phoenix", note: `${compact(t.volume)} traded` }));
}

async function jupiterBetRows({ fetchImpl }) {
  const rows = await leaderboard({ fetchImpl, period: "weekly", metric: "pnl", limit: 100 });
  if (!rows) throw new Error("jupiter bets");
  // A week is short: five bets, not the month's ten, still keeps the one-bet wonders out.
  return rows.map(leaderOf).filter((t) => t.owner && t.bets >= Math.min(5, MIN_BETS) && t.pnl > 0).slice(0, 25)
    .map((t) => ({ address: t.owner, name: null, avatar: null, pnl: t.pnl, source: "jupiter-bets", from: "Predictions on Jupiter", note: `${t.wins}/${t.bets} won` }));
}

export const SOURCES = [
  // Hyperliquid's best week is in the millions: unbounded, its top fifty would be the whole list.
  { id: "hyperliquid", label: "Hyperliquid perps", freshMs: 30 * 60_000, listed: 12, version: 3, read: hyperliquidLeaders },
  // Built from some two hundred reads, which takes minutes: never while someone waits.
  { id: "spot", label: "Tokens on Ethereum, Base and BNB Chain", freshMs: 2 * 3_600_000, slow: true, read: spotLeaders },
  { id: "kol", label: "Known traders on Solana", freshMs: 15 * 60_000, listed: 15, read: kolRows },
  { id: "jupiter-perps", label: "Jupiter perps", freshMs: 15 * 60_000, listed: 10, read: jupiterPerpRows },
  { id: "phoenix", label: "Phoenix perps", freshMs: 15 * 60_000, listed: 10, read: phoenixRows },
  { id: "jupiter-bets", label: "Jupiter predictions", freshMs: 15 * 60_000, listed: 10, read: jupiterBetRows },
];

/// One ranking from many boards. A wallet on two boards is one trader: its profits add up and
/// the row says both places.
export function mergeLeaders(boards, { limit = 60 } = {}) {
  const byAddress = new Map();
  for (const row of boards.flat()) {
    const key = evmAddress(row.address) ? row.address.toLowerCase() : row.address;
    const held = byAddress.get(key);
    if (!held) { byAddress.set(key, { ...row, address: key, sources: [row.source], parts: [{ source: row.source, from: row.from, pnl: row.pnl }] }); continue; }
    held.pnl = cents(held.pnl + row.pnl);
    held.name ??= row.name; held.avatar ??= row.avatar;
    held.sources.push(row.source); held.parts.push({ source: row.source, from: row.from, pnl: row.pnl });
    held.from = held.parts.map((p, i) => (i === 0 ? p.from : p.from.charAt(0).toLowerCase() + p.from.slice(1))).join(" and ");
    held.note = null;
  }
  return [...byAddress.values()].sort((a, b) => b.pnl - a.pnl).slice(0, limit);
}

const boardKey = (source) => `swr:top:${source.version ?? 1}:${source.id}`;

/// What the rankings last said this wallet made in the week, across the boards it is on; null
/// when it is on none. A profile repeats this, so a trader's row and page give one figure.
export async function rankedWeek(store, wallet) {
  if (!store) return null;
  const boards = await Promise.all(SOURCES.map((source) => store.get(boardKey(source)).then((text) => JSON.parse(text ?? "null")?.value).catch(() => null)));
  const mine = boards.flatMap((rows) => (Array.isArray(rows) ? rows : []).filter((row) => (evmAddress(row?.address) ? row.address.toLowerCase() : row?.address) === wallet));
  return mine.length ? cents(mine.reduce((sum, row) => sum + (num(row.pnl) ?? 0), 0)) : null;
}

export async function globalLeaders({ fetchImpl = fetch, store = null, now = Date.now(), background = waitUntil } = {}) {
  const read = await Promise.all(SOURCES.map(async (source) => {
    const key = boardKey(source);
    const build = () => lastGood(store, key, { freshMs: source.freshMs, keepS: 86_400, background }, () => source.read({ fetchImpl, store, now }));
    try {
      if (source.slow && store && !(await store.get(key).catch(() => null))) {
        if (await store.set(`${key}:first`, "1", { nx: true, ex: 600 }).catch(() => false)) {
          try { background(build().catch(() => {}).finally(() => store.del(`${key}:first`).catch(() => {}))); } catch {}
        }
        return { source, rows: null };
      }
      const { value } = await build();
      return { source, rows: Array.isArray(value) ? value : [] };
    } catch { return { source, rows: null }; }
  }));
  return {
    period: "7d",
    traders: mergeLeaders(read.map((r) => (r.rows ?? []).slice(0, r.source.listed ?? 15))),
    sources: read.map((r) => ({ id: r.source.id, label: r.source.label, ok: r.rows != null, count: r.rows?.length ?? 0 })),
  };
}

function compact(value) {
  const n = Math.abs(num(value) ?? 0);
  if (n >= 1e9) return `$${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(0)}K`;
  return `$${n.toFixed(0)}`;
}

// ---------- one trader ----------

function tokenOf(token) {
  const chain = String(token?.chainId ?? "");
  return { chain, venue: chainName(chain, token?.blockchain), chainIndex: chainIndex(chain), asset: String(token?.address ?? ""), symbol: String(token?.symbol ?? "").slice(0, 24) || "?", name: String(token?.name ?? "").slice(0, 60) || null, logo: httpsURL(token?.logo) };
}

/// A closed buy-to-flat cycle from Mobula as one row of the Closed list.
export function closedSpot(entry) {
  const cycle = entry?.cycle ?? {};
  const opened = ms(cycle.entryDate), closed = ms(cycle.exitDate), bought = num(cycle.volumeBuyUSD) ?? 0, pnl = num(cycle.realizedPnlUSD);
  if (!entry?.token?.address || opened == null || closed == null || pnl == null) return null;
  return {
    kind: "spot", ...tokenOf(entry.token), side: null, leverage: null,
    pnl: cents(pnl), pct: bought > 0 ? Math.round((pnl / bought) * 10_000) / 100 : null,
    bought: cents(bought), sold: cents(cycle.volumeSellUSD), value: null,
    openedAt: opened, closedAt: closed, fills: num(cycle.swapCount) ?? 0,
  };
}

export function openSpot(row) {
  const value = num(row?.amountUSD);
  if (!row?.token?.address || !(value > 0)) return null;
  const pnl = num(row.unrealizedPnlUSD), cost = pnl == null ? null : value - pnl;
  return {
    kind: "spot", ...tokenOf(row.token), side: null, leverage: null,
    // With no buy on record the wallet was sent the token, and there is no cost to measure from.
    pnl: (num(row.buys) ?? 0) > 0 && pnl != null ? cents(pnl) : null, pct: (num(row.buys) ?? 0) > 0 && cost > 0 ? Math.round((pnl / cost) * 10_000) / 100 : null,
    bought: cents(row.volumeBuy), sold: cents(row.volumeSell), value: cents(value),
    openedAt: ms(row.firstDate), closedAt: null, fills: (num(row.buys) ?? 0) + (num(row.sells) ?? 0),
  };
}

/// A wallet's latest fills on Hyperliquid: two thousand is what one read returns, and a read
/// is dear (Hyperliquid meters each address it serves), so a wallet's fills are kept a minute
/// and a half and shared by its record and its positions. Only what is used is kept.
export async function hyperliquidFills(fetchImpl, wallet, { store = null } = {}) {
  const read = async () => {
    const fills = await hyperliquid(fetchImpl, { type: "userFills", user: wallet, aggregateByTime: true });
    if (!Array.isArray(fills)) throw new Error("hyperliquid fills");
    return fills.map(({ coin, time, side, sz, px, startPosition, closedPnl, fee, dir, hash }) => ({ coin, time, side, sz, px, startPosition, closedPnl, fee, dir, hash }));
  };
  return (await lastGood(store, `swr:hl-fills:1:${wallet}`, { freshMs: 90_000, keepS: 900 }, read)).value;
}

/// What the account made on perps this week, open positions included: the number
/// Hyperliquid's own board ranks by.
async function hyperliquidWeek(fetchImpl, wallet) {
  const windows = Object.fromEntries(await hyperliquid(fetchImpl, { type: "portfolio", user: wallet }));
  const history = windows.perpWeek?.pnlHistory;
  return Array.isArray(history) && history.length ? num(history.at(-1)?.[1]) : null;
}

/// Hyperliquid's perp dexes: the main one ("") and the builder dexes (xyz's stocks and the rest),
/// whose positions are only given when the dex is named.
async function perpDexNames(fetchImpl, store) {
  const read = async () => {
    const list = await hyperliquid(fetchImpl, { type: "perpDexs" });
    if (!Array.isArray(list)) throw new Error("hyperliquid dexes");
    return ["", ...list.filter((d) => d?.name).map((d) => String(d.name))].slice(0, 16);
  };
  try { return (await lastGood(store, "swr:hl-dexes:1", { freshMs: 3_600_000, keepS: 86_400 }, read)).value; } catch { return [""]; }
}

/// An account's perp positions on every dex, and what it holds across them. Null when the main
/// dex can't be read; a builder dex that can't be read is left out.
export async function hyperliquidState(fetchImpl, wallet, { store = null } = {}) {
  const dexes = await perpDexNames(fetchImpl, store);
  const states = await each(dexes, 4, (dex) => hyperliquid(fetchImpl, { type: "clearinghouseState", user: wallet, ...(dex ? { dex } : {}) }));
  if (states[0] == null) return null;
  return {
    accountValue: cents(states.reduce((sum, state) => sum + (num(state?.marginSummary?.accountValue) ?? 0), 0)),
    positions: states.flatMap((state) => (Array.isArray(state?.assetPositions) ? state.assetPositions : [])),
  };
}

/// A master account's sub-accounts that hold anything, biggest first. Hyperliquid's board counts
/// them as one trader with their master, and so does Desk: a master often trades only through them.
export async function hyperliquidSubs(fetchImpl, wallet, { store = null } = {}) {
  const read = async () => {
    const list = await hyperliquid(fetchImpl, { type: "subAccounts", user: wallet });
    return (Array.isArray(list) ? list : []).map((s) => ({
      address: String(s?.subAccountUser ?? "").toLowerCase(), name: String(s?.name ?? "").trim().slice(0, 30) || null,
      value: num(s?.clearinghouseState?.marginSummary?.accountValue) ?? 0,
      positions: Array.isArray(s?.clearinghouseState?.assetPositions) ? s.clearinghouseState.assetPositions : [],
    })).filter((s) => evmAddress(s.address) && (s.value > 1 || s.positions.length)).sort((a, b) => b.value - a.value);
  };
  try { return (await lastGood(store, `swr:hl-subs:1:${wallet}`, { freshMs: 60_000, keepS: 3_600 }, read)).value; } catch { return []; }
}

/// Sub-accounts whose fills and week are read: the biggest, so a master with fifty costs a few calls.
const SUBS_READ = 6;

/// The week of a master and its biggest sub-accounts together; null when the master's can't be read.
async function accountWeek(fetchImpl, wallet, subs) {
  const weeks = await each([wallet, ...subs.slice(0, SUBS_READ).map((s) => s.address)], 4, (address) => hyperliquidWeek(fetchImpl, address));
  return weeks[0] == null ? null : cents(weeks.reduce((sum, week) => sum + (week ?? 0), 0));
}

const dexOf = (coin) => (String(coin).includes(":") ? String(coin).split(":")[0] : null);
const tickerOf = (coin) => String(coin).split(":").at(-1);
/// Where a perp lives, as a person reads it: the builder dex and the sub-account, when there are any.
const perpVenue = (coin, account = null) => ["Hyperliquid", dexOf(coin), account?.name ?? null].filter(Boolean).join(" · ");

const perpFill = (fill) => /Long|Short/.test(String(fill?.dir ?? "")) && !/^@|\//.test(String(fill?.coin ?? ""));

/// Hyperliquid's fills as positions: a position opens on the first fill from flat and closes
/// on the fill that brings it back to flat (a flip closes one and opens the next). Only the
/// latest two thousand fills are read, so the oldest position may have opened before them.
export function hyperliquidCycles(fills) {
  const closed = [], open = new Map();
  const ordered = (Array.isArray(fills) ? fills : []).filter(perpFill).sort((a, b) => a.time - b.time);
  for (const fill of ordered) {
    const coin = String(fill.coin), start = num(fill.startPosition) ?? 0, size = num(fill.sz) ?? 0, price = num(fill.px) ?? 0;
    const after = start + (fill.side === "B" ? size : -size);
    const flat = (n) => Math.abs(n) < 1e-9;
    let cycle = open.get(coin);
    if (!cycle) {
      cycle = { coin, side: (flat(start) ? after : start) > 0 ? "long" : "short", openedAt: flat(start) ? fill.time : null, closedAt: null, pnl: 0, peak: 0, fills: [] };
      open.set(coin, cycle);
    }
    cycle.pnl += (num(fill.closedPnl) ?? 0) - (num(fill.fee) ?? 0);
    cycle.peak = Math.max(cycle.peak, Math.abs(start) * price, Math.abs(after) * price);
    const label = flat(start) ? "Opened" : flat(after) || Math.sign(after) !== Math.sign(start) ? "Closed" : Math.abs(after) > Math.abs(start) ? "Added" : "Reduced";
    cycle.fills.push({ at: fill.time, label, side: fill.side === "B" ? "buy" : "sell", usd: cents(size * price), amount: size, price, tx: /^0x[0-9a-f]{64}$/.test(String(fill.hash)) && !/^0x0+$/.test(fill.hash) ? fill.hash : null });
    if (flat(after) || (!flat(start) && Math.sign(after) !== Math.sign(start))) {
      cycle.closedAt = fill.time;
      closed.push(cycle);
      open.delete(coin);
      if (!flat(after)) open.set(coin, { coin, side: after > 0 ? "long" : "short", openedAt: fill.time, closedAt: null, pnl: 0, peak: Math.abs(after) * price, fills: [{ at: fill.time, label: "Opened", side: fill.side === "B" ? "buy" : "sell", usd: cents(Math.abs(after) * price), amount: Math.abs(after), price, tx: null }] });
    }
  }
  return { closed, open };
}

/// A master's fills and its biggest sub-accounts', each made into positions of its own (a position
/// belongs to one account) and tagged with the sub-account it is in. Null when the master's own
/// fills can't be read.
export async function hyperliquidBook(fetchImpl, wallet, { store = null, subs = [] } = {}) {
  const accounts = [{ address: wallet, account: null }, ...subs.slice(0, SUBS_READ).map((s) => ({ address: s.address, account: { address: s.address, name: s.name ?? `${s.address.slice(0, 6)}…${s.address.slice(-4)}` } }))];
  const reads = await each(accounts, 4, (a) => hyperliquidFills(fetchImpl, a.address, { store }));
  if (reads[0] == null) return null;
  const book = { closed: [], open: new Map(), byAccount: new Map(), fills: [] };
  accounts.forEach((a, i) => {
    const cycles = hyperliquidCycles(reads[i] ?? []);
    for (const cycle of [...cycles.closed, ...cycles.open.values()]) cycle.account = a.account;
    book.closed.push(...cycles.closed);
    for (const [coin, cycle] of cycles.open) book.open.set(`${a.address}:${coin}`, cycle);
    book.byAccount.set(a.address, cycles.open);
    book.fills.push(...(reads[i] ?? []));
  });
  return book;
}

/// Every open perp of a master and its sub-accounts: the master's on every dex, a sub-account's on
/// the main dex (what Hyperliquid hands back with the list of sub-accounts).
function openPerps(wallet, state, subs, book) {
  const cyclesOf = (address) => book?.byAccount.get(address) ?? new Map();
  return [
    ...(state?.positions ?? []).map((entry) => openPerp(entry, cyclesOf(wallet))),
    ...subs.flatMap((s) => s.positions.map((entry) => openPerp(entry, cyclesOf(s.address), { address: s.address, name: s.name ?? `${s.address.slice(0, 6)}…${s.address.slice(-4)}` }))),
  ].filter(Boolean);
}

const perpRow = (cycle) => ({
  kind: "perp", chain: "hyperliquid", venue: perpVenue(cycle.coin, cycle.account), chainIndex: null, asset: cycle.coin, symbol: tickerOf(cycle.coin), name: null, logo: null,
  side: cycle.side, leverage: null, pnl: cents(cycle.pnl), pct: cycle.peak > 0 ? Math.round((cycle.pnl / cycle.peak) * 10_000) / 100 : null,
  bought: null, sold: null, value: cents(cycle.peak), openedAt: cycle.openedAt, closedAt: cycle.closedAt, fills: cycle.fills.length,
});

/// An open Phoenix position as a row of the Open list.
const openPhoenix = (p) => ({
  kind: "perp", chain: "phoenix", venue: "Phoenix", chainIndex: null, asset: p.symbol, symbol: p.symbol, name: p.name, logo: p.logo,
  side: p.side, leverage: p.leverage, pnl: cents(p.pnl), pct: p.pnlPercent, bought: null, sold: null,
  value: cents(p.value ?? (p.mark ?? 0) * p.size), entry: p.entry, liquidation: p.liquidation, openedAt: null, closedAt: null, fills: 0,
});

function openPerp(entry, cycles, account = null) {
  const p = entry?.position ?? {};
  const size = num(p.szi), value = num(p.positionValue);
  if (!p.coin || !size || value == null) return null;
  const cycle = cycles.get(String(p.coin));
  return {
    kind: "perp", chain: "hyperliquid", venue: perpVenue(p.coin, account), chainIndex: null, asset: String(p.coin), symbol: tickerOf(p.coin), name: null, logo: null,
    side: size > 0 ? "long" : "short", leverage: num(p.leverage?.value), pnl: cents(p.unrealizedPnl), pct: num(p.returnOnEquity) == null ? null : Math.round(num(p.returnOnEquity) * 10_000) / 100,
    bought: null, sold: null, value: cents(value), entry: num(p.entryPx), liquidation: num(p.liquidationPx),
    openedAt: cycle?.openedAt ?? null, closedAt: null, fills: cycle?.fills.length ?? 0,
  };
}

/// What the closed trades say about a trader: profit taken in the last week, how many of the
/// last month's trades paid, and how long a trade is held. With nothing closed in a month the
/// last fifty trades stand in, and `window` says which.
export function statsOf(closed, now = Date.now(), { perpWeek = null, closes = [] } = {}) {
  // Perps count as the venue counts them (open positions marked to market), tokens as profit taken.
  const week = closed.filter((p) => p.closedAt >= now - 7 * DAY && (perpWeek == null || p.kind !== "perp"));
  const month = closed.filter((p) => p.closedAt >= now - 30 * DAY);
  const basis = month.length >= 3 ? month : [...closed].sort((a, b) => b.closedAt - a.closedAt).slice(0, 50);
  const held = basis.filter((p) => p.openedAt != null).map((p) => p.closedAt - p.openedAt);
  // An account that never goes flat has no closed position to judge: its closing fills stand in.
  const byFill = !basis.length && closes.length >= 3;
  const judged = byFill ? closes : basis.map((p) => p.pnl);
  return {
    pnl7d: cents(week.reduce((sum, p) => sum + p.pnl, perpWeek ?? 0)), closed7d: closed.filter((p) => p.closedAt >= now - 7 * DAY).length,
    winRate: judged.length ? Math.round((judged.filter((pnl) => pnl > 0).length / judged.length) * 1000) / 10 : null,
    avgHoldMs: held.length ? Math.round(held.reduce((a, b) => a + b, 0) / held.length) : null,
    trades: judged.length, window: byFill ? "fills" : month.length >= 3 ? "30d" : "recent",
  };
}

/// The latest moves across everything read: token swaps as Mobula names them (the token
/// bought or sold is its base), and Hyperliquid fills by what each did to the position.
export function activityOf(trades, cycles, { limit = 50 } = {}) {
  const swaps = (Array.isArray(trades) ? trades : []).map((trade) => {
    const at = num(trade?.date), usd = num(trade?.baseTokenAmountUSD);
    if (!trade?.baseToken?.address || at == null || !(usd > 0)) return null;
    // A chain's own coin comes without its chain; the other side of the swap, or the swap, has it.
    const token = tokenOf({ ...trade.baseToken, chainId: trade.baseToken.chainId ?? trade.quoteToken?.chainId, blockchain: trade.baseToken.blockchain ?? trade.blockchain });
    return { at, kind: "spot", label: trade.type === "buy" ? "Bought" : "Sold", side: trade.type === "buy" ? "buy" : "sell", usd: cents(usd), ...token };
  }).filter(Boolean);
  const fills = [...cycles.closed, ...cycles.open.values()].flatMap((cycle) => cycle.fills.map((fill) => ({
    at: fill.at, kind: "perp", label: `${fill.label} ${cycle.side}`, side: fill.side, usd: fill.usd,
    chain: "hyperliquid", venue: perpVenue(cycle.coin, cycle.account), chainIndex: null, asset: cycle.coin, symbol: tickerOf(cycle.coin), name: null, logo: null,
  })));
  return [...swaps, ...fills].sort((a, b) => b.at - a.at).slice(0, limit);
}

/// A close on Jupiter Perps as a row of the Closed list. Jupiter says what a close made and
/// when, not when the position was opened.
export function closedJupiter(trade) {
  if (trade?.pnl == null || trade.action === "Increase" || !trade.at || !trade.market) return null;
  return {
    kind: "perp", chain: "jupiter", venue: "Jupiter", chainIndex: null, asset: String(trade.market), symbol: String(trade.market), name: null, logo: null,
    side: trade.side, leverage: null, pnl: cents(trade.pnl), pct: trade.size > 0 ? Math.round((trade.pnl / trade.size) * 10_000) / 100 : null,
    bought: null, sold: null, value: cents(trade.size), openedAt: null, closedAt: trade.at * 1000, fills: 1,
  };
}

const withId = (p) => ({ ...p, id: `${p.kind}:${p.chain}:${p.asset}:${p.openedAt ?? "open"}` });

export async function traderRecord({ fetchImpl = fetch, store = null, address, now = Date.now() }) {
  const evm = evmAddress(address);
  if (!evm && !solanaAddress(address)) return null;
  const wallet = evm ? address.toLowerCase() : address;
  const history = (query) => mobula(fetchImpl, `/api/2/wallet/positions-history?wallet=${wallet}&${query}`).then((b) => (Array.isArray(b?.data) ? b.data : []));
  const perps = async () => {
    const subs = await hyperliquidSubs(fetchImpl, wallet, { store });
    const [book, state, week] = await Promise.all([
      hyperliquidBook(fetchImpl, wallet, { store, subs }).catch(() => null),
      hyperliquidState(fetchImpl, wallet, { store }).catch(() => null),
      accountWeek(fetchImpl, wallet, subs).catch(() => null),
    ]);
    return { subs, book, state, week };
  };
  const [recent, best, held, hl, swaps, named, jupiter, phoenix] = await Promise.all([
    history("sortBy=exitDate&order=desc&limit=150").catch(() => null),
    history("sortBy=realizedPnl&order=desc&limit=40").catch(() => null),
    mobula(fetchImpl, `/api/2/wallet/positions?wallet=${wallet}&onlyOpen=true&minPositionValueUSD=1&limit=60`).then((b) => (Array.isArray(b?.data) ? b.data : [])).catch(() => null),
    evm ? perps() : null,
    mobula(fetchImpl, `/api/2/wallet/trades?wallet=${wallet}&limit=40&order=desc`).then((b) => (Array.isArray(b?.data) ? b.data : [])).catch(() => null),
    evm && store ? store.hmget(HYPERLIQUID_NAMES, wallet).then((values) => values?.[0] ?? null).catch(() => null) : null,
    evm ? null : jupiterPerpProfile({ fetchImpl, owner: wallet, now }).then((r) => (r.status === 200 ? r.body : null)).catch(() => null),
    evm ? null : phoenixAccount({ fetchImpl, owner: wallet }).catch(() => null),
  ]);
  const subs = hl?.subs ?? [], state = hl?.state ?? null, perpWeek = hl?.week ?? null;
  const fills = evm ? hl?.book?.fills ?? null : [];
  // Nothing could be read at all: an error, not a trader with no trades.
  if (recent == null && best == null && held == null && (!evm || fills == null) && !phoenix?.positions?.length) throw new Error("trader record");
  const seen = new Set();
  const spotClosed = [...(recent ?? []), ...(best ?? [])].map(closedSpot).filter((p) => p && Math.abs(p.pnl) >= 0.01 && !seen.has(`${p.chain}:${p.asset}:${p.openedAt}`) && seen.add(`${p.chain}:${p.asset}:${p.openedAt}`));
  const cycles = { closed: hl?.book?.closed ?? [], open: hl?.book?.open ?? new Map() };
  const closed = [...spotClosed, ...cycles.closed.map(perpRow), ...(jupiter?.trades ?? []).map(closedJupiter).filter(Boolean)].sort((a, b) => b.closedAt - a.closedAt);
  const open = [
    ...(evm ? openPerps(wallet, state, subs, hl?.book) : []),
    ...(held ?? []).map(openSpot).filter(Boolean),
    ...(phoenix?.positions ?? []).map(openPhoenix),
  ].sort((a, b) => (b.value ?? 0) - (a.value ?? 0));
  const perpAccount = state == null && !subs.length ? null : cents((state?.accountValue ?? 0) + subs.reduce((sum, s) => sum + s.value, 0));
  const stats = statsOf(closed, now, { perpWeek: fills?.length ? perpWeek : null, closes: (fills ?? []).filter(perpFill).map((f) => num(f.closedPnl) ?? 0).filter((pnl) => pnl !== 0) });
  const ranked = await rankedWeek(store, wallet).catch(() => null);
  if (ranked != null) stats.pnl7d = ranked;
  return {
    address: wallet, name: named ? String(named) : null, stats, open: open.map(withId), closed: closed.map(withId),
    activity: activityOf(swaps, cycles),
    covers: { tokens: recent != null || best != null, holdings: held != null, perps: evm ? fills != null : jupiter != null },
    perpAccount,
    // A master's sub-accounts, which its positions and week include.
    subAccounts: subs.map(({ address, name, value }) => ({ address, name, value: cents(value) })),
  };
}

// ---------- one position ----------

const STEPS = [["1m", 60_000], ["5m", 300_000], ["15m", 900_000], ["1h", 3_600_000], ["4h", 14_400_000], ["1d", DAY], ["1w", 7 * DAY]];
const RANGES = { "1D": DAY, "1W": 7 * DAY, "1M": 30 * DAY, "3M": 90 * DAY, "1Y": 365 * DAY };

/// The stretch of time a chart shows, and the candle that gives it about two hundred points.
/// "trade" frames the position with room either side; the others end now.
export function windowFor(range, { openedAt, closedAt, now = Date.now() }) {
  let from, to;
  if (RANGES[range]) { to = now; from = now - RANGES[range]; }
  else {
    const start = openedAt ?? (closedAt ?? now) - 7 * DAY, end = closedAt ?? now;
    const pad = Math.max((end - start) * 0.35, 3 * 3_600_000);
    from = start - pad; to = Math.min(now, end + pad);
  }
  const step = STEPS.find(([, width]) => (to - from) / width <= 240) ?? STEPS.at(-1);
  return { from: Math.floor(from), to: Math.ceil(to), period: step[0], stepMs: step[1] };
}

/// Fills gathered into the dots a chart can show: one per candle and side, with what was
/// bought or sold there in all. The chart puts each dot on its line at that time.
export function marksOf(fills, stepMs) {
  const marks = new Map();
  for (const fill of fills) {
    const t = Math.floor(fill.at / stepMs) * stepMs, key = `${t}:${fill.side}`;
    const mark = marks.get(key) ?? { at: t, side: fill.side, usd: 0, count: 0, label: fill.label };
    mark.usd += fill.usd; mark.count += 1;
    marks.set(key, mark);
  }
  return [...marks.values()].map((m) => ({ ...m, usd: cents(m.usd) })).sort((a, b) => a.at - b.at);
}

/// One swap from Mobula as seen from `asset`: bought or sold, how much, and at what price.
export function spotFill(trade, asset) {
  const same = (token) => String(token?.address ?? "").toLowerCase() === asset.toLowerCase();
  const base = same(trade?.baseToken), quote = same(trade?.quoteToken);
  if (!base && !quote) return null;
  const usd = num(base ? trade.baseTokenAmountUSD : trade.quoteTokenAmountUSD), at = num(trade.date);
  if (!(usd > 0) || at == null) return null;
  // Paid for with another token, Mobula's count of this one can't be trusted (a $18,700 swap
  // came back as 158 tokens of a thirty-cent coin), so only the dollars are kept.
  const amount = base ? num(trade.baseTokenAmount) : null;
  const bought = base ? trade.type === "buy" : trade.type !== "buy";
  return { at, label: bought ? "Bought" : "Sold", side: bought ? "buy" : "sell", usd: cents(usd), amount: amount > 0 ? amount : null, price: amount > 0 ? usd / amount : null, tx: String(trade.transactionHash ?? "") || null };
}

async function spotPosition({ fetchImpl, wallet, chain, asset, at, range, now }) {
  const body = await mobula(fetchImpl, `/api/2/wallet/position-history?wallet=${wallet}&asset=${asset}&blockchain=${encodeURIComponent(chain)}`);
  const cycles = Array.isArray(body?.cycles) ? body.cycles : Array.isArray(body?.data?.cycles) ? body.data.cycles : [];
  const token = body?.token ?? body?.data?.token;
  if (!token?.address || !cycles.length) return null;
  const cycle = (at != null && cycles.find((c) => Math.abs((ms(c.entryDate) ?? 0) - at) < 2_000)) || (at == null && cycles.find((c) => c.isOpen)) || cycles.at(-1);
  const openedAt = ms(cycle.entryDate), closedAt = cycle.isOpen ? null : ms(cycle.exitDate);
  const frame = windowFor(range, { openedAt, closedAt, now });
  const [trades, candles] = await Promise.all([
    mobula(fetchImpl, `/api/2/wallet/trades?wallet=${wallet}&tokenAddress=${asset}&blockchains=${encodeURIComponent(chain)}&from=${openedAt - 1_000}&to=${(closedAt ?? now) + 1_000}&order=desc&limit=100`).then((b) => (Array.isArray(b?.data) ? b.data : [])).catch(() => []),
    mobula(fetchImpl, `/api/2/token/ohlcv-history?address=${asset}&chainId=${encodeURIComponent(chain)}&period=${frame.period}&from=${frame.from}&to=${frame.to}&amount=400`).then((b) => (Array.isArray(b?.data) ? b.data : [])).catch(() => []),
  ]);
  const fills = trades.map((t) => spotFill(t, asset)).filter(Boolean).sort((a, b) => b.at - a.at);
  const bought = num(cycle.volumeBuyUSD) ?? 0, realized = num(cycle.realizedPnlUSD) ?? 0, unrealized = num(cycle.unrealizedPnlUSD) ?? 0;
  const value = cycle.isOpen ? (num(cycle.remainingBalance) ?? 0) * (num(cycle.currentPriceUSD) ?? num(token.priceUSD) ?? 0) : null;
  const pnl = cycle.isOpen ? unrealized : realized;
  return {
    position: withId({
      kind: "spot", ...tokenOf(token), side: null, leverage: null, pnl: cents(pnl), pct: bought > 0 ? Math.round((pnl / bought) * 10_000) / 100 : null,
      bought: cents(bought), sold: cents(cycle.volumeSellUSD), value: value == null ? null : cents(value), realized: cents(realized),
      avgBuy: num(cycle.avgBuyPriceUSD), avgSell: num(cycle.avgSellPriceUSD), openedAt, closedAt, fills: num(cycle.swapCount) ?? fills.length,
    }),
    price: num(token.priceUSD), fills, marks: marksOf(fills.filter((f) => f.at >= frame.from && f.at <= frame.to), frame.stepMs),
    // Mobula hands back the candles before the window too; the chart is the window.
    line: candles.map((c) => [num(c.t), num(c.c)]).filter(([t, c]) => t != null && c != null && t >= frame.from - frame.stepMs),
    range, period: frame.period, shownFills: fills.length,
  };
}

async function perpPosition({ fetchImpl, store, wallet, coin, at, closed, range, now }) {
  const subs = await hyperliquidSubs(fetchImpl, wallet, { store });
  const [book, state] = await Promise.all([
    hyperliquidBook(fetchImpl, wallet, { store, subs }),
    hyperliquidState(fetchImpl, wallet, { store }).catch(() => null),
  ]);
  if (!book) throw new Error("hyperliquid fills");
  const cycles = { closed: book.closed.filter((c) => c.coin === coin), open: [...book.open.values()].filter((c) => c.coin === coin) };
  const lives = openPerps(wallet, state, subs, book).filter((p) => p.asset === coin);
  // A position that was open before the oldest fill has no opening time: its close names it.
  const cycle = at != null ? [...cycles.closed, ...cycles.open].find((c) => c.openedAt === at)
    : closed != null ? cycles.closed.find((c) => c.closedAt === closed)
    : cycles.open[0] ?? cycles.closed.sort((a, b) => a.closedAt - b.closedAt).at(-1);
  const live = lives.find((p) => p.venue === perpVenue(coin, cycle?.account)) ?? lives[0] ?? null;
  if (!cycle && !live) return null;
  const closedAt = cycle?.closedAt ?? null, openedAt = cycle?.openedAt ?? cycle?.fills[0]?.at ?? null;
  const frame = windowFor(range, { openedAt, closedAt, now });
  // Hyperliquid has no candle coarser than its list and none finer than a minute; the names match.
  const candles = await hyperliquid(fetchImpl, { type: "candleSnapshot", req: { coin, interval: frame.period, startTime: frame.from, endTime: frame.to } }).catch(() => []);
  const list = [...(cycle?.fills ?? [])].sort((a, b) => b.at - a.at);
  const line = (Array.isArray(candles) ? candles : []).map((c) => [num(c.t), num(c.c)]).filter(([t, c]) => t != null && c != null);
  return {
    position: withId(closedAt == null && live ? live : perpRow(cycle)),
    price: line.at(-1)?.[1] ?? null, fills: list, marks: marksOf(list.filter((f) => f.at >= frame.from && f.at <= frame.to), frame.stepMs),
    line, range, period: frame.period, shownFills: list.length,
  };
}

/// The position a page asks for: the one opened at `at`, or closed at `closed`, or else the
/// largest still open, or else the latest closed.
export function pickCycle(cycles, { at = null, closed = null, side = null } = {}) {
  const mine = side ? cycles.filter((c) => c.side === side) : cycles;
  if (at != null) return mine.find((c) => c.openedAt === at) ?? null;
  if (closed != null) return mine.find((c) => c.closedAt === closed) ?? null;
  return mine.filter((c) => c.closedAt == null).sort((a, b) => b.peak - a.peak)[0] ?? [...mine].sort((a, b) => b.closedAt - a.closedAt)[0] ?? null;
}

/// A Solana venue's position as the page reads it: the cycle, and while it is open what the
/// venue says it is worth now (`live.value` is the position's size in dollars).
function venuePosition(cycle, live, { chain, venue }) {
  return withId({
    kind: "perp", chain, venue, chainIndex: null, asset: cycle.market, symbol: cycle.market, name: live?.name ?? null, logo: live?.logo ?? null,
    side: cycle.side, leverage: live?.leverage ?? null, pnl: cents(live ? live.pnl : cycle.pnl),
    pct: live ? live.pnlPercent ?? null : cycle.peak > 0 ? Math.round((cycle.pnl / cycle.peak) * 10_000) / 100 : null,
    bought: null, sold: null, value: cents(live ? live.value : cycle.peak), entry: live?.entry ?? null, liquidation: live?.liquidation ?? null,
    openedAt: firstFill(cycle), closedAt: cycle.closedAt, fills: cycle.fills.length,
  });
}

const hyperliquidLine = (fetchImpl, coin, frame) => hyperliquid(fetchImpl, { type: "candleSnapshot", req: { coin, interval: frame.period, startTime: frame.from, endTime: frame.to } })
  .then((rows) => (Array.isArray(rows) ? rows : []).map((c) => [num(c.t), num(c.c)]).filter(([t, c]) => t != null && c != null)).catch(() => []);

function pageOf(position, cycle, line, frame, range) {
  const fills = [...cycle.fills].sort((a, b) => b.at - a.at);
  return {
    position, price: line.at(-1)?.[1] ?? null, fills, marks: marksOf(fills.filter((f) => f.at >= frame.from && f.at <= frame.to), frame.stepMs),
    line, range, period: frame.period, shownFills: fills.length,
  };
}

const firstFill = (cycle) => cycle.openedAt ?? (cycle.fills.length ? Math.min(...cycle.fills.map((f) => f.at)) : null);

/// A Jupiter Perps position: its trades on the market, and the coin's price from Hyperliquid
/// (Jupiter keeps no candles; both follow the same coin).
async function jupiterPosition({ fetchImpl, wallet, market, at, closed, side, range, now }) {
  const [trades, live] = await Promise.all([jupiterHistory({ fetchImpl, owner: wallet, market }), jupiterOpen({ fetchImpl, owner: wallet }).catch(() => null)]);
  if (trades == null) throw new Error("jupiter trades");
  const lives = (live ?? []).filter((p) => p.market === market);
  const cycle = pickCycle(jupiterCycles(trades, lives), { at, closed, side });
  if (!cycle) return null;
  const held = cycle.closedAt == null ? lives.find((p) => p.id === cycle.position) ?? lives.find((p) => p.side === cycle.side) ?? null : null;
  const frame = windowFor(range, { openedAt: firstFill(cycle), closedAt: cycle.closedAt, now });
  const line = await hyperliquidLine(fetchImpl, market, frame);
  return pageOf(venuePosition(cycle, held && { ...held, value: held.size }, { chain: "jupiter", venue: "Jupiter" }), cycle, line, frame, range);
}

/// A Phoenix position: the trader's fills on the market and sub-account, and Phoenix's candles.
async function phoenixPosition({ fetchImpl, wallet, market, at, closed, side, range, now }) {
  const [fills, account] = await Promise.all([phoenixFills(fetchImpl, wallet), phoenixAccount({ fetchImpl, owner: wallet }).catch(() => null)]);
  if (fills == null) throw new Error("phoenix fills");
  const cycles = phoenixCycles(fills);
  const cycle = pickCycle([...cycles.closed, ...cycles.open].filter((c) => c.market === market), { at, closed, side });
  if (!cycle) return null;
  const held = cycle.closedAt == null ? (account?.positions ?? []).find((p) => p.symbol === market && (p.subaccount ?? 0) === cycle.subaccount) ?? null : null;
  const frame = windowFor(range, { openedAt: firstFill(cycle), closedAt: cycle.closedAt, now });
  // Phoenix has no weekly candle; a long stretch is drawn in days.
  const [interval, stepMs] = frame.period === "1w" ? ["1d", DAY] : [frame.period, frame.stepMs];
  const bars = await phoenixCandles({ fetchImpl, symbol: market, interval, count: Math.ceil((frame.to - frame.from) / stepMs) + 2, now: frame.to }).catch(() => []);
  const line = bars.map((b) => [num(b.t) * 1000, num(b.c)]).filter(([t, c]) => Number.isFinite(t) && c != null && t >= frame.from - stepMs);
  return pageOf(venuePosition(cycle, held && { ...held, value: held.size * (held.mark ?? held.entry ?? 0) }, { chain: "phoenix", venue: "Phoenix" }), cycle, line, frame, range);
}

export async function traderPosition({ fetchImpl = fetch, store = null, address, kind, chain, asset, at = null, closed = null, side = null, range = "trade", now = Date.now() }) {
  const wallet = evmAddress(address) ? address.toLowerCase() : address;
  if (kind === "perp" && chain === "jupiter") return solanaAddress(wallet) && Object.hasOwn(JUPITER_MARKETS, String(asset)) ? jupiterPosition({ fetchImpl, wallet, market: String(asset), at, closed, side, range, now }) : null;
  if (kind === "perp" && chain === "phoenix") return solanaAddress(wallet) && /^[A-Za-z0-9]{1,16}$/.test(String(asset)) ? phoenixPosition({ fetchImpl, wallet, market: String(asset), at, closed, side, range, now }) : null;
  if (kind === "perp") return evmAddress(wallet) && /^[A-Za-z0-9:]{1,24}$/.test(String(asset)) ? perpPosition({ fetchImpl, store, wallet, coin: String(asset), at, closed, range, now }) : null;
  if (!/^(evm:\d{1,9}|solana:solana)$/.test(String(chain)) || !(evmAddress(asset) || solanaAddress(asset))) return null;
  return spotPosition({ fetchImpl, wallet, chain: String(chain), asset: String(asset), at, range, now });
}

// ---------- the routes ----------

export const TRADER_VIEWS = ["top-traders", "trader-record", "trader-position"];

export async function handleTraders(req, res, { fetchImpl = fetch, store = redisStore() } = {}) {
  const view = String(req.query.view);
  try {
    if (view === "top-traders") {
      const value = await globalLeaders({ fetchImpl, store });
      if (!value.traders.length) return res.status(502).json({ error: "The ranking couldn't be read right now." });
      res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=600");
      return res.status(200).json({ observedAt: Date.now(), ...value });
    }
    const address = String(req.query.address ?? "");
    if (!evmAddress(address) && !solanaAddress(address)) return res.status(400).json({ error: "A wallet address is required." });
    const wallet = evmAddress(address) ? address.toLowerCase() : address;
    if (view === "trader-record") {
      const { value, stale } = await lastGood(store, `swr:trader-record:4:${wallet}`, { freshMs: 60_000, keepS: 3_600 }, () => traderRecord({ fetchImpl, store, address: wallet }));
      res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
      return res.status(200).json({ observedAt: Date.now(), stale, ...value });
    }
    if (view === "trader-position") {
      const kind = req.query.kind === "perp" ? "perp" : "spot";
      const chain = String(req.query.chain ?? ""), asset = String(req.query.asset ?? "");
      const stamp = (value) => (/^\d{10,14}$/.test(String(value ?? "")) ? Number(value) : null);
      const at = stamp(req.query.at), closed = stamp(req.query.closed);
      const range = ["1D", "1W", "1M", "3M", "1Y"].includes(String(req.query.range)) ? String(req.query.range) : "trade";
      const side = ["long", "short"].includes(req.query.side) ? req.query.side : null;
      const key = `swr:trader-position:3:${wallet}:${kind}:${chain}:${asset}:${at ?? closed ?? "open"}:${range}${side ? `:${side}` : ""}`.slice(0, 220);
      const { value } = await lastGood(store, key, { freshMs: 45_000, keepS: 900 }, () => traderPosition({ fetchImpl, store, address: wallet, kind, chain, asset, at, closed, side, range }));
      if (!value) return res.status(404).json({ error: "That position isn't on record." });
      res.setHeader("Cache-Control", "public, s-maxage=20, stale-while-revalidate=120");
      return res.status(200).json({ observedAt: Date.now(), ...value });
    }
    return res.status(404).json({ error: "Not found." });
  } catch {
    return res.status(502).json({ error: "Traders couldn't be read right now." });
  }
}
