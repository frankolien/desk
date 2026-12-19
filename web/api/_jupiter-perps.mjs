/// Perpetuals on Solana through Jupiter Perps, signed on the phone.
///
/// Like bets, nothing here holds a key or moves money: opening and closing hand back a
/// transaction for the owner to sign, and a second route sends it. Collateral is the dollars on
/// the predictions side (USDC); a long is held in the coin itself, which Jupiter swaps into
/// inside the trade, and a close pays out in USDC.
///
///   GET  view=perps&owner=      the markets, and the owner's dollars and open positions
///   POST view=perp-open         { owner, market, side, usd, leverage } → a trade to sign
///   POST view=perp-close        { owner, position } → closing it whole, to sign
///   POST view=perp-send         { transaction, action } → sent
///   GET  view=perp-market&market=   the pool behind a market (who's long, who's short, rates)
///                               and this week's top traders on it
///   GET  view=perp-holders&market=   open positions on a market among its top traders this week
///   GET  view=perp-leaders       this week's best Jupiter Perps traders across BTC, ETH and SOL
///   GET  view=perp-trader&owner=   a wallet's Jupiter Perps record: 7 and 30 day profit, win
///                               rate and volume from its closes, recent trades, open positions
///   GET  view=perp-protect&market=&side=   the Up or Down window that pays if the coin goes
///                               against the trade, priced at what a stake would buy
///   GET  view=perp-protect&market=&side=&leverage=   liquidation cover instead (_cover.mjs):
///                               the level that pays if the coin touches the trade's
///                               liquidation price, for each span it is listed for

import { JUPITER_FEE, polymarketRate, sharesFor } from "./_fairodds.mjs";
import { MIN_USD, USDC, holdings, jupiterEvent, resolveSide } from "./_jupiter.mjs";
import { protectionWindow } from "./_predictions.mjs";
import { cover } from "./_cover.mjs";
import { expect, landed } from "./_usage.mjs";
import { inspectTransaction } from "./_solana-tx.mjs";
import { solanaRpc } from "./_solana.mjs";
import { redisStore } from "./_store.mjs";
import { waitUntil } from "@vercel/functions";

export const PERPS = "https://perps-api.jup.ag/v1";
export const PERPS_PROGRAM = "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";

export const MARKETS = {
  BTC: { name: "Bitcoin", mint: "3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh" },
  ETH: { name: "Ethereum", mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs" },
  SOL: { name: "Solana", mint: "So11111111111111111111111111111111111111112" },
};
const BY_MINT = new Map(Object.entries(MARKETS).map(([symbol, m]) => [m.mint, symbol]));

/// Jupiter's floor for collateral, and Desk's ceiling on leverage (Jupiter allows 250x).
export const MIN_COLLATERAL = 10;
export const MAX_LEVERAGE = 50;

const solanaAddress = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value ?? ""));
const refusal = (status, error, reason) => ({ status, body: { error, reason } });
const num = (value) => { const n = Number(value); return Number.isFinite(n) ? n : null; };

