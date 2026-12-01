/// Real prediction bets, placed on Solana through Jupiter and signed on the phone.
///
/// Nothing here holds a key or moves money. Every route that changes anything hands back a
/// transaction for the owner's phone to sign, and a second route sends the signed result:
///
///   GET  view=bets&owner=            the predictions balance and every open bet
///   POST view=bet-order              { owner, event, market, side, usd } → a bet to sign
///   POST view=bet-sell               { owner, position } → selling an open bet now, to sign
///   POST view=bet-claim              { owner, position } → a payout to sign
///   POST view=bet-send               { transaction } → sent
///   GET  view=bet-status&order=      pending, filled or failed
///   POST view=bet-fuel               { owner } → a swap that buys the wallet its SOL, to sign
///   POST view=bet-fuel-send          { transaction, request } → sent (any quoted swap)
///   POST view=bet-cash               { owner, to } → the next cash-out step to sign
///   POST view=bet-cash-send          { transaction } → sent
///   GET  view=bet-cash-status&id=    pending, filled or failed
///   POST view=bet-pay                { owner, to, chainId, amount } → a send from this balance (_pay.mjs)
///   POST view=bet-pay-send           { transaction } → sent
///   GET  view=bet-history&owner=     every bet ever placed, one row each, and how it ended
///
/// The balance is in dollars: USDC that arrived from Desk plus JupUSD that bets paid out. A
/// bet spends JupUSD first, so winnings are re-bet without a swap.

import { JUPUSD, MIN_USD, SOL, USDC, buildClaim, buildOrder, buildSell, forgetHoldings, holdings, jupiterEvent, orderState, orderStatus, ownerHistory, positions, resolveSide, sendSigned, swapQuote, swapSend } from "./_jupiter.mjs";
import { predictionsTopUpKey } from "./_send.mjs";
import { solanaRpc } from "./_solana.mjs";
import crypto from "node:crypto";

import { ed25519 } from "@noble/curves/ed25519";

import { base58, compileTransaction, ed25519Signer, fromBase58, inspectTransaction, signTransaction } from "./_solana-tx.mjs";
import { redisStore } from "./_store.mjs";
import { waitUntil } from "@vercel/functions";
import { expect, landed } from "./_usage.mjs";
import { paySend, payOut } from "./_pay.mjs";

/// What one more bet needs free: about 0.0042 SOL of order deposits that come back seconds after
/// the fill, 0.0017 held by the position until it's claimed, and fees. A side's first bet also
/// opens its JupUSD account (0.0015), which the sponsor's 0.012 covers. Below this the side is
/// fuelled first. (0.012 was too strict: a side left at 0.0088 after one bet read as unset.)
export const MIN_SOL = 0.0065;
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

/// What Desk's sponsor sends a new predictions side: enough for a bet's refundable deposits and
/// fees, so the person's first bet costs them only their stake.
export const SPONSOR_LAMPORTS = 12_000_000n;
const SYSTEM = "11111111111111111111111111111111";

/// Desk's own Solana wallet, which pays new bettors' first network costs. Absent, the person
/// pays them from their first top-up instead (bet-fuel).
export function sponsorSigner(key = process.env.SOLANA_SPONSOR_KEY) {
  try { return key ? ed25519Signer(key) : null; } catch { return null; }
}

/// Sends SPONSOR_LAMPORTS to a predictions side Desk just funded, once per side and once per
/// Desk wallet that funded it. Returns whether it landed.
export async function sponsor({ store, rpc, signer, owner, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!store || !signer) return false;
  const funder = await store.get(predictionsTopUpKey(owner)).catch(() => null);
  if (!funder) return false;
  if (!(await store.set(`predictions:sponsored:${owner}`, String(funder), { nx: true }))) return false;
  if (!(await store.set(`predictions:sponsored-by:${String(funder).toLowerCase()}`, owner, { nx: true }))) return false;
  const latest = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2, 0);
  data.writeBigUInt64LE(SPONSOR_LAMPORTS, 4);
  const transfer = compileTransaction({
    payer: signer.address, blockhash: latest.value.blockhash,
    instructions: [{ programId: SYSTEM, data, keys: [{ pubkey: signer.address, isSigner: true, isWritable: true }, { pubkey: owner, isSigner: false, isWritable: true }] }],
  });
  const signature = await rpc("sendTransaction", [signTransaction(transfer, signer).toString("base64"), { encoding: "base64", preflightCommitment: "confirmed" }]);
  for (let i = 0; i < 16; i += 1) {
    await sleep(750);
    const seen = (await rpc("getSignatureStatuses", [[signature]]))?.value?.[0];
    if (seen?.err) return false;
    if (seen?.confirmationStatus === "confirmed" || seen?.confirmationStatus === "finalized") return true;
  }
  return false;
}

