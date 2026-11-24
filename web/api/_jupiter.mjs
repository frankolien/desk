/// Prediction markets that settle on Solana, through Jupiter's Prediction Market API (beta).
///
/// Jupiter carries Polymarket's markets under Polymarket's own ids, so every event Desk already
/// lists (see _predictions.mjs) can be bought here: event 1292829 is `POLY-1292829`. A Yes/No
/// market is `POLY-<market id>`, bought with `isYes` true or false; a market with named sides
/// (Up/Down, a match) is one Jupiter market per side, `POLY-<market id>-0` and `-1`, each
/// bought as its own Yes.
///
/// Jupiter never holds a key: it builds a transaction for the owner to sign, and its keepers
/// fill the order afterwards. Amounts are micro-dollars (1,000,000 = $1) and USDC on Solana.

export const JUPITER = "https://api.jup.ag/prediction/v1";
export const ULTRA = "https://api.jup.ag/ultra/v1";
export const SOL = "So11111111111111111111111111111111111111112";
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/// Jupiter's own dollar. Markets are held in it: an order swaps the deposit into JupUSD on the
/// way in, and a payout arrives as JupUSD, not as the mint that was deposited.
export const JUPUSD = "JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD";
/// Jupiter refuses a smaller order when it builds one.
export const MIN_USD = 5;

const micro = (value) => { const n = Number(value); return Number.isFinite(n) ? n / 1_000_000 : null; };
const solanaAddress = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value ?? ""));

export const jupiterEventId = (polymarketEventId) => `POLY-${polymarketEventId}`;