async function call(fetchImpl, path, { method = "GET", body, timeoutMs = 10_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(PERPS + path, {
      method, signal: controller.signal,
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, json };
  } finally {
    clearTimeout(timer);
  }
}

const DOVES = "DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e";
const ED25519 = "Ed25519SigVerify111111111111111111111111111";
const ASSOCIATED_TOKEN = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

/// Why a transaction isn't a perp trade for `owner`, or null when it is one.
///
/// Jupiter builds two shapes. A request, which its keeper fills later: the owner alone signs
/// and only Jupiter Perps runs. And an instant trade, for an account that can pay: Jupiter's
/// keeper and its own signer co-sign, its oracle (Doves, with a signature check) is updated
/// in the same transaction, and a long first makes the owner's account for the coin and may
/// close a wrapped-SOL one after.
///
/// The owner's signature covers every instruction, so each one is held to what it may do:
/// Perps and the oracle are Jupiter's own programs; the token programs, which could move
/// anything the owner holds, may only make an account that belongs to the owner or close one
/// back to the owner. Anything else, and nothing is handed over to sign.
export function tradeRefusal(transaction, owner) {
  let seen;
  try { seen = inspectTransaction(Buffer.from(transaction, "base64")); } catch { return "it can't be read"; }
  if (seen.feePayer !== owner) return "the owner doesn't pay for it";
  if (seen.signers.length > 3) return `it has ${seen.signers.length} signers`;
  let trades = false;
  for (const ix of seen.instructions) {
    const data = ix.data;
    if (ix.program === COMPUTE_BUDGET || ix.program === DOVES) continue;
    if (ix.program === PERPS_PROGRAM) { trades ||= ix.accounts.includes(owner); continue; }
    if (ix.program === ED25519) { if (ix.accounts.length) return "its signature check names accounts"; continue; }
    if (ix.program === ASSOCIATED_TOKEN) {
      // Create, or create if missing: paid for by the owner, and the owner's.
      if (data.length > 1 || (data[0] ?? 0) > 1 || ix.accounts[0] !== owner || ix.accounts[2] !== owner) return "it makes an account that isn't the owner's";
      continue;
    }
    if (ix.program === TOKEN) {
      // CloseAccount, with what was in it going back to the owner.
      if (data.length !== 1 || data[0] !== 9 || ix.accounts[1] !== owner || ix.accounts[2] !== owner) return "it moves tokens";
      continue;
    }
    return `it calls ${ix.program}`;
  }
  return trades ? null : "it doesn't trade for the owner";
}

export const checkTrade = (transaction, owner) => tradeRefusal(transaction, owner) === null;

export function summarizePosition(p) {
  return {
    id: String(p?.positionPubkey ?? ""),
    market: BY_MINT.get(p?.marketMint) ?? null,
    side: p?.side === "short" ? "short" : "long",
    size: num(p?.size) ?? 0,
    collateral: num(p?.collateral) ?? 0,
    leverage: num(p?.leverage) ?? 0,
    entry: num(p?.entryPrice),
    mark: num(p?.markPrice),
    liquidation: num(p?.liquidationPrice),
    pnl: num(p?.pnlAfterFeesUsd) ?? 0,
    pnlPercent: num(p?.pnlChangePctAfterFees) ?? 0,
    value: num(p?.value) ?? 0,
    fees: num(p?.totalFeesUsd) ?? 0,
    opened: num(p?.createdTime),
  };
}

export async function markets({ fetchImpl = fetch } = {}) {
  return Promise.all(Object.entries(MARKETS).map(async ([symbol, m]) => {
    const { ok, json } = await call(fetchImpl, `/market-stats?mint=${m.mint}`).catch(() => ({ ok: false }));
    return {
      symbol, name: m.name,
      price: ok ? num(json?.price) : null,
      change: ok ? num(json?.priceChange24H) : null,
      high: ok ? num(json?.priceHigh24H) : null,
      low: ok ? num(json?.priceLow24H) : null,
      volume: ok ? num(json?.volume) : null,
    };
  }));
}

export async function openPositions({ fetchImpl = fetch, owner }) {
  const { ok, json } = await call(fetchImpl, `/positions?walletAddress=${owner}`);
  if (!ok) return null;
  return (Array.isArray(json?.dataList) ? json.dataList : []).map(summarizePosition).filter((p) => p.id && p.market);
}

export async function overview({ fetchImpl = fetch, owner }) {
  const list = await markets({ fetchImpl });
  if (!owner) return { status: 200, body: { markets: list, maxLeverage: MAX_LEVERAGE, minimum: MIN_COLLATERAL } };
  if (!solanaAddress(owner)) return refusal(400, "A Solana address is required.", "invalid");
  const [held, positions] = await Promise.all([holdings({ fetchImpl, owner }), openPositions({ fetchImpl, owner })]);
  return {
    status: 200,
    body: { markets: list, maxLeverage: MAX_LEVERAGE, minimum: MIN_COLLATERAL, usdc: held ? Math.floor(held.usdc * 100) / 100 : null, sol: held?.sol ?? null, positions: positions ?? [] },
  };
}

export async function open({ fetchImpl = fetch, owner, market, side, usd, leverage }) {
  const m = MARKETS[String(market ?? "").toUpperCase()];
  if (!solanaAddress(owner) || !m || !["long", "short"].includes(side)) return refusal(400, "A market, a side and an owner are required.", "invalid");
  const amount = Math.floor(Number(usd) * 1e6);
  if (!(amount >= MIN_COLLATERAL * 1e6)) return refusal(400, `The smallest trade is $${MIN_COLLATERAL}.`, "small");
  const lev = Math.round(Number(leverage) * 10) / 10;
  if (!(lev >= 1.1 && lev <= MAX_LEVERAGE)) return refusal(400, `Leverage runs from 1.1x to ${MAX_LEVERAGE}x.`, "leverage");
  const { ok, json } = await call(fetchImpl, "/positions/increase", {
    method: "POST",
    body: {
      walletAddress: owner, marketMint: m.mint, side, inputMint: USDC,
      collateralMint: side === "long" ? m.mint : USDC,
      collateralTokenDelta: String(amount), leverage: lev.toFixed(1), maxSlippageBps: "200",
    },
  });
  if (!ok || !json?.serializedTxBase64) return refusal(502, json?.message || "Jupiter couldn't build this trade.", json?.code || "unavailable");
  const wrong = tradeRefusal(json.serializedTxBase64, owner);
  if (wrong) { console.warn(`perp open refused: ${wrong}`); return { status: 502, body: { error: "The trade didn't match what was asked. Nothing was signed.", reason: "mismatch", detail: wrong } }; }
  const q = json.quote ?? {};
  return {
    status: 200,
    body: {
      transaction: json.serializedTxBase64,
      action: "increase-position",
      position: json.positionPubkey ?? null,
      quote: {
        entry: num(q.entryPriceUsd), liquidation: num(q.liquidationPriceUsd), size: num(q.positionSizeUsd),
        collateral: num(q.positionCollateralSizeUsd), leverage: num(q.leverage),
        fee: (num(q.openFeeUsd) ?? 0) + (num(q.priceImpactFeeUsd) ?? 0),
      },
    },
  };
}

export async function close({ fetchImpl = fetch, owner, position }) {
  if (!solanaAddress(owner) || !solanaAddress(position)) return refusal(400, "A position is required.", "invalid");
  const held = await openPositions({ fetchImpl, owner });
  const closing = held?.find((p) => p.id === position);
  if (!closing) return refusal(404, "That position isn't open.", "missing");
  const { ok, json } = await call(fetchImpl, "/positions/decrease", {
    method: "POST",
    body: { positionPubkey: position, desiredMint: USDC, entirePosition: true, collateralUsdDelta: "0", sizeUsdDelta: "0", maxSlippageBps: "200" },
  });
  if (!ok || !json?.serializedTxBase64) return refusal(502, json?.message || "Jupiter couldn't close this now.", json?.code || "unavailable");
  const wrong = tradeRefusal(json.serializedTxBase64, owner);
  if (wrong) { console.warn(`perp close refused: ${wrong}`); return { status: 502, body: { error: "The close didn't match what was asked. Nothing was signed.", reason: "mismatch", detail: wrong } }; }
  const q = json.quote ?? {};
  return {
    status: 200,
    body: {
      transaction: json.serializedTxBase64,
      action: "decrease-position",
      market: closing.market,
      size: closing.size,
      quote: { receive: num(q.transferAmountUsd), pnl: num(q.pnlAfterFeesUsd), fee: num(q.feeUsd) },
    },
  };
}

export async function send({ fetchImpl = fetch, transaction, action }) {
  if (typeof transaction !== "string" || !/^[A-Za-z0-9+/]{100,4000}={0,2}$/.test(transaction) || !["increase-position", "decrease-position"].includes(action)) {
    return refusal(400, "A signed trade is required.", "invalid");
  }
  try {
    const { ok, json } = await call(fetchImpl, "/transaction/execute", { method: "POST", timeoutMs: 30_000, body: { action, serializedTxBase64: transaction } });
    if (!ok || !json?.txid) return refusal(502, json?.message || "Solana didn't take this. Nothing was spent.", "rejected");
    return { status: 200, body: { signature: String(json.txid) } };
  } catch {
    return refusal(504, "This is taking longer than usual. Check your positions before trying again.", "unknown");
  }
}

/// A market's side of the pool. Jupiter has no order book: trades fill against the JLP pool at
/// the oracle's price, so where a book would be, this says how the pool is positioned. Longs
/// are the coin the pool has locked for them at today's price; shorts are their total size.
export function poolSide(custody, pool, price) {
  const raw = num(custody?.aumTokenAmount);
  const shown = num(custody?.aumTokenAmountFormatted);
  const unit = raw && shown ? raw / shown : null;
  const long = unit && price ? (num(custody?.locked) ?? 0) / unit * price : null;
  const short = (num(custody?.globalShortSizes) ?? 0) / 1e6;
  return {
    long: long == null ? null : Math.round(long),
    short: Math.round(short),
    liquidity: num(custody?.aumUsdFormatted),
    utilization: num(custody?.utilizationPct),
    borrowLong: num(pool?.longBorrowRatePercent),
    borrowShort: num(pool?.shortBorrowRatePercent),
    openFee: num(pool?.openFeePercent),
    maxImpact: num(pool?.maxPriceImpactFeePercent),
    fillSeconds: num(pool?.maxRequestExecutionSec),
  };
}

export async function marketDetail({ fetchImpl = fetch, market, now = Date.now() }) {
  const symbol = String(market ?? "").toUpperCase();
  const m = MARKETS[symbol];
  if (!m) return refusal(400, "A market is required.", "invalid");
  const year = new Date(now).getUTCFullYear();
  const [pool, jlp, stats, top] = await Promise.all([
    call(fetchImpl, `/pool-info?mint=${m.mint}`).catch(() => ({})),
    call(fetchImpl, "/jlp-info").catch(() => ({})),
    call(fetchImpl, `/market-stats?mint=${m.mint}`).catch(() => ({})),
    call(fetchImpl, `/top-traders?marketMint=${m.mint}&year=${year}&week=current`).catch(() => ({})),
  ]);
  const custody = (Array.isArray(jlp.json?.custodies) ? jlp.json.custodies : []).find((c) => c?.mint === m.mint);
  const traders = (Array.isArray(top.json?.topTradersByPnl) ? top.json.topTradersByPnl : []).slice(0, 10).map((t) => ({
    owner: String(t?.owner ?? ""), pnl: (num(t?.totalPnlUsd) ?? 0) / 1e6, volume: (num(t?.totalVolumeUsd) ?? 0) / 1e6,
  })).filter((t) => solanaAddress(t.owner));
  if (!pool.ok && !custody && !traders.length) return refusal(502, "Jupiter couldn't be reached right now.", "unavailable");
  return { status: 200, body: { market: symbol, pool: poolSide(custody, pool.json, num(stats.json?.price)), traders } };
}

const DAY = 86_400;

/// One trade from Jupiter's history, as a profile lists it.
export function tradeRow(t) {
  return {
    market: BY_MINT.get(t?.mint) ?? String(t?.positionName ?? "").replace(/-PERP$/, ""),
    side: t?.side === "short" ? "short" : "long",
    action: String(t?.action ?? ""),
    size: num(t?.size) ?? 0,
    price: num(t?.price),
    pnl: num(t?.pnl),
    at: num(t?.createdTime),
    tx: t?.txHash ? String(t.txHash) : null,
    position: t?.positionPubkey ? String(t.positionPubkey) : null,
  };
}

/// A wallet's latest trades, one page, newest first: for a feed, not a record.
export async function recentTrades({ fetchImpl = fetch, owner, size = 20 }) {
  if (!solanaAddress(owner)) return [];
  const { ok, json } = await call(fetchImpl, `/trades?walletAddress=${owner}&start=0&end=${size}`).catch(() => ({ ok: false }));
  return ok && Array.isArray(json?.dataList) ? json.dataList.map(tradeRow) : [];
}

/// What a wallet's closes add up to over a window: profit, how many paid, and what it traded.
export function record(trades, now, days) {
  const since = now / 1000 - days * DAY;
  const inWindow = trades.filter((t) => (t.at ?? 0) >= since);
  const closes = inWindow.filter((t) => t.pnl != null && t.action !== "Increase");
  const wins = closes.filter((t) => t.pnl > 0).length;
  return {
    pnl: Math.round(closes.reduce((sum, t) => sum + t.pnl, 0) * 100) / 100,
    closes: closes.length,
    winRate: closes.length ? Math.round((wins / closes.length) * 1000) / 1000 : null,
    volume: Math.round(inWindow.reduce((sum, t) => sum + t.size, 0)),
  };
}

/// Jupiter ranks each market's week on its own; one board adds a trader's markets together.
export async function leaders({ fetchImpl = fetch, now = Date.now() }) {
  const year = new Date(now).getUTCFullYear();
  const boards = await Promise.all(Object.entries(MARKETS).map(async ([symbol, m]) => {
    const { ok, json } = await call(fetchImpl, `/top-traders?marketMint=${m.mint}&year=${year}&week=current`).catch(() => ({ ok: false }));
    return ok ? { symbol, rows: [...(json?.topTradersByPnl ?? []), ...(json?.topTradersByVolume ?? [])], start: num(json?.startTimestamp) } : null;
  }));
  if (!boards.some(Boolean)) return refusal(502, "Jupiter couldn't be reached right now.", "unavailable");
  const byOwner = new Map();
  for (const board of boards.filter(Boolean)) {
    const seen = new Set();
    for (const row of board.rows) {
      const owner = String(row?.owner ?? "");
      // A trader can sit on both of a market's boards; count them once per market.
      if (!solanaAddress(owner) || seen.has(owner)) continue;
      seen.add(owner);
      const entry = byOwner.get(owner) ?? { owner, pnl: 0, volume: 0, markets: [] };
      entry.pnl += (num(row.totalPnlUsd) ?? 0) / 1e6;
      entry.volume += (num(row.totalVolumeUsd) ?? 0) / 1e6;
      entry.markets.push(board.symbol);
      byOwner.set(owner, entry);
    }
  }
  const traders = [...byOwner.values()]
    .map((t) => ({ ...t, pnl: Math.round(t.pnl * 100) / 100, volume: Math.round(t.volume) }))
    .sort((a, b) => b.pnl - a.pnl).slice(0, 50);
  return { status: 200, body: { since: boards.find(Boolean)?.start ?? null, traders } };
}

export async function traderProfile({ fetchImpl = fetch, owner, now = Date.now(), retryMs = 400 }) {
  if (!solanaAddress(owner)) return refusal(400, "A Solana address is required.", "invalid");
  const trades = [];
  // A hundred at a time, newest first, until a page reaches back past 30 days (five pages at most).
  for (let start = 0; start < 500; start += 100) {
    const read = () => call(fetchImpl, `/trades?walletAddress=${owner}&start=${start}&end=${start + 100}`).catch(() => ({ ok: false }));
    // Jupiter's keyless API turns some calls away when busy; one more try, a moment later.
    let { ok, json } = await read();
    if (!ok) { await new Promise((r) => setTimeout(r, retryMs)); ({ ok, json } = await read()); }
    // A history that couldn't be read is not an empty one: say so rather than show zeros.
    if (!ok && start === 0) return refusal(502, "Jupiter couldn't be reached right now.", "unavailable");
    const page = ok && Array.isArray(json?.dataList) ? json.dataList.map(tradeRow) : [];
    trades.push(...page);
    if (page.length < 100 || (page.at(-1)?.at ?? 0) < now / 1000 - 30 * DAY) break;
  }
  const positions = await openPositions({ fetchImpl, owner }).catch(() => null);
  return {
    status: 200,
    body: {
      owner,
      week: record(trades, now, 7),
      month: record(trades, now, 30),
      trades: trades.slice(0, 25),
      positions: positions ?? [],
      since: trades.length ? trades.at(-1).at : null,
    },
  };
}

/// A wallet's trades on one market, newest first, as far back as five pages reach. Null when
/// the first page can't be read.
export async function marketHistory({ fetchImpl = fetch, owner, market, pages = 5 }) {
  if (!solanaAddress(owner)) return null;
  const out = [];
  for (let start = 0; start < pages * 100; start += 100) {
    const { ok, json } = await call(fetchImpl, `/trades?walletAddress=${owner}&start=${start}&end=${start + 100}`).catch(() => ({ ok: false }));
    if (!ok) { if (start === 0) return null; break; }
    const page = Array.isArray(json?.dataList) ? json.dataList.map(tradeRow) : [];
    out.push(...page.filter((t) => t.market === market));
    if (page.length < 100) break;
  }
  return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
}

/// Jupiter's trades as positions. A position account is reused for every trade on a market and
/// side, and a trade only says how much it added or took away, so positions are read back from
/// now: from the size open today (or none), each trade undone in turn, and a position began at
/// the add that leaves nothing before it. Only the oldest may have begun before the history read.
export function jupiterCycles(trades, live = []) {
  const groups = new Map();
  for (const t of trades) {
    if (!t?.at || !(t.size > 0)) continue;
    const key = t.position ?? `${t.market}:${t.side}`;
    (groups.get(key) ?? groups.set(key, []).get(key)).push(t);
  }
  const cycles = [];
  for (const [key, list] of groups) {
    list.sort((a, b) => b.at - a.at);
    const { market, side } = list[0];
    const now = live.find((p) => p.id === key) ?? live.find((p) => p.market === market && p.side === side && !groups.has(p.id));
    let size = now?.size ?? 0;
    const peak = Math.max(size, ...list.map((t) => t.size));
    const flat = (n) => n <= Math.max(1, peak * 0.002);
    let cycle = size > 0 ? { market, side, position: key, openedAt: null, closedAt: null, pnl: 0, peak: size, fills: [] } : null;
    for (const t of list) {
      const adds = t.action === "Increase";
      const before = Math.max(0, adds ? size - t.size : size + t.size);
      cycle ??= { market, side, position: key, openedAt: null, closedAt: t.at * 1000, pnl: 0, peak: 0, fills: [] };
      const label = adds ? (flat(before) ? "Opened" : "Added") : /liquidat/i.test(t.action) ? "Liquidated" : flat(size) ? "Closed" : "Reduced";
      const buy = adds === (side === "long");
      cycle.fills.push({ at: t.at * 1000, label, side: buy ? "buy" : "sell", usd: Math.round(t.size * 100) / 100, price: t.price, tx: t.tx });
      cycle.pnl += adds ? 0 : t.pnl ?? 0;
      cycle.peak = Math.max(cycle.peak, before, size);
      size = before;
      if (adds && flat(before)) { cycle.openedAt = t.at * 1000; cycles.push(cycle); cycle = null; size = 0; }
    }
    if (cycle) cycles.push(cycle);
  }
  return cycles.map((c) => ({ ...c, pnl: Math.round(c.pnl * 100) / 100 }));
}

/// The open positions on one market among the week's top traders on it: Jupiter keeps no list
/// of everyone holding a market, so the people its own boards name stand in.
// ---------- every open position, read from the chain ----------

/// Each market's custody: a position account names it at byte 72.
export const CUSTODIES = {
  SOL: "7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz",
  ETH: "AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn",
  BTC: "5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm",
};
const POSITION_SIZE = 216;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) | BigInt(b);
  let out = "";
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b === 0) out = "1" + out; else break; }
  return out;
}

