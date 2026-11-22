import { PERPS, PREDICTION, SWAPS, Refused, postJSON, signSolana, topUpSolana } from "./bets.js";
import { deriveSolanaKey } from "./keys.js";
import { session } from "./session.js";

// The trades a signed-in browser makes on the side that pays for perps and bets, as the
// phone makes them. Each one derives the key for that one action and wipes it after; a
// transaction is signed only if it is addressed to the account and calls nothing but the
// programs that kind of trade uses.

const read = (view, who) => fetch(`/api/market-snapshot?view=${view}&owner=${who}`, { cache: "no-store" }).then((r) => r.json());

/// The first bet or trade sets the account up, and that one is the phone's.
async function requireSetUp(who) {
  const account = await read("bets", who);
  if (account.balance && !account.balance.fuelled && account.fuel > 0) {
    throw new Refused("Your first trade sets up your account, so make it in the app. After that, trade here any time.");
  }
  return account;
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
    await requireSetUp(who);
    const short = usd - ((await read("perps", who)).usdc ?? 0);
    if (short > 0.005) {
      await topUpSolana({ current, owner: who, short, progress, arrived: async () => ((await read("perps", who)).usdc ?? 0) >= usd - 0.005 });
    }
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
    let overview = await requireSetUp(who);
    for (const bet of (overview.bets ?? []).filter((b) => b.claimable && !b.claimed)) {
      progress("Collecting a win first…");
      const claim = await postJSON("/api/market-snapshot?view=bet-claim", { owner: who, position: bet.id });
      await postJSON("/api/market-snapshot?view=bet-send", { transaction: signSolana(claim.transaction, key, PREDICTION) });
      overview = null;
    }
    overview ??= await read("bets", who);
    const short = usd - (overview.balance?.dollars ?? 0);
    if (short > 0.005) {
      await topUpSolana({ current, owner: who, short, progress, arrived: async () => ((await read("bets", who)).balance?.dollars ?? 0) >= usd - 0.005 });
    }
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
    await requireSetUp(who);
    const short = usd - ((await read("perps", who)).usdc ?? 0);
    if (short > 0.005) {
      await topUpSolana({ current, owner: who, short, progress, arrived: async () => ((await read("perps", who)).usdc ?? 0) >= usd - 0.005 });
    }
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
