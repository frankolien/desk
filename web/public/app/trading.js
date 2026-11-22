import { PERPS, PREDICTION, QUOTED, SWAPS, Refused, postJSON, signSolana, topUpSolana } from "./bets.js";
import { deriveSolanaKey } from "./keys.js";
import { session } from "./session.js";

// The trades a signed-in browser makes on the side that pays for perps and bets, as the
// phone makes them. Each one derives the key for that one action and wipes it after; a
// transaction is signed only if it is addressed to the account and calls nothing but the
// programs that kind of trade uses.

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fetchView = (view, who) => fetch(`/api/market-snapshot?view=${view}&owner=${who}`, { cache: "no-store" }).then((r) => r.json()).catch(() => null);
const readable = (view, out) => Boolean(out) && !out.error && (view === "perps" ? out.usdc != null : out.balance != null);

/// The account's balance on that side, read up to three times. A balance that can't be read
/// is never taken for an empty one: a trade that topped up on a failed read would move money
/// that didn't need moving.
async function read(view, who) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const out = await fetchView(view, who);
    if (readable(view, out)) return out;
    await wait(800 * (attempt + 1));
  }
  throw new Refused("Your balance couldn't be read just now, so nothing was moved. Try again in a moment.");
}
/// One look, for watching money arrive: null when it can't be read this time.
const peek = async (view, who) => { const out = await fetchView(view, who); return readable(view, out) ? out : null; };

/// What is swapped into SOL when the account is short of it.
const FEES_USD = 1.5;

/// Network fees on that side are paid in SOL. Desk covers an account's first; after that,
/// when it runs low, $1.50 of the balance is swapped into SOL, which stays the account's.
/// The swap costs no SOL to make, and is signed only as a swap addressed to this account.
async function ensureFees(key, who, account, progress) {
  if (account.balance.fuelled || !account.balance.canFuel) return account;
  progress("Setting aside $1.50 for network fees…");
  try {
    const fuel = await postJSON("/api/market-snapshot?view=bet-fuel", { owner: who });
    await postJSON("/api/market-snapshot?view=bet-fuel-send", { transaction: signSolana(fuel.transaction, key, QUOTED), request: fuel.request });
  } catch (error) {
    // Already covered between the read and now: carry on. Anything else stops the trade.
    const again = await read("bets", who);
    if (again.balance.fuelled) return again;
    throw error;
  }
  for (let i = 0; i < 10; i += 1) {
    await wait(1_500);
    const next = await peek("bets", who);
    if (next?.balance.fuelled) return next;
  }
  return read("bets", who);
}

async function withKey(run) {
  const current = session();
  if (!current) throw new Refused("Unlock with your passkey first.");
  const key = deriveSolanaKey(current.prf);
  try { return await run(key, current); } finally { key.seed.fill(0); }
}

export function openPerp({ symbol, side, usd, leverage, progress = () => {} }) {
  return withKey(async (key, current) => {
    const who = key.address;
    const account = await read("bets", who);
    // Short of SOL as well, the fee swap comes out of the dollars moved across.
    const needs = usd + (account.balance.fuelled ? 0 : FEES_USD);
    const short = needs - (await read("perps", who)).usdc;
    if (short > 0.005) {
      await topUpSolana({ current, owner: who, short, progress, arrived: async () => ((await peek("perps", who))?.usdc ?? 0) >= needs - 0.005 });
    }
    await ensureFees(key, who, short > 0.005 ? await read("bets", who) : account, progress);
    progress("Opening your trade…");
    const trade = await postJSON("/api/market-snapshot?view=perp-open", { owner: who, market: symbol, side, usd, leverage });
    await postJSON("/api/market-snapshot?view=perp-send", { transaction: signSolana(trade.transaction, key, PERPS), action: trade.action });
    return trade;
  });
}

export function closePerp(position) {
  return withKey(async (key) => {
    const trade = await postJSON("/api/market-snapshot?view=perp-close", { owner: key.address, position });
    await postJSON("/api/market-snapshot?view=perp-send", { transaction: signSolana(trade.transaction, key, PERPS), action: trade.action });
    return trade;
  });
}

export function claimBet(position) {
  return withKey(async (key) => {
    const claim = await postJSON("/api/market-snapshot?view=bet-claim", { owner: key.address, position });
    await postJSON("/api/market-snapshot?view=bet-send", { transaction: signSolana(claim.transaction, key, PREDICTION) });
    return claim;
  });
}

/// An Up or Down bet: wins waiting to be collected are collected first, AUSD moves across if
/// the dollars there are short, then the bet is placed at the price that was on screen.
export function placeBet({ round, side, usd, price, progress = () => {} }) {
  return withKey(async (key, current) => {
    const who = key.address;
    let overview = await read("bets", who);
    for (const bet of (overview.bets ?? []).filter((b) => b.claimable && !b.claimed)) {
      progress("Collecting a win first…");
      const claim = await postJSON("/api/market-snapshot?view=bet-claim", { owner: who, position: bet.id });
      await postJSON("/api/market-snapshot?view=bet-send", { transaction: signSolana(claim.transaction, key, PREDICTION) });
      overview = null;
    }
    overview ??= await read("bets", who);
    const needs = usd + (overview.balance.fuelled ? 0 : FEES_USD);
    const short = needs - overview.balance.dollars;
    if (short > 0.005) {
      await topUpSolana({ current, owner: who, short, progress, arrived: async () => ((await peek("bets", who))?.balance?.dollars ?? 0) >= needs - 0.005 });
      overview = await read("bets", who);
    }
    await ensureFees(key, who, overview, progress);
    progress("Placing your bet…");
    const order = await postJSON("/api/market-snapshot?view=bet-order", { owner: who, event: round.id, market: round.market, side: side === "up" ? 0 : 1, usd, price });
    await postJSON("/api/market-snapshot?view=bet-send", { transaction: signSolana(order.transaction, key, PREDICTION) });
    return order;
  });
}

/// Buys `usd` dollars of a token from the dollars on that side, topped up from the wallet first
/// when they are short.
export function buyToken({ mint, symbol, usd, progress = () => {} }) {
  return withKey(async (key, current) => {
    const who = key.address;
    const account = await read("bets", who);
    const needs = usd + (account.balance.fuelled ? 0 : FEES_USD);
    const short = needs - (await read("perps", who)).usdc;
    if (short > 0.005) {
      await topUpSolana({ current, owner: who, short, progress, arrived: async () => ((await peek("perps", who))?.usdc ?? 0) >= needs - 0.005 });
    }
    await ensureFees(key, who, short > 0.005 ? await read("bets", who) : account, progress);
    progress(`Buying ${symbol}…`);
    const order = await postJSON("/api/market-snapshot?view=meme-order", { owner: who, mint, side: "buy", usd, symbol });
    await postJSON("/api/market-snapshot?view=meme-send", { transaction: signSolana(order.transaction, key, SWAPS), request: order.request });
    return order;
  });
}

/// Sells `fraction` (0 to 1) of what the account holds of a token; the dollars stay on that side.
export function sellToken({ mint, symbol, fraction }) {
  return withKey(async (key) => {
    const order = await postJSON("/api/market-snapshot?view=meme-order", { owner: key.address, mint, side: "sell", fraction, symbol });
    await postJSON("/api/market-snapshot?view=meme-send", { transaction: signSolana(order.transaction, key, SWAPS), request: order.request });
    return order;
  });
}

export { Refused };