/// A Jupiter Perps position account: owner at 8, custody at 72, opened at 136 (unix seconds),
/// side at 152 (1 long, 2 short), entry price at 153, size and collateral at 161 and 169, all
/// in micro-dollars. A closed position keeps its account with size 0.
export function decodePosition(bytes) {
  const b = Buffer.from(bytes);
  if (b.length < 177) return null;
  const size = Number(b.readBigUInt64LE(161)) / 1e6;
  if (!(size > 0)) return null;
  return {
    owner: base58(b.subarray(8, 40)), custody: base58(b.subarray(72, 104)),
    openedAt: Number(b.readBigInt64LE(136)) * 1000, side: b[152] === 2 ? "short" : "long",
    entry: Number(b.readBigUInt64LE(153)) / 1e6, size, collateral: Number(b.readBigUInt64LE(169)) / 1e6,
  };
}

/// Every open position on a market. Solana keeps closed positions' accounts too (about 590,000
/// on SOL), so only their size is read first, and the full accounts only of the open ones.
export async function allPositions({ rpc = solanaRpc(), market }) {
  const custody = CUSTODIES[market];
  if (!custody) return null;
  const sized = await rpc("getProgramAccounts", [PERPS_PROGRAM, {
    encoding: "base64", dataSlice: { offset: 161, length: 8 },
    filters: [{ dataSize: POSITION_SIZE }, { memcmp: { offset: 72, bytes: custody } }],
  }]);
  const open = (sized ?? []).filter((a) => { const d = Buffer.from(a.account.data[0], "base64"); return d.length === 8 && d.readBigUInt64LE(0) > 0n; }).map((a) => a.pubkey);
  const positions = [];
  for (let i = 0; i < open.length; i += 100) {
    const chunk = open.slice(i, i + 100);
    const read = await rpc("getMultipleAccounts", [chunk, { encoding: "base64", dataSlice: { offset: 0, length: 177 } }]);
    (read?.value ?? []).forEach((acc, j) => { const p = acc && decodePosition(Buffer.from(acc.data[0], "base64")); if (p) positions.push({ ...p, position: chunk[j] }); });
  }
  return positions;
}