const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ASSOCIATED = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const Point = ed25519.ExtendedPoint ?? ed25519.Point;
const onCurve = (bytes) => { try { Point.fromHex(bytes); return true; } catch { return false; } };

/// A program-derived address: the first bump, counting down from 255, whose hash is off the curve.
export function programAddress(seeds, program) {
  for (let bump = 255; bump >= 0; bump -= 1) {
    const hash = crypto.createHash("sha256").update(Buffer.concat([...seeds, Buffer.from([bump]), fromBase58(program), Buffer.from("ProgramDerivedAddress")])).digest();
    if (!onCurve(hash)) return base58(hash);
  }
  throw new Error("no program address");
}

/// Where an owner's USDC lives on Solana: its associated token account.
export const usdcAccount = (owner) => programAddress([fromBase58(owner), fromBase58(TOKEN), fromBase58(USDC)], ASSOCIATED);

/// A first top-up to a Solana address with no USDC account would pay Relay to open one (about
/// $0.15, 1.6 to 3% of a small top-up, and over Desk's limit), so Desk's sponsor opens it
/// first. Once per funding Desk wallet. Returns whether the account is there afterwards.
export async function openUsdcAccount({ store, rpc, signer, owner, funder, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const account = usdcAccount(owner);
  const existing = await rpc("getAccountInfo", [account, { encoding: "base64", commitment: "confirmed" }]);
  if (existing?.value) return true;
  if (!store || !signer) return false;
  if (!(await store.set(`predictions:account-by:${String(funder).toLowerCase()}`, owner, { nx: true }))) return false;
  const latest = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
  const open = compileTransaction({
    payer: signer.address, blockhash: latest.value.blockhash,
    instructions: [{
      programId: ASSOCIATED, data: Buffer.from([1]),
      keys: [
        { pubkey: signer.address, isSigner: true, isWritable: true },
        { pubkey: account, isSigner: false, isWritable: true },
        { pubkey: owner, isSigner: false, isWritable: false },
        { pubkey: USDC, isSigner: false, isWritable: false },
        { pubkey: SYSTEM, isSigner: false, isWritable: false },
        { pubkey: TOKEN, isSigner: false, isWritable: false },
      ],
    }],
  });
  const signature = await rpc("sendTransaction", [signTransaction(open, signer).toString("base64"), { encoding: "base64", preflightCommitment: "confirmed" }]);
  for (let i = 0; i < 16; i += 1) {
    await sleep(750);
    const seen = (await rpc("getSignatureStatuses", [[signature]]))?.value?.[0];
    if (seen?.err) return false;
    if (seen?.confirmationStatus === "confirmed" || seen?.confirmationStatus === "finalized") return true;
  }
  return false;
}

export async function overview({ fetchImpl = fetch, owner, store = redisStore(), rpc = solanaRpc(undefined, fetchImpl), signer = sponsorSigner(), sleep }) {
  const held = await holdings({ fetchImpl, owner });
  if (!held) return refusal(502, "Your predictions balance could not be read right now.", "unavailable");
  // The first time a side Desk funded holds a bet's worth, Desk pays its network costs, so the
  // person is never asked for SOL or a setup charge. A sponsor too low to pay isn't promised:
  // on 20 Nov 2026 an empty one failed every gift and new bettors paid the setup themselves
  // while the app was told it was free.
  const ready = await sponsorCanPay({ rpc, signer });
  if (ready && held.sol < MIN_SOL && held.usdc + held.jupusd >= MIN_USD) {
    const landed = await sponsor({ store, rpc, signer, owner, ...(sleep ? { sleep } : {}) }).catch(() => false);
    if (landed) held.sol += Number(SPONSOR_LAMPORTS) / 1e9;
  }
  const open = await positions({ fetchImpl, owner });
  if (open.status !== 200) return open;
  return { status: 200, body: { observedAt: Date.now(), balance: balanceOf(held), minimum: MIN_USD, fuel: ready ? 0 : FUEL_USD, bets: open.body.positions } };
}

/// Whether Desk's sponsor holds enough SOL for one more gift and its fee. An unreadable balance
/// counts as enough, so a slow RPC doesn't charge anyone; an empty sponsor is said loudly.
export async function sponsorCanPay({ rpc, signer }) {
  if (!signer) return false;
  try {
    const lamports = Number((await rpc("getBalance", [signer.address, { commitment: "confirmed" }]))?.value);
    if (!Number.isFinite(lamports)) return true;
    const enough = lamports >= Number(SPONSOR_LAMPORTS) + 50_000;
    if (!enough) console.error(`solana sponsor ${signer.address} is low: ${lamports / 1e9} SOL; new bettors now pay their own setup`);
    return enough;
  } catch {
    return true;
  }
}

/// A bet closer to its market's close than this isn't placed: the money takes seconds to move
/// and the order seconds to fill, and in that time a round can be decided.
export const LAST_CALL_SECONDS = 30;
/// A side priced at or under 2c, or at or over 98c, has all but been decided. Buying the cheap
/// one is near-certain to lose; buying the dear one can't pay after fees.
export const DECIDED = 0.02;

/// The price a bet would fill at against the one the person saw: worse by more than 2c, or by
/// more than a tenth, and it isn't placed.
export function movedAgainst(seen, now) {
  if (!(seen > 0) || !(now > 0)) return false;
  return now - seen > Math.max(0.02, seen * 0.1);
}

export async function order({ fetchImpl = fetch, owner, event, market, side, usd, seen = null, now = Date.now() }) {
  const index = Number(side);
  if (index !== 0 && index !== 1) return refusal(400, "Pick a side.", "invalid");
  const amount = Number(usd);
  if (!Number.isFinite(amount) || amount < MIN_USD) return refusal(400, `The smallest bet is $${MIN_USD}.`, "minimum");
  // The balance and the market are read together, and the balance is the one already held
  // for a few seconds: a bet is built while the ticket is open, not after the tap, so it is
  // asked for often. Only a balance that can't pay is read again, since money may have just
  // landed; one that reads as enough when it isn't builds a bet Solana refuses.
  const [kept, listed] = await Promise.all([holdings({ fetchImpl, owner }), jupiterEvent({ fetchImpl, polymarketEventId: event })]);
  const pays = (seen) => Boolean(seen) && seen.sol >= MIN_SOL && Boolean(mintFor(seen, amount));
  const held = pays(kept) ? kept : await holdings({ fetchImpl, owner, fresh: true });
  if (!held) return refusal(502, "Your predictions balance could not be read right now.", "unavailable");
  if (held.sol < MIN_SOL) return refusal(409, "Your predictions balance needs setting up first.", "fuel");
  const mint = mintFor(held, amount);
  if (!mint) return refusal(402, "There isn't enough in your predictions balance for this.", "funds");
  const picked = listed ? resolveSide(listed, market, index) : null;
  if (!picked) return refusal(404, "That market can't be bet on yet.", "unlisted");
  if (!picked.open) return refusal(409, "That market has closed.", "closed");
  // Checked here, after any top-up has landed, not only when the person tapped.
  const close = Number((listed.markets ?? []).find((m) => String(m?.marketId ?? "").startsWith(`POLY-${market}`))?.closeTime);
  if (Number.isFinite(close) && close > 0 && close - now / 1000 < LAST_CALL_SECONDS) {
    return refusal(409, "This round closes in seconds, so no bet was placed. Nothing was spent; try the next round.", "closing");
  }
  if (picked.buy != null && (picked.buy <= DECIDED || picked.buy >= 1 - DECIDED)) {
    return refusal(409, `${picked.label} is at ${Math.round(picked.buy * 100)}¢: this is all but decided, so no bet was placed.`, "decided");
  }
  if (movedAgainst(Number(seen), picked.buy)) {
    return refusal(409, `The price moved from ${Math.round(Number(seen) * 100)}¢ to ${Math.round(picked.buy * 100)}¢ while your money was moving, so no bet was placed. Nothing was spent.`, "moved");
  }
  const built = await buildOrder({ fetchImpl, owner, marketId: picked.marketId, isYes: picked.isYes, usd: amount, mint });
  if (built.status !== 200) return built;
  if (!addressedTo(built.body.transaction, owner)) return refusal(502, "Jupiter could not build this bet.", "unavailable");
  return { status: 200, body: { ...built.body, side: picked.label, price: picked.buy } };
}

/// What a bet's sale would fetch now against what the person saw on the button: lower by more
/// than a tenth, and by more than 2c a share, and it isn't sold.
export function soldTooLow(seen, now, shares) {
  if (!(seen > 0) || !(now >= 0)) return false;
  return seen - now > Math.max(seen * 0.1, (shares || 0) * 0.02);
}

/// Cashing a bet out before its round ends: the whole position sold at the market. Jupiter
/// takes no limit on a sale, so the bet's value is read again right before building it, and a
/// sale that would fetch noticeably less than the person was shown isn't made.
export async function sell({ fetchImpl = fetch, owner, position, seen = null }) {
  const open = await positions({ fetchImpl, owner });
  const bet = open.status === 200 ? open.body.positions.find((p) => p.id === position) : null;
  if (open.status === 200 && !bet) return refusal(404, "That bet isn't open any more.", "missing");
  if (bet?.claimable) return refusal(409, "This bet has already won. Collect it instead of selling it.", "claimable");
  if (bet && soldTooLow(Number(seen), bet.value ?? 0, bet.shares)) {
    const now = (bet.value ?? 0).toFixed(2), was = Number(seen).toFixed(2);
    return refusal(409, "Your bet is worth $" + now + " now, down from $" + was + " when you tapped, so it wasn't sold. Nothing changed; try again if you still want out.", "moved");
  }
  const built = await buildSell({ fetchImpl, owner, positionId: position });
  if (built.status !== 200) return built;
  if (!addressedTo(built.body.transaction, owner)) return refusal(502, "This bet can't be cashed out right now.", "unavailable");
  return { status: 200, body: { ...built.body, value: bet?.value ?? null } };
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

const RELAY = "https://api.relay.link";
const SOLANA_CHAIN = 792703809;
const MONAD_CHAIN = 143;
const AUSD = "0x00000000efe302beaa2b3e6e1b18d08d69a9012a";
/// Relay's deposit program on Solana: the only thing a cash-out's second step may call.
export const RELAY_DEPOSIT = "99vQwtBwYtrqqD9YSXbdum3KBdxPAVxYTaQ3cfnJSrN2";
/// The least worth moving back: under this Relay's fee is most of it.
export const MIN_CASH = 1;
/// Both steps' network fees, paid by the wallet from the SOL it already holds.
const CASH_SOL = 0.0002;

/// Cashing out is two transactions: winnings (JupUSD) are swapped to USDC, then all the USDC
/// is handed to Relay, which pays AUSD into the Desk wallet on Monad. Each call returns the
/// next one to sign, so the phone asks again after sending the first.
export async function cashOut({ fetchImpl = fetch, rpc = solanaRpc(undefined, fetchImpl), owner, to }) {
  if (!/^0x[a-fA-F0-9]{40}$/.test(String(to ?? ""))) return refusal(400, "A Desk wallet is required.", "invalid");
  const held = await holdings({ fetchImpl, owner });
  if (!held) return refusal(502, "Your predictions balance could not be read right now.", "unavailable");
  if (held.sol < CASH_SOL) return refusal(409, "Your predictions balance needs setting up first.", "fuel");

  if (held.jupusdRaw >= 10_000) {
    const quote = await swapQuote({ fetchImpl, owner, from: JUPUSD, to: USDC, amount: held.jupusdRaw });
    if (!quote || !addressedTo(quote.transaction, owner) || quote.out < held.jupusdRaw * 0.99) {
      return refusal(502, "Cashing out didn't work just now. Your balance hasn't moved.", "unavailable");
    }
    return { status: 200, body: { step: "swap", transaction: quote.transaction, request: quote.request } };
  }

  if (held.usdc < MIN_CASH) return refusal(402, "There's nothing to cash out yet.", "empty");
  let quote;
  try {
    const response = await fetchImpl(RELAY + "/quote", {
      method: "POST",
      headers: { "content-type": "application/json", ...(process.env.RELAY_API_KEY ? { "x-api-key": process.env.RELAY_API_KEY } : {}) },
      body: JSON.stringify({ user: owner, recipient: to, originChainId: SOLANA_CHAIN, destinationChainId: MONAD_CHAIN, originCurrency: USDC, destinationCurrency: AUSD, amount: String(held.usdcRaw), tradeType: "EXACT_INPUT" }),
    });
    quote = response.ok ? await response.json() : null;
  } catch {
    quote = null;
  }
  const step = quote?.steps?.length === 1 ? quote.steps[0] : null;
  const instructions = step?.items?.length === 1 ? step.items[0]?.data?.instructions : null;
  const arrives = Number(quote?.details?.currencyOut?.amountFormatted);
  // Relay's one deposit instruction and nothing else, signed by nobody but the owner, for a
  // fair amount of AUSD. Anything else is not the cash-out this route offers.
  const sound = Array.isArray(instructions) && instructions.length === 1 && instructions[0].programId === RELAY_DEPOSIT
    && Array.isArray(instructions[0].keys) && instructions[0].keys.every((key) => !key.isSigner || key.pubkey === owner)
    && /^0x[0-9a-f]{64}$/i.test(String(step.requestId ?? "")) && arrives >= held.usdc * 0.97;
  if (!sound) return refusal(502, "Cashing out didn't work just now. Your balance hasn't moved.", "unavailable");
  const latest = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
  const transaction = compileTransaction({ payer: owner, blockhash: latest.value.blockhash, instructions: [{ ...instructions[0], data: Buffer.from(instructions[0].data, "hex") }] });
  return { status: 200, body: { step: "move", transaction: transaction.toString("base64"), id: step.requestId, sends: held.usdc, arrives } };
}

/// Sends the signed deposit to Solana. Only a transaction that calls Relay's deposit program
/// alone is passed on: this is not a relay for whatever a caller signs.
export async function cashSend({ fetchImpl = fetch, rpc = solanaRpc(undefined, fetchImpl), transaction }) {
  let programs;
  try { programs = inspectTransaction(Buffer.from(String(transaction ?? ""), "base64")).programs; } catch { programs = []; }
  if (programs.length !== 1 || programs[0] !== RELAY_DEPOSIT) return refusal(400, "A signed cash-out is required.", "invalid");
  try {
    const signature = await rpc("sendTransaction", [transaction, { encoding: "base64", preflightCommitment: "confirmed", maxRetries: 5 }]);
    return { status: 200, body: { signature: String(signature) } };
  } catch {
    return refusal(502, "Solana didn't take this. Your balance hasn't moved.", "rejected");
  }
}

export async function cashStatus({ fetchImpl = fetch, id }) {
  if (!/^0x[0-9a-f]{64}$/i.test(String(id ?? ""))) return refusal(400, "A cash-out is required.", "invalid");
  const response = await fetchImpl(RELAY + "/intents/status/v3?requestId=" + id, { headers: process.env.RELAY_API_KEY ? { "x-api-key": process.env.RELAY_API_KEY } : {} });
  const json = response.ok ? await response.json() : null;
  const status = String(json?.status ?? "");
  return { status: 200, body: { status: status === "success" ? "filled" : status === "failure" || status === "refund" ? "failed" : "pending" } };
}

const dollars = (value) => { const n = Number(value); return Number.isFinite(n) ? n / 1_000_000 : 0; };
const count = (value) => { const n = Number(value); return Number.isFinite(n) ? n : 0; };

/// Jupiter's event log folded into one row per bet (per position): what went in, including
/// Jupiter's fee, how it ended, and what came back. A bet that's gone from the open list is
/// here as lost, sold or won, so nothing reads as vanished.
///
///   outcome  open     still running
///            won      paid out (or settled for it and waiting to be collected: `returned` null)
///            lost     settled against it
///            sold     cashed out before the end; `sideWon` says how the round went after
export function foldHistory(events) {
  const bets = new Map();
  const ordered = [...events].sort((a, b) => count(a.timestamp) - count(b.timestamp) || count(a.id) - count(b.id));
  for (const event of ordered) {
    const id = String(event.positionPubkey ?? "");
    if (!id) continue;
    const market = event.marketMetadata ?? {};
    const about = event.eventMetadata ?? {};
    let bet = bets.get(id);
    if (!bet) {
      const named = /^POLY-\d+-[01]$/.test(String(market.marketId ?? ""));
      const label = String(market.title ?? "");
      const yesNo = event.isYes ? "Yes" : "No";
      bet = {
        id, event: String(about.eventId ?? event.eventId ?? "").replace(/^POLY-/, ""),
        title: String(about.title ?? label), pick: named ? label : label && label !== about.title ? `${label} · ${yesNo}` : yesNo,
        image: about.imageUrl ?? null, category: about.subcategory ?? about.category ?? null,
        opens: count(about.beginAt) || null, closes: count(market.closeTime ?? about.closeTime) || null,
        isYes: Boolean(event.isYes), result: null,
        placedAt: null, endedAt: null, staked: 0, fee: 0, shares: 0, soldShares: 0,
        sold: 0, paid: 0, pnl: 0, lost: false, claimed: false, signature: null, endSignature: null,
      };
      bets.set(id, bet);
    }
    if (market.result === "yes" || market.result === "no") bet.result = market.result;
    const at = count(event.timestamp) || null;
    if (event.eventType === "order_filled" && event.isBuy) {
      bet.staked += dollars(event.totalCostUsd) + dollars(event.feeUsd);
      bet.fee += dollars(event.feeUsd);
      bet.shares += count(event.filledContractsDecimal);
      bet.placedAt ??= at;
      bet.signature ??= event.signature ?? null;
    } else if (event.eventType === "order_filled") {
      bet.sold += dollars(event.netProceedsUsd);
      bet.soldShares += count(event.filledContractsDecimal);
      bet.pnl += dollars(event.realizedPnl);
      bet.endedAt = at; bet.endSignature = event.signature ?? null;
    } else if (event.eventType === "position_lost") {
      bet.lost = true; bet.pnl += dollars(event.realizedPnl);
      bet.endedAt = at; bet.endSignature = event.signature ?? null;
    } else if (event.eventType === "payout_claimed") {
      bet.claimed = true; bet.paid += dollars(event.payoutAmountUsd); bet.pnl += dollars(event.realizedPnl);
      bet.endedAt = at; bet.endSignature = event.signature ?? null;
    }
  }
  const r2 = (value) => Math.round(value * 100) / 100;
  const rows = [...bets.values()].filter((bet) => bet.shares > 0).map((bet) => {
    const sideWon = bet.result ? (bet.result === "yes") === bet.isYes : null;
    const held = bet.shares - bet.soldShares > 0.005;
    const outcome = bet.claimed ? "won" : bet.lost ? "lost" : !held ? "sold" : sideWon === true ? "won" : sideWon === false ? "lost" : "open";
    const settled = outcome !== "open" && !(outcome === "won" && !bet.claimed);
    const returned = outcome === "won" ? (bet.claimed ? bet.paid + bet.sold : null) : outcome === "lost" ? bet.sold : outcome === "sold" ? bet.sold : null;
    return {
      id: bet.id, event: bet.event, title: bet.title, pick: bet.pick, image: bet.image, category: bet.category,
      opens: bet.opens, closes: bet.closes, placedAt: bet.placedAt, endedAt: bet.endedAt,
      outcome, sideWon, staked: r2(bet.staked), fee: r2(bet.fee), shares: r2(bet.shares),
      price: bet.shares > 0 ? Math.round(((bet.staked - bet.fee) / bet.shares) * 1000) / 1000 : null,
      returned: returned === null ? null : r2(returned),
      // Settled for a win and not yet collected, the pnl is what collecting will make.
      pnl: settled ? r2(bet.pnl) : outcome === "won" ? r2(bet.shares - bet.staked) : null,
      // What holding a sold bet to the end would have paid: its shares at $1 if the side won.
      held: outcome === "sold" && sideWon !== null ? r2(sideWon ? bet.shares : 0) : null,
      signature: bet.signature, endSignature: bet.endSignature,
    };
  }).sort((a, b) => (b.placedAt ?? 0) - (a.placedAt ?? 0));
  const done = rows.filter((row) => row.pnl !== null && row.outcome !== "open");
  return {
    rows,
    summary: {
      bets: rows.length,
      won: rows.filter((row) => row.outcome === "won").length,
      lost: rows.filter((row) => row.outcome === "lost").length,
      sold: rows.filter((row) => row.outcome === "sold").length,
      open: rows.filter((row) => row.outcome === "open").length,
      staked: r2(done.reduce((sum, row) => sum + row.staked, 0)),
      fees: r2(rows.reduce((sum, row) => sum + row.fee, 0)),
      pnl: r2(done.reduce((sum, row) => sum + row.pnl, 0)),
    },
  };
}

export async function betHistory({ fetchImpl = fetch, owner }) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(String(owner ?? ""))) return refusal(400, "A Solana address is required.", "invalid");
  const read = await ownerHistory({ fetchImpl, owner });
  if (!read) return refusal(502, "Your bet history couldn't be read right now.", "unavailable");
  return { status: 200, body: { ...foldHistory(read.events), complete: read.complete } };
}

