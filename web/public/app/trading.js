import { PERPS, PHOENIX, PREDICTION, QUOTED, SWAPS, Refused, postJSON, signSolana, topUpSolana } from "./bets.js";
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

/// Opens a position. With `cover` (the offer from view=perp-protect and what to spend on it),
/// the market that pays if the coin touches the trade's liquidation price is bought right
/// after, under the same unlock. The trade is already out by then, so cover that fails is
/// reported as `covered: false` and never as the trade failing.
export function openPerp({ symbol, side, usd, leverage, cover = null, progress = () => {} }) {
  return withKey(async (key, current) => {
    const who = key.address;
    const account = await read("bets", who);
    // Short of SOL as well, the fee swap comes out of the dollars moved across.
    const needs = usd + (cover ? cover.usd : 0) + (account.balance.fuelled ? 0 : FEES_USD);
    const short = needs - (await read("perps", who)).usdc;
    if (short > 0.005) {
      await topUpSolana({ current, owner: who, short, progress, arrived: async () => ((await peek("perps", who))?.usdc ?? 0) >= needs - 0.005 });
    }
    await ensureFees(key, who, short > 0.005 ? await read("bets", who) : account, progress);
    progress("Opening your trade…");
    const trade = await postJSON("/api/market-snapshot?view=perp-open", { owner: who, market: symbol, side, usd, leverage });
    await postJSON("/api/market-snapshot?view=perp-send", { transaction: signSolana(trade.transaction, key, PERPS), action: trade.action });
    if (!cover) return trade;
    progress("Covering it…");
    try {
      const order = await postJSON("/api/market-snapshot?view=bet-order", { owner: who, event: cover.event, market: cover.market, side: cover.side, usd: cover.usd, price: cover.price, purpose: "protect" });
      await postJSON("/api/market-snapshot?view=bet-send", { transaction: signSolana(order.transaction, key, PREDICTION) });
      return { ...trade, covered: true, cover: order };
    } catch {
      return { ...trade, covered: false };
    }
  });
}

export function closePerp(position) {
  return withKey(async (key) => {
    const trade = await postJSON("/api/market-snapshot?view=perp-close", { owner: key.address, position });
    await postJSON("/api/market-snapshot?view=perp-send", { transaction: signSolana(trade.transaction, key, PERPS), action: trade.action });
    return trade;
  });
}

// ---------- Phoenix ----------

const phoenixAccount = async (who) => {
  const response = await fetch(`/api/market-snapshot?view=phx-account&owner=${who}`, { cache: "no-store" }).catch(() => null);
  return response?.ok ? response.json().catch(() => null) : null;
};

/// Waits until Phoenix's view of the account shows what a sent step did (the phone's waitForStep).
async function phoenixLanded(step, who, before) {
  for (let i = 0; i < 20; i += 1) {
    await wait(1_200);
    const now = await phoenixAccount(who);
    if (!now) continue;
    if (step === "fuel" && (now.setUp === 0 || (now.sol ?? 0) > (before?.sol ?? 0) + 0.001)) return;
    if (step === "register" && now.registered) return;
    if (step === "deposit" && now.idle > (before?.idle ?? 0) + 0.009) return;
    if (step === "close" && (now.positions.length < (before?.positions?.length ?? 0) || now.idle > (before?.idle ?? 0) + 0.009)) return;
    if (!["fuel", "register", "deposit", "close"].includes(step)) return;
  }
  throw new Refused("Phoenix is taking longer than usual. Your money is safe; try again in a moment.");
}