/// A position as the holders table shows it, at the market's price now.
export function holderRow(p, mark, symbol) {
  const move = mark && p.entry ? (mark - p.entry) / p.entry : 0;
  const pnl = p.size * (p.side === "long" ? move : -move);
  return {
    address: p.owner, position: p.position, side: p.side, size: p.size, units: p.entry > 0 ? p.size / p.entry : null,
    collateral: p.collateral, leverage: p.collateral > 0 ? Math.round((p.size / p.collateral) * 10) / 10 : null,
    entry: p.entry, mark, pnl, pnlPercent: p.collateral > 0 ? (pnl / p.collateral) * 100 : null, openedAt: p.openedAt || null, market: symbol,
  };
}

const HOLDERS_FRESH_MS = 180_000;
/// Where the scan is kept when there's no Redis (a preview): this instance's memory.
const memory = new Map();
const memoryStore = {
  get: async (k) => memory.get(k) ?? null,
  set: async (k, v, o = {}) => { if (o.nx && memory.has(k)) return null; memory.set(k, v); if (o.ex) setTimeout(() => memory.delete(k), o.ex * 1000).unref?.(); return "OK"; },
  del: async (k) => memory.delete(k),
};
const HOLDERS_SHOWN = 100;

export async function marketHolders({ fetchImpl = fetch, market, now = Date.now(), store = redisStore() ?? memoryStore, rpc = solanaRpc(undefined, fetchImpl), background = waitUntil }) {
  const symbol = String(market ?? "").toUpperCase();
  if (!MARKETS[symbol]) return refusal(400, "A market is required.", "invalid");
  const key = `perp-holders:all:${symbol}`;
  const held = await store.get(key).then((t) => (t ? JSON.parse(t) : null)).catch(() => null);
  const build = async () => {
    const positions = await allPositions({ rpc, market: symbol });
    if (!positions) return null;
    const value = { at: Date.now(), positions };
    await store.set(key, JSON.stringify(value), { ex: 3600 }).catch(() => {});
    return value;
  };
  // The scan takes up to half a minute: it runs after the answer, never in front of it.
  if (!held || now - held.at > HOLDERS_FRESH_MS) {
    const claimed = await store.set(`${key}:building`, "1", { nx: true, ex: 120 }).catch(() => false);
    if (claimed) {
      const work = build().catch((error) => { console.error(`holders scan ${symbol}: ${error?.message ?? error}`); return null; }).finally(() => store.del(`${key}:building`).catch(() => {}));
      try { background(work); } catch {}
    }
  }
  if (held?.positions?.length) {
    const stats = await call(fetchImpl, `/market-stats?mint=${MARKETS[symbol].mint}`).catch(() => null);
    const mark = num(stats?.json?.price) ?? null;
    const rows = held.positions.map((p) => holderRow(p, mark, symbol)).sort((a, b) => b.size - a.size);
    const longs = rows.filter((r) => r.side === "long"), shorts = rows.filter((r) => r.side === "short");
    return { status: 200, body: {
      market: symbol, everyone: true, observedAt: held.at, count: rows.length,
      longs: { count: longs.length, size: longs.reduce((t, r) => t + r.size, 0) }, shorts: { count: shorts.length, size: shorts.reduce((t, r) => t + r.size, 0) },
      holders: rows.slice(0, HOLDERS_SHOWN),
    } };
  }
  return topHolders({ fetchImpl, market: symbol, now });
}

