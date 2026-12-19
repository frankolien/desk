/// Perpetuals on Phoenix (Ellipsis Labs), signed on the phone. Phoenix lists 100+ markets on
/// Solana: crypto, US stocks, FX and commodities. Each trade is an isolated position, so it has
/// its own liquidation price, and every order is routed through Desk's Flight builder code.
///
/// Nothing here holds a key. A trade is a short series of transactions the owner signs in one
/// Face ID, each built only once the one before it has landed:
///   register   first time only: the account Phoenix trades from (Phoenix's onboarder co-signs)
///   deposit    USDC from the owner's wallet into that account, only what the trade needs
///   order      the isolated position itself, with its collateral moved in from the account
/// Closing is the same in reverse: the position, then the dollars back to the wallet.
///
///   GET  view=phx-markets                  every market: price, 24h move, leverage, funding
///   GET  view=phx-account&owner=           registered or not, idle dollars, open positions
///   GET  view=phx-candles&symbol=&interval=   price history for the chart
///   POST view=phx-open   { owner, symbol, side, usd, leverage }   → the next step to sign
///   POST view=phx-close  { owner, symbol }                         → the next step to sign
///   POST view=phx-send   { owner, step, transaction }              → sent
///   GET  view=phx-cover&symbol=&side=&usd=&leverage=   liquidation cover at Phoenix's liquidation price
///   GET  view=phx-leaders                  Phoenix's best traders this week
///   GET  view=phx-market&symbol=           one market: what it is, how it is priced, its costs
///   GET  view=phx-market-traders&symbol=   the week's best traders on one market

import { createPhoenixClient } from "@ellipsis-labs/rise";

import { COVER_COINS, cover } from "./_cover.mjs";
import { SOL, USDC, holdings, swapQuote } from "./_jupiter.mjs";
import { compileTransaction, inspectTransaction } from "./_solana-tx.mjs";
import { solanaRpc } from "./_solana.mjs";
import { redisStore } from "./_store.mjs";
import { lastGood } from "./_swr.mjs";
import { expect, landed } from "./_usage.mjs";
import { waitUntil } from "@vercel/functions";

export const API = "https://perp-api.phoenix.trade";
export const PHOENIX = "EtrnLzgbS7nMMy5fbD42kXiUzGg8XQzJ972Xtk1cjWih";
export const EMBER = "EMBERpYNE6ehWmXymZZS2skiFmCa9V5dp14e1iduM5qy";
/// Ember's authority: the only account a withdrawal may let spend the owner's Phoenix dollars.
export const EMBER_AUTHORITY = "6ur7v6AXNpnHeEb6xuk7PyezvZ1i5GrgYyWZkNCpzbRz";
export const FLIGHT = "F1ightu9cujFYo34k9CabifLrJT8qzfDVM2Q7BqhJn2W";
export const BUILDER = { authority: "9duKZD6K4EnVUhdnbcAFP7Yrc9knDwjXceyskcDhs4z6", trader: "9hfp3QP8mkTyMetaqePTgAebk3GN7okJBsQYv4pDkA2Y", feeBps: 6 };
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const ASSOCIATED_TOKEN = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

export const MAX_LEVERAGE = 50;
export const MIN_USD = 5;
/// SOL the wallet needs before a step: opening the Phoenix account holds about 0.028 in rent
/// (its token account and the first isolated account a little more); a trade after that, its
/// fee and at most one new isolated account (0.0023).
export const SOL_TO_REGISTER = 0.036;
export const SOL_TO_TRADE = 0.004;
/// What the first trade costs on top of its stake, for the app to move across with it.
export const SETUP_USD = 3;
/// A market order may fill up to 2% from the mark; Phoenix prices its liquidation estimate there.
export const SLIPPAGE = 0.02;
const STEPS = ["register", "deposit", "order", "close", "withdraw"];

const solanaAddress = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value ?? ""));
const refusal = (status, error, reason) => ({ status, body: { error, reason } });
const num = (value) => { const n = Number(value); return Number.isFinite(n) ? n : null; };
const ui = (amount) => num(amount?.ui ?? amount);

/// Phoenix limits requests per IP, which Desk's background jobs share with people trading, so a
/// 429 is waited out (its Retry-After, at most 3 s) and tried again twice before it counts.
async function call(fetchImpl, path, { method = "GET", body, timeoutMs = 12_000, sleep = wait } = {}) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(API + path, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (response.status === 429 && attempt < 2) {
      const after = Number(response.headers?.get?.("retry-after"));
      await sleep(Math.min(3_000, after > 0 ? after * 1_000 : 800 * (attempt + 1)));
      continue;
    }
    const json = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, json };
  }
}

const BUSY = "Phoenix is busy right now. Try again in a few seconds.";