async function call(fetchImpl, path, { base = JUPITER, method = "GET", body, apiKey = process.env.JUPITER_API_KEY, timeoutMs = 10_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${base}${path}`, {
      method, signal: controller.signal,
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...(apiKey ? { "x-api-key": apiKey } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const json = await response.json().catch(() => null);
    return { ok: response.ok, status: response.status, json };
  } finally {
    clearTimeout(timer);
  }
}

/// One side of a market as Jupiter sells it: which market to name, whether it's the Yes, and
/// what a share costs to buy and fetches when sold.
export function sidesOf(market) {
  const id = String(market?.marketId ?? "");
  const pricing = market?.pricing ?? {};
  const open = market?.status === "open";
  const named = /^POLY-\d+-[01]$/.test(id);
  if (named) {
    return [{ marketId: id, isYes: true, label: String(market.title ?? ""), buy: micro(pricing.buyYesPriceUsd), sell: micro(pricing.sellYesPriceUsd), open }];
  }
  return [
    { marketId: id, isYes: true, label: "Yes", buy: micro(pricing.buyYesPriceUsd), sell: micro(pricing.sellYesPriceUsd), open },
    { marketId: id, isYes: false, label: "No", buy: micro(pricing.buyNoPriceUsd), sell: micro(pricing.sellNoPriceUsd), open },
  ];
}

/// The Jupiter side for one of Desk's: a Polymarket market id and which of its two outcomes.
export function resolveSide(event, polymarketMarketId, sideIndex) {
  const markets = Array.isArray(event?.markets) ? event.markets : [];
  const id = String(polymarketMarketId);
  const named = markets.find((m) => m?.marketId === `POLY-${id}-${sideIndex}`);
  if (named) return sidesOf(named)[0];
  const binary = markets.find((m) => m?.marketId === `POLY-${id}`);
  return binary ? sidesOf(binary)[sideIndex] ?? null : null;
}

export async function jupiterEvent({ fetchImpl = fetch, polymarketEventId, apiKey }) {
  if (!/^\d{1,12}$/.test(String(polymarketEventId ?? ""))) return null;
  const { ok, json } = await call(fetchImpl, `/events/${jupiterEventId(polymarketEventId)}?includeMarkets=true`, { apiKey });
  return ok && json?.eventId ? json : null;
}

/// Events whose title matches `query`, without their markets.
export async function searchEvents({ fetchImpl = fetch, query, limit = 20, apiKey }) {
  const { ok, json } = await call(fetchImpl, `/events/search?query=${encodeURIComponent(query)}&limit=${limit}`, { apiKey });
  return ok && Array.isArray(json?.data) ? json.data : null;
}

const REASONS = {
  INSUFFICIENT_FUNDS: { status: 402, reason: "funds", error: "There isn't enough in the predictions balance for this." },
};

/// A transaction that buys `usd` of one side, for the owner to sign. Nothing moves until they do.
export async function buildOrder({ fetchImpl = fetch, owner, marketId, isYes = true, usd, mint = USDC, apiKey }) {
  if (!solanaAddress(owner)) return { status: 400, body: { error: "A Solana address is required.", reason: "invalid" } };
  if (!/^POLY-\d+(-[01])?$|^BISON-[1-9A-HJ-NP-Za-km-z]+-(UP|DOWN)$/.test(String(marketId ?? ""))) return { status: 400, body: { error: "That market can't be traded.", reason: "invalid" } };
  const amount = Math.round(Number(usd) * 1_000_000);
  if (!Number.isFinite(amount) || amount < MIN_USD * 1_000_000) return { status: 400, body: { error: `The smallest order is $${MIN_USD}.`, reason: "minimum" } };
  let out;
  try {
    out = await call(fetchImpl, "/orders", { method: "POST", apiKey, body: { ownerPubkey: owner, marketId, isYes, isBuy: true, depositAmount: String(amount), depositMint: mint === JUPUSD ? JUPUSD : USDC } });
  } catch {
    return { status: 502, body: { error: "Jupiter could not be reached.", reason: "unreachable" } };
  }
  if (!out.ok || !out.json?.transaction) {
    const known = REASONS[out.json?.code];
    if (known) return { status: known.status, body: { error: known.error, reason: known.reason } };
    return { status: 502, body: { error: out.json?.message || "Jupiter could not build this order.", reason: "unavailable" } };
  }
  const order = out.json.order ?? {};
  return {
    status: 200,
    body: {
      transaction: out.json.transaction,
      lastValidBlockHeight: out.json.txMeta?.lastValidBlockHeight ?? null,
      order: {
        id: order.orderPubkey ?? null,
        position: order.positionPubkey ?? null,
        shares: order.contractsDecimal != null ? Number(order.contractsDecimal) : order.contracts != null ? Number(order.contracts) : null,
        cost: micro(order.orderCostUsd),
        fee: micro(order.estimatedTotalFeeUsd),
      },
    },
  };
}

/// Where an order has ended up, in the three states the app acts on. Jupiter's keeper fills
/// what the book offers and then closes the order, returning what it couldn't spend, so an
/// order that closed part-filled is as filled as it will ever be. One that closed with
/// nothing filled gave the whole stake back.
export function orderState(state) {
  const status = String(state?.status ?? "").toLowerCase().replace(/_/g, "");
  if (status === "filled" || status === "failed") return status;
  if (state?.latestEventType !== "order_closed") return "pending";
  return status === "partiallyfilled" ? "filled" : "failed";
}

/// Jupiter's own record of an order: its status, its latest event and its history.
export async function orderStatus({ fetchImpl = fetch, orderId, apiKey }) {
  if (!solanaAddress(orderId)) return null;
  const { ok, json } = await call(fetchImpl, `/orders/status/${orderId}`, { apiKey });
  return ok ? json : null;
}

/// A transaction that sells a whole open position at the market, for the owner to sign. Like a
/// buy it is filled afterwards by Jupiter's keepers, and the proceeds land as JupUSD.
export async function buildSell({ fetchImpl = fetch, owner, positionId, apiKey }) {
  if (!solanaAddress(owner) || !solanaAddress(positionId)) return { status: 400, body: { error: "A position and its owner are required.", reason: "invalid" } };
  let out;
  try {
    out = await call(fetchImpl, `/positions/${positionId}`, { method: "DELETE", apiKey, body: { ownerPubkey: owner } });
  } catch {
    return { status: 502, body: { error: "Jupiter could not be reached.", reason: "unreachable" } };
  }
  if (!out.ok || !out.json?.transaction) return { status: 502, body: { error: out.json?.message || "This bet can't be cashed out right now.", reason: "unavailable" } };
  const order = out.json.order ?? {};
  return {
    status: 200,
    body: { transaction: out.json.transaction, lastValidBlockHeight: out.json.txMeta?.lastValidBlockHeight ?? null, order: { id: order.orderPubkey ?? null, position: order.positionPubkey ?? positionId } },
  };
}

/// A transaction that collects a settled position's payout, for the owner to sign.
export async function buildClaim({ fetchImpl = fetch, owner, positionId, apiKey }) {
  if (!solanaAddress(owner) || !solanaAddress(positionId)) return { status: 400, body: { error: "A position and its owner are required.", reason: "invalid" } };
  let out;
  try {
    out = await call(fetchImpl, `/positions/${positionId}/claim`, { method: "POST", apiKey, body: { ownerPubkey: owner } });
  } catch {
    return { status: 502, body: { error: "Jupiter could not be reached.", reason: "unreachable" } };
  }
  if (!out.ok || !out.json?.transaction) return { status: 502, body: { error: out.json?.message || "This payout can't be collected yet.", reason: "unavailable" } };
  return {
    status: 200,
    body: { transaction: out.json.transaction, lastValidBlockHeight: out.json.txMeta?.lastValidBlockHeight ?? null, payout: micro(out.json.position?.payoutAmountUsd) },
  };
}

/// What a wallet holds, as the app shows it.
/// A Yes/No market's title is the answer it asks about ("Jon Ossoff"), so its side is Yes or
/// No and the answer travels as `outcome`; a named side's title is the side itself ("Up").
export function summarizePosition(position) {
  const marketId = String(position?.marketId ?? "");
  const isYes = Boolean(position?.isYes);
  const title = String(position?.eventMetadata?.title ?? "");
  const marketTitle = String(position?.marketMetadata?.title ?? "");
  const binary = /^POLY-\d+$/.test(marketId);
  return {
    id: String(position?.pubkey ?? ""),
    marketId,
    isYes,
    title,
    side: binary ? (isYes ? "Yes" : "No") : marketTitle,
    outcome: binary && marketTitle !== title ? marketTitle : "",
    event: String(position?.eventId ?? position?.eventMetadata?.eventId ?? "").replace(/^POLY-/, ""),
    image: position?.eventMetadata?.imageUrl ? String(position.eventMetadata.imageUrl) : null,
    // `contracts` is whole shares; a fill can leave a fraction more.
    shares: Number(position?.contractsDecimal ?? position?.contracts ?? 0),
    cost: micro(position?.totalCostUsd),
    value: micro(position?.valueUsd),
    pnl: micro(position?.pnlUsd),
    payout: micro(position?.payoutUsd),
    claimable: Boolean(position?.claimable),
    claimed: Boolean(position?.claimed),
    // When the round ends (unix seconds), so a bet that's losing stays listed until then.
    closes: Number(position?.marketMetadata?.closeTime ?? position?.eventMetadata?.closeTime) || null,
  };
}

export async function positions({ fetchImpl = fetch, owner, apiKey }) {
  if (!solanaAddress(owner)) return { status: 400, body: { error: "A Solana address is required.", reason: "invalid" } };
  try {
    const { ok, json } = await call(fetchImpl, `/positions?ownerPubkey=${owner}`, { apiKey });
    if (!ok) return { status: 502, body: { error: "Positions could not be read right now.", reason: "unavailable" } };
    return { status: 200, body: { positions: (Array.isArray(json?.data) ? json.data : []).map(summarizePosition) } };
  } catch {
    return { status: 502, body: { error: "Positions could not be read right now.", reason: "unreachable" } };
  }
}

/// Everything that happened to an owner's bets, newest first: orders, fills, losses and payouts,
/// a page of `size` at a time. `complete` is false when a later page couldn't be read.
export async function ownerHistory({ fetchImpl = fetch, owner, apiKey, pages = 10, size = 100 }) {
  if (!solanaAddress(owner)) return null;
  const events = [];
  for (let page = 0; page < pages; page += 1) {
    const { ok, json } = await call(fetchImpl, `/history?ownerPubkey=${owner}&start=${page * size}&end=${(page + 1) * size}`, { apiKey });
    if (!ok || !Array.isArray(json?.data)) return page === 0 ? null : { events, complete: false };
    events.push(...json.data);
    if (!json.pagination?.hasNext) return { events, complete: true };
  }
  return { events, complete: false };
}

/// Jupiter's ranking of its prediction traders for a period ("weekly", "monthly", "all_time").
export async function leaderboard({ fetchImpl = fetch, period = "monthly", metric = "pnl", limit = 100, apiKey }) {
  const { ok, json } = await call(fetchImpl, `/leaderboards?period=${period}&metric=${metric}&limit=${limit}`, { apiKey });
  return ok && Array.isArray(json?.data) ? json.data : null;
}

/// One owner's all-time record on Jupiter's prediction markets.
export async function ownerProfile({ fetchImpl = fetch, owner, apiKey }) {
  if (!solanaAddress(owner)) return null;
  const { ok, json } = await call(fetchImpl, `/profiles/${owner}`, { apiKey });
  return ok && json?.ownerPubkey ? json : null;
}

/// Sends a signed order or claim through Jupiter, which lands it and tells its keepers.
export async function sendSigned({ fetchImpl = fetch, transaction, apiKey }) {
  if (typeof transaction !== "string" || !/^[A-Za-z0-9+/]{100,4000}={0,2}$/.test(transaction)) return { status: 400, body: { error: "A signed transaction is required.", reason: "invalid" } };
  try {
    const { ok, json } = await call(fetchImpl, "/execute", { method: "POST", apiKey, timeoutMs: 30_000, body: { signedTransaction: transaction } });
    const signature = json?.signature ?? json?.txSignature ?? json?.txid ?? null;
    if (!ok || !signature || (json.status && json.status !== "Success")) return { status: 502, body: { error: "Solana didn't take this. Nothing was spent.", reason: "rejected" } };
    return { status: 200, body: { signature: String(signature) } };
  } catch {
    // Unknown, not failed: the transaction may have landed before the connection dropped.
    return { status: 504, body: { error: "This is taking longer than usual. Check your bets before trying again.", reason: "unknown" } };
  }
}

/// What a wallet holds on Solana that matters to betting: both dollars and the SOL that pays fees.
async function readHoldings(fetchImpl, owner, apiKey) {
  const { ok, json } = await call(fetchImpl, `/holdings/${owner}`, { base: ULTRA, apiKey }).catch(() => ({ ok: false }));
  return ok && json ? json : null;
}

const HELD = new Map();
const HELD_FRESH_MS = 8_000;
const HELD_STANDS_MS = 60_000;

/// Jupiter's answer for what the owner holds on that side, as it sent it. Jupiter answers this
/// only a few times a window, and several pages ask at once (balance, positions, the ticket,
/// the tokens held), so an answer is kept for eight seconds and shared by everyone asking in
/// that time; when Jupiter won't answer, the last one stands for up to a minute rather than
/// the page being told nothing. `fresh` asks again regardless, for the moment before money
/// moves, and falls back the same way.
export async function holdingsJSON({ fetchImpl = fetch, owner, apiKey, fresh = false }) {
  if (!solanaAddress(owner)) return null;
  // A caller that brings its own fetch (a test) gets no memory.
  if (fetchImpl !== fetch) return readHoldings(fetchImpl, owner, apiKey);
  const seen = HELD.get(owner);
  if (seen?.value && !fresh && !seen.spent && Date.now() - seen.at < HELD_FRESH_MS) return seen.value;
  if (seen?.pending) return seen.pending;
  const pending = (async () => {
    let value = await readHoldings(fetchImpl, owner, apiKey);
    if (!value) {
      await new Promise((resolve) => setTimeout(resolve, 450));
      value = await readHoldings(fetchImpl, owner, apiKey);
    }
    const last = HELD.get(owner);
    if (value) { HELD.set(owner, { at: Date.now(), value }); return value; }
    HELD.set(owner, { at: last?.at ?? 0, value: last?.value ?? null, spent: last?.spent });
    return last?.value && Date.now() - last.at < HELD_STANDS_MS ? last.value : null;
  })();
  HELD.set(owner, { at: seen?.at ?? 0, value: seen?.value ?? null, spent: seen?.spent, pending });
  if (HELD.size > 2_000) for (const [key, entry] of HELD) { if (!entry.pending && Date.now() - entry.at > HELD_STANDS_MS) HELD.delete(key); }
  return pending;
}

/// The owner has just spent or been paid: the answer held for them is out of date, so the next
/// read asks Jupiter again. It still stands if Jupiter won't answer.
export function forgetHoldings(owner) {
  const seen = HELD.get(owner);
  if (seen) HELD.set(owner, { ...seen, spent: true });
}

/// The dollars and SOL on that side: USDC that arrived from Desk, JupUSD that bets paid out.
export async function holdings({ fetchImpl = fetch, owner, apiKey, fresh = false }) {
  const json = await holdingsJSON({ fetchImpl, owner, apiKey, fresh });
  if (!json) return null;
  const held = (mint) => (Array.isArray(json.tokens?.[mint]) ? json.tokens[mint] : []).reduce((sum, account) => sum + (Number(account?.uiAmount) || 0), 0);
  const raw = (mint) => (Array.isArray(json.tokens?.[mint]) ? json.tokens[mint] : []).reduce((sum, account) => sum + (Number(account?.amount) || 0), 0);
  return { sol: Number(json.uiAmount) || 0, usdc: held(USDC), jupusd: held(JUPUSD), usdcRaw: raw(USDC), jupusdRaw: raw(JUPUSD) };
}

/// A swap for the owner to sign, quoted by Jupiter Ultra. `gasless` is whether someone else
/// pays the network fee, which is the only kind a wallet with no SOL can make.
export async function swapQuote({ fetchImpl = fetch, owner, from, to, amount, apiKey }) {
  if (!solanaAddress(owner) || !solanaAddress(from) || !solanaAddress(to) || !(Number.isSafeInteger(amount) && amount > 0)) return null;
  const query = new URLSearchParams({ inputMint: from, outputMint: to, amount: String(amount), taker: owner });
  const { ok, json } = await call(fetchImpl, `/order?${query}`, { base: ULTRA, apiKey });
  if (!ok || !json?.transaction || !json?.requestId) return null;
  return { transaction: json.transaction, request: String(json.requestId), out: Number(json.outAmount) || 0, gasless: json.gasless === true };
}

export async function swapSend({ fetchImpl = fetch, transaction, request, apiKey }) {
  if (typeof transaction !== "string" || !/^[A-Za-z0-9+/]{100,4000}={0,2}$/.test(transaction) || !/^[0-9a-f-]{20,64}$/i.test(String(request ?? ""))) return { status: 400, body: { error: "A signed swap is required.", reason: "invalid" } };
  try {
    const { ok, json } = await call(fetchImpl, "/execute", { base: ULTRA, method: "POST", apiKey, timeoutMs: 30_000, body: { signedTransaction: transaction, requestId: request } });
    if (!ok || json?.status !== "Success" || !json?.signature) return { status: 502, body: { error: "The swap didn't go through. Nothing was spent.", reason: "rejected" } };
    return { status: 200, body: { signature: String(json.signature) } };
  } catch {
    return { status: 504, body: { error: "This is taking longer than usual. Check your balance before trying again.", reason: "unknown" } };
  }
}