/// Until the chain has been read once: the open positions of the week's top traders.
export async function topHolders({ fetchImpl = fetch, market, now = Date.now(), owners = 20 }) {
  const symbol = String(market ?? "").toUpperCase();
  const m = MARKETS[symbol];
  if (!m) return refusal(400, "A market is required.", "invalid");
  const year = new Date(now).getUTCFullYear();
  const { ok, json } = await call(fetchImpl, `/top-traders?marketMint=${m.mint}&year=${year}&week=current`).catch(() => ({ ok: false }));
  if (!ok) return refusal(502, "Jupiter couldn't be reached right now.", "unavailable");
  const names = [...new Set([...(json?.topTradersByPnl ?? []), ...(json?.topTradersByVolume ?? [])].map((t) => String(t?.owner ?? "")).filter(solanaAddress))].slice(0, owners);
  const read = [];
  for (let i = 0; i < names.length; i += 5) {
    read.push(...await Promise.all(names.slice(i, i + 5).map((owner) => openPositions({ fetchImpl, owner }).then((list) => list && { owner, list }).catch(() => null))));
  }
  const holders = read.filter(Boolean).flatMap(({ owner, list }) => list.filter((p) => p.market === symbol).map((p) => ({
    address: owner, side: p.side, size: p.size, units: p.entry > 0 ? p.size / p.entry : null, value: p.value, collateral: p.collateral,
    leverage: p.leverage, entry: p.entry, mark: p.mark, liquidation: p.liquidation, pnl: p.pnl, pnlPercent: p.pnlPercent,
    openedAt: p.opened ? p.opened * 1000 : null,
  }))).sort((a, b) => b.size - a.size);
  return { status: 200, body: { market: symbol, read: read.filter(Boolean).length, count: holders.length, holders } };
}

