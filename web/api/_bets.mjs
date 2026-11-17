/// Real prediction bets, placed on Solana through Jupiter and signed on the phone.
///
/// Nothing here holds a key or moves money. Every route that changes anything hands back a
/// transaction for the owner's phone to sign, and a second route sends the signed result:
///
///   GET  view=bets&owner=            the predictions balance and every open bet
///   POST view=bet-order              { owner, event, market, side, usd } → a bet to sign
///   POST view=bet-claim              { owner, position } → a payout to sign
///   POST view=bet-send               { transaction } → sent
///   GET  view=bet-status&order=      how far along a bet's fill is
///   POST view=bet-fuel               { owner } → a swap that buys the wallet its SOL, to sign
///   POST view=bet-fuel-send          { transaction, request } → sent
///
/// The balance is in dollars: USDC that arrived from Desk plus JupUSD that bets paid out. A
/// bet spends JupUSD first, so winnings are re-bet without a swap.

import { JUPUSD, MIN_USD, SOL, USDC, buildClaim, buildOrder, holdings, jupiterEvent, orderStatus, positions, resolveSide, sendSigned, swapQuote, swapSend } from "./_jupiter.mjs";
import { inspectTransaction } from "./_solana-tx.mjs";

/// A bet needs about 0.0075 SOL free while it is open (deposits that come back) and a first
/// bet another 0.0015 for the wallet's JupUSD account. Below this the wallet is fuelled first.
export const MIN_SOL = 0.012;
/// What one fuelling spends, in dollars: about 0.02 SOL.
export const FUEL_USD = 1.5;

const round = (value, places) => Math.round(value * 10 ** places) / 10 ** places;
const refusal = (status, error, reason) => ({ status, body: { error, reason } });

export function balanceOf(held) {
  const dollars = Math.floor((held.usdc + held.jupusd) * 100) / 100;
  return { dollars, sol: round(held.sol, 6), fuelled: held.sol >= MIN_SOL, canFuel: Math.max(held.usdc, held.jupusd) >= FUEL_USD };
}

/// The dollar a bet of `usd` is paid from: winnings first, then what was deposited.
export function mintFor(held, usd) {
  if (held.jupusd >= usd) return JUPUSD;
  if (held.usdc >= usd) return USDC;
  return null;
}

function signersOf(transaction) {
  try { return inspectTransaction(Buffer.from(transaction, "base64")).signers; } catch { return []; }
}
const addressedTo = (transaction, owner) => signersOf(transaction).includes(owner);

export async function overview({ fetchImpl = fetch, owner }) {
  const held = await holdings({ fetchImpl, owner });
  if (!held) return refusal(502, "Your predictions balance could not be read right now.", "unavailable");
  const open = await positions({ fetchImpl, owner });
  if (open.status !== 200) return open;
  return { status: 200, body: { observedAt: Date.now(), balance: balanceOf(held), minimum: MIN_USD, fuel: FUEL_USD, bets: open.body.positions } };
}

export async function order({ fetchImpl = fetch, owner, event, market, side, usd }) {
  const index = Number(side);
  if (index !== 0 && index !== 1) return refusal(400, "Pick a side.", "invalid");
  const amount = Number(usd);
  if (!Number.isFinite(amount) || amount < MIN_USD) return refusal(400, `The smallest bet is $${MIN_USD}.`, "minimum");
  const held = await holdings({ fetchImpl, owner });
  if (!held) return refusal(502, "Your predictions balance could not be read right now.", "unavailable");
  if (held.sol < MIN_SOL) return refusal(409, "Your predictions balance needs setting up first.", "fuel");
  const mint = mintFor(held, amount);
  if (!mint) return refusal(402, "There isn't enough in your predictions balance for this.", "funds");
  const listed = await jupiterEvent({ fetchImpl, polymarketEventId: event });
  const picked = listed ? resolveSide(listed, market, index) : null;
  if (!picked) return refusal(404, "That market can't be bet on yet.", "unlisted");
  if (!picked.open) return refusal(409, "That market has closed.", "closed");
  const built = await buildOrder({ fetchImpl, owner, marketId: picked.marketId, isYes: picked.isYes, usd: amount, mint });
  if (built.status !== 200) return built;
  if (!addressedTo(built.body.transaction, owner)) return refusal(502, "Jupiter could not build this bet.", "unavailable");
  return { status: 200, body: { ...built.body, side: picked.label, price: picked.buy } };
}

export async function claim({ fetchImpl = fetch, owner, position }) {
  const built = await buildClaim({ fetchImpl, owner, positionId: position });
  if (built.status !== 200) return built;
  if (!addressedTo(built.body.transaction, owner)) return refusal(502, "This payout can't be collected yet.", "unavailable");
  return built;
}

/// A swap of FUEL_USD into SOL that costs the wallet no SOL to make.
export async function fuel({ fetchImpl = fetch, owner }) {
  const held = await holdings({ fetchImpl, owner });
  if (!held) return refusal(502, "Your predictions balance could not be read right now.", "unavailable");
  if (held.sol >= MIN_SOL) return refusal(409, "Your predictions balance is already set up.", "fuelled");
  const from = held.usdc >= FUEL_USD ? USDC : held.jupusd >= FUEL_USD ? JUPUSD : null;
  if (!from) return refusal(402, "Add funds to your predictions balance first.", "funds");
  const quote = await swapQuote({ fetchImpl, owner, from, to: SOL, amount: Math.round(FUEL_USD * 1_000_000) });
  // Someone else has to be the fee payer: this wallet has nothing to pay one with.
  const signers = quote ? signersOf(quote.transaction) : [];
  if (!quote?.gasless || signers[0] === owner || !signers.includes(owner)) {
    return refusal(502, "Setting up your predictions balance didn't work. Try again in a moment.", "unavailable");
  }
  return { status: 200, body: { transaction: quote.transaction, request: quote.request, sol: quote.out / 1e9, usd: FUEL_USD } };
}

const POSTS = new Set(["bet-order", "bet-claim", "bet-send", "bet-fuel", "bet-fuel-send"]);

/// The `bets` and `bet-*` views, served by the market-snapshot function.
export async function handleBets(req, res, { fetchImpl = fetch } = {}) {
  const view = String(req.query.view);
  const posts = POSTS.has(view);
  if (posts !== (req.method === "POST")) return res.status(405).json({ error: posts ? "POST required" : "GET required" });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  res.setHeader("Cache-Control", "no-store");
  try {
    let out;
    if (view === "bets") out = await overview({ fetchImpl, owner: req.query.owner });
    else if (view === "bet-order") out = await order({ fetchImpl, owner: body.owner, event: body.event, market: body.market, side: body.side, usd: body.usd });
    else if (view === "bet-claim") out = await claim({ fetchImpl, owner: body.owner, position: body.position });
    else if (view === "bet-send") out = await sendSigned({ fetchImpl, transaction: body.transaction });
    else if (view === "bet-fuel") out = await fuel({ fetchImpl, owner: body.owner });
    else if (view === "bet-fuel-send") out = await swapSend({ fetchImpl, transaction: body.transaction, request: body.request });
    else if (view === "bet-status") {
      const state = await orderStatus({ fetchImpl, orderId: req.query.order });
      out = state ? { status: 200, body: { status: String(state.status ?? state.data?.status ?? "unknown") } } : refusal(404, "That bet wasn't found.", "missing");
    } else out = refusal(404, "Not found.", "missing");
    return res.status(out.status).json(out.body);
  } catch {
    return res.status(502).json({ error: "Bets could not be reached right now.", reason: "unreachable" });
  }
}