/// Work that needn't hold up the answer: it runs on after the response has gone.
function afterwards(work) {
  const quiet = Promise.resolve(work).catch(() => {});
  try { waitUntil(quiet); } catch { /* outside Vercel it simply runs */ }
}

const POSTS = new Set(["bet-order", "bet-sell", "bet-claim", "bet-send", "bet-fuel", "bet-fuel-send", "bet-cash", "bet-cash-send", "bet-pay", "bet-pay-send"]);

/// The `bets` and `bet-*` views, served by the market-snapshot function.
export async function handleBets(req, res, { fetchImpl = fetch } = {}) {
  const view = String(req.query.view);
  const posts = POSTS.has(view);
  if (posts !== (req.method === "POST")) return res.status(405).json({ error: posts ? "POST required" : "GET required" });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  res.setHeader("Cache-Control", "no-store");
  try {
    let out;
    const began = Date.now();
    if (view === "bets") out = await overview({ fetchImpl, owner: req.query.owner });
    else if (view === "bet-history") out = await betHistory({ fetchImpl, owner: req.query.owner });
    else if (view === "bet-order") {
      out = await order({ fetchImpl, owner: body.owner, event: body.event, market: body.market, side: body.side, usd: body.usd, seen: body.price ?? null });
      if (out.status === 200) await expect({ transaction: out.body.transaction, kind: body.purpose === "protect" ? "protect" : "bet", owner: body.owner, usd: body.usd });
      res.setHeader("Server-Timing", `build;dur=${Date.now() - began}`);
    } else if (view === "bet-sell") {
      out = await sell({ fetchImpl, owner: body.owner, position: body.position, seen: body.value ?? null });
      if (out.status === 200) await expect({ transaction: out.body.transaction, kind: "cash-out", owner: body.owner, usd: out.body.value });
    }
    else if (view === "bet-claim") out = await claim({ fetchImpl, owner: body.owner, position: body.position });
    else if (view === "bet-send") {
      // Answered the moment Jupiter has taken it: the count is kept after the response.
      out = await sendSigned({ fetchImpl, transaction: body.transaction });
      res.setHeader("Server-Timing", `send;dur=${Date.now() - began}`);
      console.info(JSON.stringify({ at: "bet-send", ms: Date.now() - began, status: out.status }));
      if (out.status === 200) {
        for (const signer of signersOf(body.transaction)) forgetHoldings(signer);
        afterwards(landed({ transaction: body.transaction, signature: out.body.signature }));
      }
    }
    else if (view === "bet-fuel") out = await fuel({ fetchImpl, owner: body.owner });
    else if (view === "bet-fuel-send") out = await swapSend({ fetchImpl, transaction: body.transaction, request: body.request });
    else if (view === "bet-cash") out = await cashOut({ fetchImpl, owner: body.owner, to: body.to });
    else if (view === "bet-cash-send") out = await cashSend({ fetchImpl, transaction: body.transaction });
    else if (view === "bet-cash-status") out = await cashStatus({ fetchImpl, id: req.query.id });
    else if (view === "bet-pay") out = await payOut({ fetchImpl, owner: body.owner, to: body.to, chainId: body.chainId, amount: body.amount });
    else if (view === "bet-pay-send") {
      out = await paySend({ fetchImpl, transaction: body.transaction });
      if (out.status === 200) for (const signer of signersOf(body.transaction)) forgetHoldings(signer);
    }
    else if (view === "bet-status") {
      const state = await orderStatus({ fetchImpl, orderId: req.query.order });
      out = state ? { status: 200, body: { status: orderState(state) } } : refusal(404, "That bet wasn't found.", "missing");
    } else out = refusal(404, "Not found.", "missing");
    return res.status(out.status).json(out.body);
  } catch {
    return res.status(502).json({ error: "Bets could not be reached right now.", reason: "unreachable" });
  }
}