/// Below this, a dollar of protection pays back too little to be worth selling to anyone.
export const PROTECTION_FLOOR = 1.15;

/// Protection for a trade: the opposite side of the coin's Up or Down window (Down for a long,
/// Up for a short), at Jupiter's price with both fees in. `pays` is what each dollar staked
/// returns if the coin ends the window against the trade.
export async function protection({ fetchImpl = fetch, market, side, now = Date.now() }) {
  const symbol = String(market ?? "").toUpperCase();
  if (!MARKETS[symbol] || !["long", "short"].includes(side)) return refusal(400, "A market and a side are required.", "invalid");
  const window = await protectionWindow({ fetchImpl, coin: symbol.toLowerCase(), now });
  const listed = window ? await jupiterEvent({ fetchImpl, polymarketEventId: window.id }) : null;
  const index = side === "long" ? 1 : 0;
  const picked = listed ? resolveSide(listed, window.market, index) : null;
  if (!picked?.open || !(picked.buy > 0 && picked.buy < 1)) return refusal(404, "Protection isn't available right now.", "unlisted");
  const pays = sharesFor(1, picked.buy, polymarketRate(now));
  return {
    status: 200,
    body: {
      event: window.id, market: window.market, side: index, label: picked.label,
      start: window.start, end: window.end, priceToBeat: window.priceToBeat,
      price: picked.buy, fee: JUPITER_FEE, pays: Math.floor(pays * 10_000) / 10_000,
      minimum: MIN_USD, worth: pays >= PROTECTION_FLOOR,
    },
  };
}