let sdk;
const client = () => (sdk ??= createPhoenixClient({ apiUrl: API, rpcUrl: process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com", exchangeMetadata: { stream: false } }));

// ---------- markets ----------

/// Phoenix's own words for an asset, in the four kinds Desk shows.
export function kindOf(market) {
  const cls = market?.metadata?.classifications ?? [];
  const asset = market?.metadata?.assetClass;
  if (cls.includes("fx")) return "fx";
  if (asset === "equities") return "stock";
  if (asset === "commodities") return "commodity";
  return "crypto";
}

/// Phoenix draws its logos as SVG, which iOS can't show: the same picture as a PNG.
export const pngLogo = (uri) => (/^https:\/\/phoenixcdn\.trade\//.test(String(uri ?? "")) ? `https://images.weserv.nl/?url=${encodeURIComponent(uri)}&output=png&w=128&h=128` : null);

/// One market as the app reads it. `maintenance` is the share of the position's value the
/// collateral must stay above; with `maxLeverage` it gives the liquidation price.
export function summarizeMarket(market, stats) {
  const tier = market.leverageTiers?.[0] ?? {};
  const maxLeverage = Math.min(MAX_LEVERAGE, num(tier.maxLeverage) ?? 1);
  const mark = num(stats?.mark_price);
  const previous = num(stats?.prev_day_mark_price);
  return {
    symbol: market.symbol,
    name: market.metadata?.name || market.symbol,
    kind: kindOf(market),
    logo: pngLogo(market.metadata?.logoUri),
    price: mark,
    change: mark && previous ? Math.round(((mark - previous) / previous) * 10_000) / 100 : null,
    volume: num(stats?.day_volume_usd),
    openInterest: mark && num(stats?.open_interest) ? Math.round(num(stats.open_interest) * mark) : null,
    // Phoenix quotes funding in percent: this is the percent paid over eight hours.
    funding: num(stats?.eight_hour_funding_rate),
    maxLeverage,
    maintenance: ((num(market.riskFactors?.maintenanceBps) ?? 5000) / 10_000) / (num(tier.maxLeverage) || 1),
    baseDecimals: num(market.baseLotsDecimals) ?? 0,
    takerFee: num(market.takerFee) ?? 0.00035,
    builderFee: BUILDER.feeBps / 10_000,
    afterHours: Boolean(market.commodityMetadata?.isAfterHours),
    open: market.marketStatus === "active",
  };
}

let marketsCache = { at: 0, value: null };
export async function markets({ fetchImpl = fetch, now = Date.now() } = {}) {
  if (marketsCache.value && now - marketsCache.at < 20_000) return marketsCache.value;
  const [list, stats] = await Promise.all([call(fetchImpl, "/v1/view/exchange/markets"), call(fetchImpl, "/v1/markets/stats/latest")]);
  if (!list.ok || !Array.isArray(list.json)) throw new Error("phoenix markets");
  const rows = Array.isArray(stats.json) ? stats.json : Array.isArray(stats.json?.markets) ? stats.json.markets : [];
  const bySymbol = new Map(rows.map((s) => [s.symbol, s]));
  const value = list.json.filter((m) => m.marketStatus === "active").map((m) => summarizeMarket(m, bySymbol.get(m.symbol)))
    .filter((m) => m.price).sort((a, b) => (b.volume ?? 0) - (a.volume ?? 0));
  marketsCache = { at: now, value };
  return value;
}

/// The size a trade buys and where it would be liquidated, the way Phoenix estimates it: the
/// fill taken at the worst price the order allows, then the price at which the collateral falls
/// to the maintenance share of the position.
export function quote(market, { side, usd, leverage }) {
  const price = market.price;
  const lots = 10 ** market.baseDecimals;
  const quantity = Math.floor(((usd * leverage) / price) * lots) / lots;
  const long = side === "long";
  const worst = price * (long ? 1 + SLIPPAGE : 1 - SLIPPAGE);
  const m = market.maintenance;
  const liquidation = quantity > 0
    ? (long ? (quantity * worst - usd) / (quantity * (1 - m)) : (usd + quantity * worst) / (quantity * (1 + m)))
    : null;
  const notional = quantity * price;
  return {
    quantity, notional,
    liquidation: liquidation && liquidation > 0 ? liquidation : null,
    fees: { phoenix: notional * market.takerFee, desk: notional * market.builderFee },
  };
}

// ---------- account ----------

const decimal = (lots, decimals) => Number(lots) / 10 ** decimals;

/// The owner's Phoenix account: whether it exists, the dollars sitting in it outside any trade,
/// and each isolated position with what closing it would pay.
export async function account({ fetchImpl = fetch, owner }) {
  let ok = false, json = null, status = 0;
  for (let attempt = 0; attempt < 3 && !(ok && json?.snapshot); attempt++) {
    if (attempt) await wait(400 * attempt);
    ({ ok, json, status } = await call(fetchImpl, `/v1/trader/state/${owner}`, { timeoutMs: 8_000 }).catch((error) => ({ ok: false, json: null, status: error?.name ?? "error" })));
  }
  if (!ok || !json?.snapshot) throw new Error(`phoenix trader ${status}`);
  const snapshot = json.snapshot;
  const registered = snapshot.capabilities?.state !== "uninitialized" && (snapshot.subaccounts ?? []).length > 0;
  const [list, wallet] = await Promise.all([markets({ fetchImpl }).catch(() => []), holdings({ fetchImpl, owner }).catch(() => null)]);
  const cross = (snapshot.subaccounts ?? []).find((s) => s.subaccountIndex === 0);
  const positions = positionsOf(snapshot, list);
  const sol = wallet?.sol ?? null;
  return {
    registered,
    idle: ui(cross?.margin?.withdrawableQuoteCollateral) ?? 0,
    usdc: wallet ? Math.floor(wallet.usdc * 100) / 100 : null,
    sol,
    // What a trade needs moved across on top of its stake: SOL for the account the first time.
    setUp: sol != null && sol >= (registered ? SOL_TO_TRADE : SOL_TO_REGISTER) ? 0 : SETUP_USD,
    positions,
  };
}

/// Only the open positions, in one read of the trader's state: for the alerts round, which
/// reads many owners and needs neither the wallet nor a retry. Without prices it fails rather
/// than mark every position at its entry.
export async function positions({ fetchImpl = fetch, owner }) {
  const [state, list] = await Promise.all([
    call(fetchImpl, `/v1/trader/state/${owner}`, { timeoutMs: 8_000 }),
    markets({ fetchImpl }),
  ]);
  if (!state.ok || !state.json?.snapshot) throw new Error(`phoenix trader ${state.status}`);
  return positionsOf(state.json.snapshot, list);
}

function positionsOf(snapshot, list) {
  const bySymbol = new Map(list.map((m) => [m.symbol, m]));
  const positions = [];
  for (const sub of snapshot.subaccounts ?? []) {
    for (const p of sub.positions ?? []) {
      const market = bySymbol.get(p.symbol);
      const size = decimal(p.basePositionLots, market?.baseDecimals ?? 0);
      if (!size) continue;
      const entry = num(p.entryPriceUsd);
      const mark = market?.price ?? entry;
      const value = ui(sub.margin?.portfolioValue);
      const pnl = mark && entry ? (mark - entry) * size : 0;
      const margin = sub.margin?.positions?.[p.symbol];
      positions.push({
        symbol: p.symbol, name: market?.name ?? p.symbol, kind: market?.kind ?? "crypto", logo: market?.logo ?? null,
        side: size > 0 ? "long" : "short", size: Math.abs(size), entry, mark,
        liquidation: num(margin?.liquidationPrice?.ui ?? margin?.liquidationPrice), isolated: sub.subaccountIndex > 0, subaccount: sub.subaccountIndex,
        value: sub.subaccountIndex > 0 ? value : null, pnl,
        pnlPercent: value && value - pnl > 0 ? Math.round((pnl / (value - pnl)) * 10_000) / 100 : null,
        leverage: value ? Math.round((Math.abs(size) * mark / value) * 10) / 10 : null,
      });
    }
  }
  return positions;
}

/// SOL for the wallet, bought with its own USDC in a swap a market maker pays the fee for.
async function fuel({ fetchImpl, owner, sol, need }) {
  const price = (await markets({ fetchImpl })).find((m) => m.symbol === "SOL")?.price;
  if (!price) return refusal(502, "Setting up didn't work. Try again in a moment.", "unavailable");
  const usd = Math.max(1.5, Math.ceil((need - sol) * price * 1.15 * 100) / 100);
  const quote = await swapQuote({ fetchImpl, owner, from: USDC, to: SOL, amount: Math.round(usd * 1e6) });
  let signers = [];
  try { signers = inspectTransaction(Buffer.from(quote?.transaction ?? "", "base64")).signers; } catch {}
  if (!quote?.gasless || signers[0] === owner || !signers.includes(owner)) return refusal(502, "Setting up didn't work. Try again in a moment.", "unavailable");
  return { status: 200, body: { step: "fuel", transaction: quote.transaction, request: quote.request, usd } };
}

// ---------- building ----------

/// Phoenix hands back loose instructions; Desk compiles them into one transaction the owner pays for.
const asLoose = (ix) => ({
  programId: ix.programId ?? ix.programAddress,
  keys: (ix.keys ?? ix.accounts).map((k) => k.pubkey
    ? { pubkey: k.pubkey, isSigner: Boolean(k.isSigner), isWritable: Boolean(k.isWritable) }
    : { pubkey: k.address, isSigner: k.role >= 2, isWritable: k.role % 2 === 1 }),
  data: Uint8Array.from(typeof ix.data === "string" ? Buffer.from(ix.data, "base64") : ix.data),
});

async function compile({ rpc, owner, instructions }) {
  const latest = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
  return compileTransaction({ payer: owner, blockhash: latest.value.blockhash, instructions: instructions.map(asLoose) }).toString("base64");
}

/// Why a transaction isn't a Phoenix step for `owner`, or null when it is one. The owner's
/// signature covers every instruction, so each is held to what it may do: Phoenix, Ember (its
/// USDC converter) and Flight (the builder code) are Phoenix's own programs; the token programs,
/// which could move anything the owner holds, may only make the owner's own accounts and let
/// Ember spend the owner's Phoenix dollars on a withdrawal.
export function phoenixRefusal(transaction, owner, { onboarder = null } = {}) {
  let seen;
  try { seen = inspectTransaction(Buffer.from(transaction, "base64")); } catch { return "it can't be read"; }
  if (seen.feePayer !== owner) return "the owner doesn't pay for it";
  const extra = seen.signers.filter((s) => s !== owner);
  if (extra.length > (onboarder ? 1 : 0) || (extra.length && extra[0] !== onboarder)) return "it asks someone else to sign";
  let acts = false;
  for (const ix of seen.instructions) {
    if (ix.program === COMPUTE_BUDGET) continue;
    if (ix.program === PHOENIX || ix.program === EMBER || ix.program === FLIGHT) { acts ||= ix.accounts.includes(owner); continue; }
    if (ix.program === ASSOCIATED_TOKEN) {
      if (ix.data.length > 1 || (ix.data[0] ?? 0) > 1 || ix.accounts[0] !== owner || ix.accounts[2] !== owner) return "it makes an account that isn't the owner's";
      continue;
    }
    if (ix.program === TOKEN) {
      // Approve, letting Ember convert the owner's Phoenix dollars back to USDC.
      if (ix.data[0] !== 4 || ix.data.length !== 9 || ix.accounts[1] !== EMBER_AUTHORITY || ix.accounts[2] !== owner) return "it moves tokens";
      continue;
    }
    return `it calls ${ix.program}`;
  }
  return acts ? null : "it doesn't act for the owner";
}

async function register({ fetchImpl, rpc, owner }) {
  const { ok, status, json } = await call(fetchImpl, "/v1/exchange/build-register-ixs", { method: "POST", body: { traderAuthority: owner, txFeePayer: owner } });
  if (!ok || !Array.isArray(json?.instructions)) return refusal(status === 429 ? 503 : 502, status === 429 ? BUSY : "Phoenix couldn't set up your account right now.", status === 429 ? "busy" : "unavailable");
  const transaction = await compile({ rpc, owner, instructions: json.instructions });
  const wrong = phoenixRefusal(transaction, owner, { onboarder: json.traderOnboarder });
  if (wrong) return { status: 502, body: { error: "The setup didn't match what was asked. Nothing was signed.", reason: "mismatch", detail: wrong } };
  return { status: 200, body: { step: "register", transaction, onboarder: json.traderOnboarder } };
}

async function moveDollars({ rpc, owner, usdc, direction }) {
  const params = { authority: owner, traderPdaIndex: 0, traderSubaccountIndex: 0, amount: BigInt(usdc) };
  const built = direction === "in" ? await client().ixs.buildDepositIxs(params) : await client().ixs.buildWithdrawIxs(params);
  const transaction = await compile({ rpc, owner, instructions: built.instructions });
  const wrong = phoenixRefusal(transaction, owner);
  if (wrong) return { status: 502, body: { error: "The transfer didn't match what was asked. Nothing was signed.", reason: "mismatch", detail: wrong } };
  return { status: 200, body: { step: direction === "in" ? "deposit" : "withdraw", transaction, usd: usdc / 1e6 } };
}

async function isolatedOrder({ fetchImpl, rpc, owner, body }) {
  const { ok, status, json } = await call(fetchImpl, "/v1/ix/place-isolated-market-order-enhanced", {
    method: "POST",
    body: { ...body, authority: owner, flightBuilderAuthority: BUILDER.authority, flightFeeCollectorTrader: BUILDER.trader },
  });
  if (status === 429) return { refused: refusal(503, BUSY, "busy") };
  if (!ok || !Array.isArray(json?.instructions)) return { refused: refusal(ok ? 502 : 400, said(json) || "Phoenix couldn't build this trade.", "refused") };
  const transaction = await compile({ rpc, owner, instructions: json.instructions });
  const wrong = phoenixRefusal(transaction, owner);
  if (wrong) return { refused: { status: 502, body: { error: "The trade didn't match what was asked. Nothing was signed.", reason: "mismatch", detail: wrong } } };
  return { transaction, liquidation: num(json.estimatedLiquidationPriceUsd) };
}

const said = (json) => (typeof json?.error === "string" && json.error.length <= 200 ? json.error : "");

/// The next step of opening a position. Called again after each step lands.
export async function open({ fetchImpl = fetch, rpc = solanaRpc(undefined, fetchImpl), owner, symbol, side, usd, leverage }) {
  if (!solanaAddress(owner) || !["long", "short"].includes(side)) return refusal(400, "A market, a side and an owner are required.", "invalid");
  const market = (await markets({ fetchImpl })).find((m) => m.symbol === symbol);
  if (!market) return refusal(404, "That market isn't on Phoenix.", "missing");
  const stake = Math.floor(Number(usd) * 100) / 100;
  if (!(stake >= MIN_USD)) return refusal(400, `The smallest trade is $${MIN_USD}.`, "small");
  const lev = Math.round(Number(leverage) * 10) / 10;
  if (!(lev >= 1 && lev <= market.maxLeverage)) return refusal(400, `Leverage on ${market.name} runs up to ${market.maxLeverage}x.`, "leverage");
  const q = quote(market, { side, usd: stake, leverage: lev });
  if (!(q.quantity > 0)) return refusal(400, "That's too small for this market.", "small");

  const held = await account({ fetchImpl, owner });
  const need = held.registered ? SOL_TO_TRADE : SOL_TO_REGISTER;
  if (held.sol != null && held.sol < need) return fuel({ fetchImpl, owner, sol: held.sol, need });
  if (!held.registered) return register({ fetchImpl, rpc, owner });
  const needed = Math.ceil(stake * 1e6) - Math.floor(held.idle * 1e6);
  if (needed > 10_000) {
    if (held.usdc != null && held.usdc * 1e6 < needed - 10_000) return refusal(402, "There isn't enough on your Solana side for this yet.", "funds");
    return moveDollars({ rpc, owner, usdc: Math.min(needed, Math.floor((held.usdc ?? Infinity) * 1e6)), direction: "in" });
  }

  const built = await isolatedOrder({ fetchImpl, rpc, owner, body: { symbol, side: side === "long" ? "bid" : "ask", quantity: q.quantity, transferAmount: Math.min(Math.floor(stake * 1e6), Math.floor(held.idle * 1e6)) } });
  if (built.refused) return built.refused;
  return {
    status: 200,
    body: {
      step: "order", transaction: built.transaction,
      quote: { quantity: q.quantity, size: q.notional, liquidation: built.liquidation ?? q.liquidation, fee: q.fees.phoenix + q.fees.desk, stake },
    },
  };
}

/// The next step of closing a position whole: the position itself, then the dollars it frees
/// back to the wallet as USDC.
export async function close({ fetchImpl = fetch, rpc = solanaRpc(undefined, fetchImpl), owner, symbol }) {
  if (!solanaAddress(owner)) return refusal(400, "An owner is required.", "invalid");
  const held = await account({ fetchImpl, owner });
  // Desk opens isolated positions only; one held in the cross account was opened elsewhere.
  const position = held.positions.find((p) => p.symbol === symbol && p.isolated);
  if (!position && held.positions.some((p) => p.symbol === symbol)) return refusal(409, "This position was opened outside Desk. Close it on Phoenix.", "cross");
  if (position) {
    const built = await isolatedOrder({ fetchImpl, rpc, owner, body: { symbol, side: position.side === "long" ? "ask" : "bid", quantity: position.size, isReduceOnly: true } });
    if (built.refused) return built.refused;
    return { status: 200, body: { step: "close", transaction: built.transaction, receive: position.value } };
  }
  const idle = Math.floor(held.idle * 100) / 100;
  if (idle >= 0.01) return moveDollars({ rpc, owner, usdc: Math.floor(idle * 1e6), direction: "out" });
  return { status: 200, body: { step: "done" } };
}

/// Sends a signed step. Registration goes through Phoenix, which adds its onboarder's signature;
/// everything else goes straight to Solana.
export async function send({ fetchImpl = fetch, rpc = solanaRpc(undefined, fetchImpl), owner, step, transaction, onboarder = null }) {
  if (!STEPS.includes(step) || typeof transaction !== "string" || !/^[A-Za-z0-9+/]{100,4000}={0,2}$/.test(transaction)) return refusal(400, "A signed step is required.", "invalid");
  const wrong = phoenixRefusal(transaction, owner, { onboarder: step === "register" ? onboarder : null });
  if (wrong) return refusal(400, "That isn't a Phoenix step for this account.", "invalid");
  if (step === "register") {
    const { ok, status, json } = await call(fetchImpl, "/v1/exchange/send-register-ixs", { method: "POST", timeoutMs: 30_000, body: { traderAuthority: owner, txFeePayer: owner, transaction } });
    if (status === 429) return refusal(503, BUSY, "busy");
    if (!ok || !json?.signature) return refusal(502, said(json) || "Phoenix didn't open your account. Nothing was spent.", "rejected");
    return { status: 200, body: { signature: String(json.signature) } };
  }
  try {
    const signature = await rpc("sendTransaction", [transaction, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 5 }]);
    return { status: 200, body: { signature: String(signature) } };
  } catch (error) {
    return refusal(502, /insufficient|0x1\b/i.test(String(error?.message)) ? "There isn't enough in your Solana wallet for this." : "Solana didn't take this. Nothing was spent.", "rejected");
  }
}

/// Liquidation cover for a Phoenix trade, priced at the liquidation price Phoenix estimates for
/// it. Only coins with a listed price-touch market (Bitcoin, Ethereum, Solana) can be covered.
export async function phoenixCover({ fetchImpl = fetch, symbol, side, usd, leverage }) {
  if (!COVER_COINS[symbol]) return refusal(404, "Cover isn't listed for this market.", "unlisted");
  const market = (await markets({ fetchImpl })).find((m) => m.symbol === symbol);
  const lev = Number(leverage), stake = Number(usd) || 10;
  if (!market || !["long", "short"].includes(side) || !(lev >= 1.1 && lev <= market.maxLeverage)) return refusal(400, "A market, a side and a leverage are required.", "invalid");
  const { liquidation } = quote(market, { side, usd: stake, leverage: lev });
  if (!liquidation) return refusal(400, "This trade has no liquidation price to cover.", "invalid");
  return cover({ fetchImpl, symbol, long: side === "long", leverage: lev, price: market.price, liquidationPrice: liquidation });
}

// ---------- charts and traders ----------

const INTERVALS = { "1m": [60_000, "1m"], "5m": [300_000, "5m"], "15m": [900_000, "15m"], "1h": [3_600_000, "1h"], "4h": [14_400_000, "4h"], "1d": [86_400_000, "1d"] };

export async function candles({ fetchImpl = fetch, symbol, interval = "1h", count = 200, now = Date.now() }) {
  const [step, timeframe] = INTERVALS[interval] ?? INTERVALS["1h"];
  const from = now - step * Math.min(Math.max(Number(count) || 200, 10), 1000);
  const { ok, json } = await call(fetchImpl, `/v1/candles_v2/${encodeURIComponent(symbol)}?timeframe=${timeframe}&from=${from}&to=${now}&limit=1000`);
  if (!ok || !Array.isArray(json?.bars)) throw new Error("phoenix candles");
  // Mark candles, so the chart ends where the price above it does.
  return json.bars.map((b) => ({ t: Math.floor(b.time / 1000), o: b.markOpen ?? b.open, h: b.markHigh ?? b.high, l: b.markLow ?? b.low, c: b.markClose ?? b.close, v: b.volumeQuote ?? 0 }));
}

// ---------- one market's page ----------

const PRICING = {
  crypto: "Priced from the coin's spot markets by Phoenix's oracle, around the clock.",
  stock: "Priced from US equity sessions 24/5, Sunday 8 PM to Friday 8 PM ET (pre-market, market, post-market and overnight). Outside those hours the price moves only with Phoenix's own order book.",
  commodity: "Priced from spot and futures markets on the commodity calendar, with a daily break from 5 to 6 PM ET. While markets are closed the price moves only with Phoenix's own order book.",
  fx: "Priced from the currency markets Sunday 5 PM to Friday 5 PM ET. While they are closed the price moves only with Phoenix's own order book, within 1% of the last market price.",
};

/// What a market is and what it costs to hold, in the figures its page shows.
export function aboutMarket(market, stats) {
  const kind = kindOf(market);
  const tier = market.leverageTiers?.[0] ?? {};
  const mark = num(stats?.mark_price);
  const lots = 10 ** (num(market.baseLotsDecimals) ?? 0);
  const maxLeverage = num(tier.maxLeverage) ?? 1;
  const maintenanceShare = ((num(market.riskFactors?.maintenanceBps) ?? 5000) / 10_000) / maxLeverage;
  const openInterest = num(stats?.open_interest);
  const capBase = num(market.openInterestCapBaseLots);
  return {
    symbol: market.symbol,
    name: market.metadata?.name || market.symbol,
    kind,
    description: String(market.metadata?.description ?? "").trim() || null,
    pricing: PRICING[kind],
    afterHours: Boolean(market.commodityMetadata?.isAfterHours),
    nextSession: market.metadata?.calendar?.nextMarketTransitionUtc ? Date.parse(market.metadata.calendar.nextMarketTransitionUtc) || null : null,
    mark,
    oracle: num(stats?.oracle_price),
    volume: num(stats?.day_volume_usd),
    openInterest: mark && openInterest != null ? Math.round(openInterest * mark) : null,
    openInterestCap: mark && capBase ? Math.round((capBase / lots) * mark) : null,
    // Phoenix quotes funding as a percent per period.
    funding: { hourly: num(stats?.current_funding_rate), eightHours: num(stats?.eight_hour_funding_rate), yearly: num(stats?.annualized_funding_rate) },
    maxLeverage: Math.min(MAX_LEVERAGE, maxLeverage),
    phoenixMaxLeverage: maxLeverage,
    // Past this size the first tier's leverage no longer applies.
    maxPosition: mark && num(tier.maxSizeBaseLots) ? Math.round((num(tier.maxSizeBaseLots) / lots) * mark) : null,
    maintenance: maintenanceShare,
    takerFee: num(market.takerFee) ?? 0.00035,
    makerFee: num(market.makerFee) ?? 0.00005,
    deskFee: BUILDER.feeBps / 10_000,
    fundingEverySeconds: num(market.fundingIntervalSeconds),
    minimum: MIN_USD,
    open: market.marketStatus === "active",
  };
}

const aboutCache = new Map();
export async function marketDetail({ fetchImpl = fetch, symbol, now = Date.now() }) {
  const held = aboutCache.get(symbol);
  if (held && now - held.at < 15_000) return held.value;
  const path = encodeURIComponent(symbol);
  const [market, stats] = await Promise.all([call(fetchImpl, `/v1/view/exchange/market/${path}`), call(fetchImpl, `/v1/market/${path}/stats/latest`)]);
  if (!market.ok || market.json?.symbol !== symbol) return null;
  const value = aboutMarket(market.json, stats.ok ? stats.json : null);
  aboutCache.set(symbol, { at: now, value });
  return value;
}

const WEEK_MS = 7 * 86_400_000;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/// One trader's fills, honouring Phoenix's Retry-After: its anonymous limits are low.
export async function historyOf(fetchImpl, wallet, { sleep = wait } = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await fetchImpl(`${API}/v1/trader/${wallet}/trades-history?limit=1000`, { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
    if (response.status === 429) { await sleep((Number(response.headers?.get?.("retry-after")) || 2) * 1000 + 250); continue; }
    if (!response.ok) return null;
    const body = await response.json().catch(() => null);
    return Array.isArray(body?.data) ? body.data : null;
  }
  return null;
}

/// A trader's fills as positions, one market and sub-account at a time: a position opens on the
/// fill from flat and closes on the one back to flat, and a flip closes one and opens the next.
export function phoenixCycles(fills) {
  const closed = [], open = new Map();
  const ordered = (Array.isArray(fills) ? fills : []).filter((f) => f?.marketSymbol && Date.parse(f.timestamp)).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const f of ordered) {
    const before = num(f.baseLotsBefore) ?? 0, after = num(f.baseLotsAfter) ?? 0, at = Date.parse(f.timestamp);
    const key = `${f.marketSymbol}:${f.subaccountIndex ?? 0}`, usd = Math.abs(num(f.virtualQuoteLotsDelta) ?? 0), price = num(f.price);
    const flips = before !== 0 && after !== 0 && Math.sign(after) !== Math.sign(before);
    let cycle = open.get(key);
    if (!cycle) {
      cycle = { market: f.marketSymbol, subaccount: f.subaccountIndex ?? 0, side: (before === 0 ? after : before) > 0 ? "long" : "short", openedAt: before === 0 ? at : null, closedAt: null, pnl: 0, peak: 0, fills: [] };
      open.set(key, cycle);
    }
    // A flip's dollars are split between the close and the open, by lots.
    const share = flips ? Math.abs(before) / Math.abs(after - before) : 1;
    cycle.pnl += (num(f.realizedPnl) ?? 0) - (num(f.fees) ?? 0);
    const unit = price ?? (Math.abs(after - before) ? usd / Math.abs(after - before) : 0);
    cycle.peak = Math.max(cycle.peak, Math.abs(before) * unit, Math.abs(after) * unit);
    const label = before === 0 ? "Opened" : after === 0 || flips ? "Closed" : Math.abs(after) > Math.abs(before) ? "Added" : "Reduced";
    const side = after > before ? "buy" : "sell";
    cycle.fills.push({ at, label, side, usd: Math.round(usd * share * 100) / 100, price, tx: f.signature ? String(f.signature) : null });
    if (after === 0 || flips) {
      cycle.closedAt = at;
      cycle.pnl = Math.round(cycle.pnl * 100) / 100;
      closed.push(cycle);
      open.delete(key);
      if (flips) open.set(key, { market: f.marketSymbol, subaccount: f.subaccountIndex ?? 0, side: after > 0 ? "long" : "short", openedAt: at, closedAt: null, pnl: 0, peak: Math.abs(after) * unit, fills: [{ at, label: "Opened", side, usd: Math.round(usd * (1 - share) * 100) / 100, price, tx: null }] });
    }
  }
  return { closed, open: [...open.values()] };
}

/// Phoenix ranks traders across the whole exchange, never per market, and its market fills
/// don't say who traded. So each market's week is worked out from the busiest traders' own
/// fills: the top 40 by the week's profit and the top 40 by the month's volume.
export function poolOf(entries, { each = 40 } = {}) {
  const usd = (x) => num(x?.ui) ?? 0;
  const rows = (Array.isArray(entries) ? entries : []).filter((e) => solanaAddress(e?.userPubkey));
  const best = [...rows].sort((a, b) => usd(b.pnl7d) - usd(a.pnl7d)).slice(0, each);
  const busiest = [...rows].sort((a, b) => usd(b.volume30d) - usd(a.volume30d)).slice(0, each);
  return [...new Set([...best, ...busiest].map((e) => e.userPubkey))];
}

/// Each market's traders over the week: profit taken net of fees, and dollars traded.
export function weekByMarket(histories, { now = Date.now() } = {}) {
  const markets = {};
  for (const [wallet, fills] of histories) {
    const mine = {};
    for (const fill of fills ?? []) {
      if (!(Date.parse(fill.timestamp) >= now - WEEK_MS) || !fill.marketSymbol) continue;
      const row = (mine[fill.marketSymbol] ??= { owner: wallet, pnl: 0, volume: 0, fills: 0 });
      row.pnl += (num(fill.realizedPnl) ?? 0) - (num(fill.fees) ?? 0);
      row.volume += Math.abs(num(fill.virtualQuoteLotsDelta) ?? 0);
      row.fills += 1;
    }
    for (const [symbol, row] of Object.entries(mine)) (markets[symbol] ??= []).push({ ...row, pnl: Math.round(row.pnl * 100) / 100, volume: Math.round(row.volume) });
  }
  for (const symbol of Object.keys(markets)) markets[symbol] = markets[symbol].sort((a, b) => b.pnl - a.pnl).slice(0, 25);
  return markets;
}

export async function marketBoards({ fetchImpl = fetch, now = Date.now(), sleep = wait } = {}) {
  const { ok, json } = await call(fetchImpl, `/v1/exchange/leaderboard?sortBy=pnl7d`, { timeoutMs: 30_000 });
  if (!ok || !Array.isArray(json?.entries)) throw new Error("phoenix leaderboard");
  const pool = poolOf(json.entries);
  const histories = [];
  for (const wallet of pool) {
    const fills = await historyOf(fetchImpl, wallet, { sleep });
    if (fills) histories.push([wallet, fills]);
    await sleep(400);
  }
  if (!histories.length) throw new Error("phoenix histories");
  return { at: now, traders: pool.length, read: histories.length, markets: weekByMarket(histories, { now }) };
}

const BOARDS_KEY = "swr:phx-market-boards:1";

/// The week's best traders on one market. Built in the background (about two minutes of
/// paced reads), so the first ask answers `building` and the page asks again.
export async function marketTraders({ fetchImpl = fetch, store, symbol, background = waitUntil }) {
  if (!store) return { building: false, traders: [], basis: null };
  const held = await store.get(BOARDS_KEY).catch(() => null);
  if (!held && !(await store.get(`${BOARDS_KEY}:first`).catch(() => null))) {
    if (await store.set(`${BOARDS_KEY}:first`, "1", { nx: true, ex: 600 }).catch(() => false)) {
      const work = lastGood(store, BOARDS_KEY, { freshMs: 30 * 60_000, keepS: 2 * 86_400, background }, () => marketBoards({ fetchImpl }))
        .catch(() => {}).finally(() => store.del(`${BOARDS_KEY}:first`).catch(() => {}));
      try { background(work); } catch {}
    }
    return { building: true, traders: [], basis: null };
  }
  if (!held) return { building: true, traders: [], basis: null };
  const { value } = await lastGood(store, BOARDS_KEY, { freshMs: 30 * 60_000, keepS: 2 * 86_400, background }, () => marketBoards({ fetchImpl }));
  return { building: false, traders: value?.markets?.[symbol] ?? [], basis: { traders: value?.read ?? 0, at: value?.at ?? null } };
}

export async function leaders({ fetchImpl = fetch, limit = 25 } = {}) {
  const { ok, json } = await call(fetchImpl, `/v1/exchange/leaderboard?limit=200`);
  if (!ok || !Array.isArray(json?.entries)) throw new Error("phoenix leaderboard");
  return json.entries.map((e) => ({ owner: e.userPubkey, pnl: ui(e.pnl7d) ?? 0, volume: ui(e.volume7d) ?? 0, value: ui(e.currentAccountValue) ?? 0 }))
    .filter((t) => t.pnl > 0 && t.volume > 0).sort((a, b) => b.pnl - a.pnl).slice(0, limit);
}

// ---------- route ----------

const POSTS = new Set(["phx-open", "phx-close", "phx-send"]);

export async function handlePhoenix(req, res, { fetchImpl = fetch, afterwards = (work) => work.catch(() => {}) } = {}) {
  const view = String(req.query.view);
  const posts = POSTS.has(view);
  if (posts !== (req.method === "POST")) return res.status(405).json({ error: posts ? "POST required" : "GET required" });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  try {
    let out;
    if (view === "phx-markets") {
      res.setHeader("Cache-Control", "public, s-maxage=10, stale-while-revalidate=60");
      out = { status: 200, body: { markets: await markets({ fetchImpl }), builderFee: BUILDER.feeBps / 10_000, minimum: MIN_USD } };
    } else if (view === "phx-account") {
      res.setHeader("Cache-Control", "no-store");
      out = solanaAddress(req.query.owner) ? { status: 200, body: await account({ fetchImpl, owner: req.query.owner }) } : refusal(400, "A Solana address is required.", "invalid");
    } else if (view === "phx-candles") {
      res.setHeader("Cache-Control", "public, s-maxage=20, stale-while-revalidate=120");
      out = { status: 200, body: { candles: await candles({ fetchImpl, symbol: String(req.query.symbol ?? ""), interval: String(req.query.interval ?? "1h"), count: req.query.count }) } };
    } else if (view === "phx-cover") {
      res.setHeader("Cache-Control", "no-store");
      out = await phoenixCover({ fetchImpl, symbol: String(req.query.symbol ?? ""), side: req.query.side, usd: req.query.usd, leverage: req.query.leverage });
    } else if (view === "phx-market") {
      res.setHeader("Cache-Control", "public, s-maxage=15, stale-while-revalidate=60");
      const about = await marketDetail({ fetchImpl, symbol: String(req.query.symbol ?? "") });
      out = about ? { status: 200, body: about } : refusal(404, "That market isn't on Phoenix.", "missing");
    } else if (view === "phx-market-traders") {
      const board = await marketTraders({ fetchImpl, store: redisStore(), symbol: String(req.query.symbol ?? "") });
      res.setHeader("Cache-Control", board.building ? "no-store" : "public, s-maxage=120, stale-while-revalidate=900");
      out = { status: 200, body: board };
    } else if (view === "phx-leaders") {
      res.setHeader("Cache-Control", "public, s-maxage=300, stale-while-revalidate=1800");
      out = { status: 200, body: { traders: await leaders({ fetchImpl }) } };
    } else if (view === "phx-open") {
      res.setHeader("Cache-Control", "no-store");
      out = await open({ fetchImpl, owner: body.owner, symbol: body.symbol, side: body.side, usd: body.usd, leverage: body.leverage });
      if (out.status === 200 && out.body.step === "order") await expect({ transaction: out.body.transaction, kind: "phx-open", owner: body.owner, usd: out.body.quote.size, market: body.symbol });
    } else if (view === "phx-close") {
      res.setHeader("Cache-Control", "no-store");
      out = await close({ fetchImpl, owner: body.owner, symbol: body.symbol });
      if (out.status === 200 && out.body.step === "close") await expect({ transaction: out.body.transaction, kind: "phx-close", owner: body.owner, usd: out.body.receive ?? 0, market: body.symbol });
    } else if (view === "phx-send") {
      res.setHeader("Cache-Control", "no-store");
      out = await send({ fetchImpl, owner: body.owner, step: body.step, transaction: body.transaction, onboarder: body.onboarder ?? null });
      if (out.status === 200 && (body.step === "order" || body.step === "close")) afterwards(landed({ transaction: body.transaction, signature: out.body.signature }));
    } else {
      out = refusal(404, "Not found.", "missing");
    }
    return res.status(out.status).json(out.body);
  } catch (error) {
    console.warn(`phoenix ${view}: ${error?.message}`);
    return res.status(502).json({ error: "Phoenix couldn't be reached right now.", reason: "unavailable" });
  }
}