/// Opens an isolated Phoenix position, as the phone does: dollars moved across if the Solana
/// side is short, then each step signed as the server builds it (SOL for fees, the account the
/// first time, the dollars it needs, the order), each landing before the next is built. With
/// `cover`, the price-touch market is bought after, under the same unlock.
export function openPhoenix({ symbol, side, usd, leverage, cover = null, progress = () => {} }) {
  return withKey(async (key, current) => {
    const who = key.address;
    let account = await phoenixAccount(who);
    if (!account || account.usdc == null) throw new Refused("Your balance couldn't be read just now, so nothing was moved. Try again in a moment.");
    const needs = Math.max(0, usd - (account.idle ?? 0)) + (cover ? cover.usd : 0) + (account.setUp ?? 0);
    if (needs - account.usdc > 0.005) {
      await topUpSolana({ current, owner: who, short: needs - account.usdc, progress, arrived: async () => ((await phoenixAccount(who))?.usdc ?? 0) >= needs - 0.005 });
      account = await phoenixAccount(who);
    }
    let trade = null;
    for (let i = 0; i < 6 && !trade; i += 1) {
      const step = await postJSON("/api/market-snapshot?view=phx-open", { owner: who, symbol, side, usd, leverage });
      if (!step.transaction) break;
      if (step.step === "fuel") {
        progress("Setting up…");
        await postJSON("/api/market-snapshot?view=bet-fuel-send", { transaction: signSolana(step.transaction, key, QUOTED), request: step.request ?? "" });
      } else {
        progress(step.step === "register" ? "Opening your Phoenix account…" : step.step === "deposit" ? "Moving money to Phoenix…" : "Opening your trade…");
        await postJSON("/api/market-snapshot?view=phx-send", { owner: who, step: step.step === "order" ? "order" : step.step, transaction: signSolana(step.transaction, key, PHOENIX), ...(step.onboarder ? { onboarder: step.onboarder } : {}) });
        if (step.step === "order") { trade = step; break; }
      }
      await phoenixLanded(step.step, who, account);
      account = await phoenixAccount(who) ?? account;
    }
    if (!trade) throw new Refused("Phoenix didn't take this trade. Nothing was spent on it.");
    if (!cover) return trade;
    progress("Covering it…");
    try {
      const order = await postJSON("/api/market-snapshot?view=bet-order", { owner: who, event: cover.event, market: cover.market, side: cover.side, usd: cover.usd, price: cover.price, purpose: "protect" });
      await postJSON("/api/market-snapshot?view=bet-send", { transaction: signSolana(order.transaction, key, PREDICTION) });
      return { ...trade, covered: true, cover: order };
    } catch {
      return { ...trade, covered: false };
    }
  });
}