/// Liquidation cover for a trade at `leverage`, priced from the market's price and its borrow
/// rate as they are now.
export async function liquidationCover({ fetchImpl = fetch, market, side, leverage, now = Date.now() }) {
  const symbol = String(market ?? "").toUpperCase();
  const m = MARKETS[symbol];
  if (!m || !["long", "short"].includes(side)) return refusal(400, "A market and a side are required.", "invalid");
  const lev = Number(leverage);
  if (!(lev >= 1.1 && lev <= MAX_LEVERAGE)) return refusal(400, `Leverage runs from 1.1x to ${MAX_LEVERAGE}x.`, "leverage");
  const [stats, pool] = await Promise.all([
    call(fetchImpl, `/market-stats?mint=${m.mint}`).catch(() => ({})),
    call(fetchImpl, `/pool-info?mint=${m.mint}`).catch(() => ({})),
  ]);
  const price = stats.ok ? num(stats.json?.price) : null;
  if (!(price > 0)) return refusal(502, "The market's price could not be read right now.", "unavailable");
  const rate = num(pool.json?.[side === "long" ? "longBorrowRatePercent" : "shortBorrowRatePercent"]) ?? 0;
  return cover({ fetchImpl, symbol, long: side === "long", leverage: lev, price, borrowPerHour: rate / 100, now });
}

