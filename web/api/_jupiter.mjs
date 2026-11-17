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
export const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/// Jupiter's own dollar. Markets are held in it: an order swaps the deposit into JupUSD on the
/// way in, and a payout arrives as JupUSD, not as the mint that was deposited.
export const JUPUSD = "JuprjznTrTSp2UFa3ZBUFgwdAmtZCq4MQCwysN55USD";
/// Jupiter refuses a smaller order when it builds one.
export const MIN_USD = 5;

const micro = (value) => { const n = Number(value); return Number.isFinite(n) ? n / 1_000_000 : null; };
const solanaAddress = (value) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(value ?? ""));

export const jupiterEventId = (polymarketEventId) => `POLY-${polymarketEventId}`;

async function call(fetchImpl, path, { method = "GET", body, apiKey = process.env.JUPITER_API_KEY, timeoutMs = 10_000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${JUPITER}${path}`, {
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

const REASONS = {
  INSUFFICIENT_FUNDS: { status: 402, reason: "funds", error: "There isn't enough in the predictions balance for this." },
};

/// A transaction that buys `usd` of one side, for the owner to sign. Nothing moves until they do.
export async function buildOrder({ fetchImpl = fetch, owner, marketId, isYes = true, usd, apiKey }) {
  if (!solanaAddress(owner)) return { status: 400, body: { error: "A Solana address is required.", reason: "invalid" } };
  if (!/^POLY-\d+(-[01])?$|^BISON-[1-9A-HJ-NP-Za-km-z]+-(UP|DOWN)$/.test(String(marketId ?? ""))) return { status: 400, body: { error: "That market can't be traded.", reason: "invalid" } };
  const amount = Math.round(Number(usd) * 1_000_000);
  if (!Number.isFinite(amount) || amount < MIN_USD * 1_000_000) return { status: 400, body: { error: `The smallest order is $${MIN_USD}.`, reason: "minimum" } };
  let out;
  try {
    out = await call(fetchImpl, "/orders", { method: "POST", apiKey, body: { ownerPubkey: owner, marketId, isYes, isBuy: true, depositAmount: String(amount), depositMint: USDC } });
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
        shares: order.contracts != null ? Number(order.contracts) : null,
        cost: micro(order.orderCostUsd),
        fee: micro(order.estimatedTotalFeeUsd),
      },
    },
  };
}

/// How far along an order is: created, partiallyfilled, filled or failed.
export async function orderStatus({ fetchImpl = fetch, orderId, apiKey }) {
  if (!solanaAddress(orderId)) return null;
  const { ok, json } = await call(fetchImpl, `/orders/status/${orderId}`, { apiKey });
  return ok ? json : null;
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
export function summarizePosition(position) {
  return {
    id: String(position?.pubkey ?? ""),
    marketId: String(position?.marketId ?? ""),
    isYes: Boolean(position?.isYes),
    title: String(position?.eventMetadata?.title ?? ""),
    side: String(position?.marketMetadata?.title ?? ""),
    // `contracts` is whole shares; a fill can leave a fraction more.
    shares: Number(position?.contractsDecimal ?? position?.contracts ?? 0),
    cost: micro(position?.totalCostUsd),
    value: micro(position?.valueUsd),
    pnl: micro(position?.pnlUsd),
    payout: micro(position?.payoutUsd),
    claimable: Boolean(position?.claimable),
    claimed: Boolean(position?.claimed),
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