/// Closes a Phoenix position whole: the position, then its dollars back to the Solana wallet.
/// Resolves to what it paid back, as the server last estimated it.
export function closePhoenix({ symbol, progress = () => {} }) {
  return withKey(async (key) => {
    const who = key.address;
    let account = await phoenixAccount(who);
    let back = null;
    for (let i = 0; i < 4; i += 1) {
      const step = await postJSON("/api/market-snapshot?view=phx-close", { owner: who, symbol });
      if (!step.transaction) break;
      progress(step.step === "close" ? "Closing…" : "Moving money back…");
      await postJSON("/api/market-snapshot?view=phx-send", { owner: who, step: step.step, transaction: signSolana(step.transaction, key, PHOENIX) });
      if (step.step === "close") back = step.receive ?? null;
      if (step.step === "withdraw") break;
      await phoenixLanded(step.step, who, account);
      account = await phoenixAccount(who) ?? account;
    }
    return back;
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
/// A bet built before anyone taps, so that the tap only has to sign and send it. Only the
/// account's address is needed, and nothing is signed or spent by building one.
export function prepareBet({ owner, round, side, usd, price }) {
  return postJSON("/api/market-snapshot?view=bet-order", { owner, event: round.id, market: round.market, side: side === "up" ? 0 : 1, usd, price });
}

/// How long a bet built ahead may wait for its tap: Solana takes a transaction for about a
/// minute after it was built.
const PREPARED_MS = 30_000;
/// The only refusals the quick way carries on from: the build said the account can't pay as it
/// stands, so the page's read of it was out of date. Nothing was sent, so nothing can land
/// twice. A bet that was sent and refused, or whose outcome isn't known, is never sent again
/// without the person asking.
const SHORT = new Set(["funds", "fuel", "unavailable"]);

/// Places an Up or Down bet.
///
/// The quick way, when the page already knows the money is there (`account`, its own recent
/// read of that side): sign the bet built ahead (`prepared`) and send it. Nothing is read and
/// nothing is moved, so it takes as long as Solana does to land it.
///
/// The long way, when that side is short: waiting wins are collected, AUSD is moved across,
/// fees are set aside if they have to be, and then the bet is placed.
export function placeBet({ round, side, usd, price, account = null, prepared = null, progress = () => {} }) {
  return withKey(async (key, current) => {
    const who = key.address;
    const build = () => prepareBet({ owner: who, round, side, usd, price });
    const send = (order) => postJSON("/api/market-snapshot?view=bet-send", { transaction: signSolana(order.transaction, key, PREDICTION) });

    if (account?.balance?.fuelled && account.balance.dollars >= usd - 0.005) {
      try {
        const order = prepared && Date.now() - prepared.at < PREPARED_MS ? prepared.order : await build();
        await send(order);
        return order;
      } catch (error) {
        if (!(error instanceof Refused) || !SHORT.has(error.reason)) throw error;
      }
    }

    let overview = await read("bets", who);
    const short = () => usd + (overview.balance.fuelled ? 0 : FEES_USD) - overview.balance.dollars;
    // One line, said once, and only when there is something to wait for.
    if (short() > 0.005 || !overview.balance.fuelled) progress("Getting your balance ready. This takes a few seconds, once.");
    if (short() > 0.005) {
      for (const bet of (overview.bets ?? []).filter((b) => b.claimable && !b.claimed)) {
        const claim = await postJSON("/api/market-snapshot?view=bet-claim", { owner: who, position: bet.id });
        await send(claim);
        overview = null;
      }
      overview ??= await read("bets", who);
    }
    if (short() > 0.005) {
      const needs = usd + (overview.balance.fuelled ? 0 : FEES_USD);
      await topUpSolana({ current, owner: who, short: short(), arrived: async () => ((await peek("bets", who))?.balance?.dollars ?? 0) >= needs - 0.005 });
      overview = await read("bets", who);
    }
    await ensureFees(key, who, overview, () => {});
    const order = await build();
    await send(order);
    return order;
  });
}

/// After a bet, out of the person's way: wins that were waiting are collected, and once the
/// bet's own deposits have come back, fees are set aside if the next bet would otherwise have
/// to stop for them. Resolves to what was done, for the page to say.
export function afterBet({ winners = [] } = {}) {
  return withKey(async (key) => {
    const who = key.address;
    const done = { collected: 0, fees: false };
    for (const bet of winners) {
      try {
        const claim = await postJSON("/api/market-snapshot?view=bet-claim", { owner: who, position: bet.id });
        await postJSON("/api/market-snapshot?view=bet-send", { transaction: signSolana(claim.transaction, key, PREDICTION) });
        done.collected += 1;
      } catch { /* it stays in the list with its Collect button */ }
    }
    // A bet holds some SOL for a few seconds until it has filled: looked at sooner, the
    // account reads as short of fees when it isn't.
    await wait(10_000);
    const account = await peek("bets", who);
    if (account && !account.balance.fuelled && account.balance.canFuel) {
      await ensureFees(key, who, account, () => {});
      done.fees = true;
    }
    return done;
  }).catch(() => ({ collected: 0, fees: false }));
}

/// Where a placed bet ended up: "filled", "failed" (the stake came back) or "pending".
export async function betOutcome(order) {
  const id = order?.order?.id;
  if (!id) return "pending";
  for (let i = 0; i < 20; i += 1) {
    await wait(1_200);
    const seen = await fetch(`/api/market-snapshot?view=bet-status&order=${id}`, { cache: "no-store" }).then((r) => r.json()).catch(() => null);
    if (seen?.status === "filled" || seen?.status === "failed") return seen.status;
  }
  return "pending";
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