const POSTS = new Set(["perp-open", "perp-close", "perp-send"]);

/// The `perps` and `perp-*` views, served by the market-snapshot function.
export async function handlePerps(req, res, { fetchImpl = fetch } = {}) {
  const view = String(req.query.view);
  const posts = POSTS.has(view);
  if (posts !== (req.method === "POST")) return res.status(405).json({ error: posts ? "POST required" : "GET required" });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  res.setHeader("Cache-Control", "no-store");
  try {
    let out;
    if (view === "perps") out = await overview({ fetchImpl, owner: req.query.owner });
    else if (view === "perp-open") {
      out = await open({ fetchImpl, owner: body.owner, market: body.market, side: body.side, usd: body.usd, leverage: body.leverage });
      if (out.status === 200) {
        await expect({ transaction: out.body.transaction, kind: "perp-open", owner: body.owner, usd: out.body.quote.size ?? Number(body.usd) * Number(body.leverage), market: String(body.market).toUpperCase() });
      }
    } else if (view === "perp-close") {
      out = await close({ fetchImpl, owner: body.owner, position: body.position });
      if (out.status === 200) await expect({ transaction: out.body.transaction, kind: "perp-close", owner: body.owner, usd: out.body.size, market: out.body.market });
    }
    else if (view === "perp-market") {
      out = await marketDetail({ fetchImpl, market: req.query.market });
      if (out.status === 200) res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
    } else if (view === "perp-holders") {
      out = await marketHolders({ fetchImpl, market: req.query.market });
      if (out.status === 200) res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
    } else if (view === "perp-leaders") {
      out = await leaders({ fetchImpl });
      if (out.status === 200) res.setHeader("Cache-Control", "public, s-maxage=120, stale-while-revalidate=600");
    } else if (view === "perp-trader") {
      out = await traderProfile({ fetchImpl, owner: req.query.owner });
      if (out.status === 200) res.setHeader("Cache-Control", "public, s-maxage=30, stale-while-revalidate=120");
    } else if (view === "perp-protect") {
      // Builds from before cover ask without a leverage and still get the 15-minute window.
      out = req.query.leverage
        ? await liquidationCover({ fetchImpl, market: req.query.market, side: req.query.side, leverage: req.query.leverage })
        : await protection({ fetchImpl, market: req.query.market, side: req.query.side });
    }
    else if (view === "perp-send") {
      out = await send({ fetchImpl, transaction: body.transaction, action: body.action });
      if (out.status === 200) await landed({ transaction: body.transaction, signature: out.body.signature });
    }
    else out = refusal(404, "Not found.", "missing");
    return res.status(out.status).json(out.body);
  } catch {
    return res.status(502).json({ error: "Perps could not be reached right now.", reason: "unreachable" });
  }
}
