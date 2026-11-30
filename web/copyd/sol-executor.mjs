/// Solana Auto-Copy, live (docs/solana-copy.md, step 4): turns one of the engine's decisions into
/// a transaction the copy wallet signs. Every signature passes the same gates, in this order:
///
///   1. live copying is switched on for Desk (SOLANA_COPY_LIVE) and for this copier (its rules);
///   2. the owner is on the invite list, here as well as in the API;
///   3. no halt (Desk-wide or this copier's), the copier on and not paused;
///   4. the grant's caps and the beta's, checked again against what is being signed;
///   5. the firewall (sol-copy.mjs) on the exact bytes, then the halt once more;
///   6. an intent written before, and an audit row after, every signature.
///
/// A refusal at any gate signs nothing and says why. The signer is KMS in production and a
/// local Ed25519 key in tests; nothing here can read a private key.

import { BETA, FirewallError, USDC, firewall, payoutTransaction } from "./sol-copy.mjs";
import { SC, moveCustody } from "../api/_sol-copy.mjs";
import { compileTransaction, inspectTransaction, transactionId } from "../api/_solana-tx.mjs";

export const ORDERS_PER_HOUR = 30;
export const FAILURES_TO_PAUSE = 3;
/// The SOL a copy wallet keeps for fees and Jupiter Perps' position rent, and what tops it up.
export const FLOAT_MIN_LAMPORTS = 10_000_000n;
export const FLOAT_TOP_UP_USD = 2;
/// A token buy is skipped when selling it straight back would return less than this share.
export const ROUND_TRIP_FLOOR = 0.85;
export const MIN_POOL_USD = 25_000;
const FEE_RESERVE_LAMPORTS = 10_000n;

export const SXK = {
  intent: (owner, id) => `scopy:intent:${owner}:${id}`,
  audit: (owner) => `scopy:audit:${owner}`,
  orders: (owner, hour) => `scopy:orders:${owner}:${hour}`,
  failures: (owner) => `scopy:failures:${owner}`,
};

export class Refusal extends Error {}
const refuse = (why) => { throw new Refusal(why); };
const parse = (text) => { try { return text ? JSON.parse(text) : null; } catch { return null; } };

/// The transaction with the copy wallet's signature in its slot, signed by an async signer.
export async function signAs(serialized, address, sign) {
  const tx = Buffer.from(serialized);
  const { slotBytes, message, signers } = inspectTransaction(tx);
  const index = signers.indexOf(address);
  if (index < 0) throw new Error("this transaction doesn't ask for the copy wallet's signature");
  const signature = Buffer.from(await sign(message));
  if (signature.length !== 64) throw new Error("a signature is 64 bytes");
  const out = Buffer.from(tx);
  signature.copy(out, slotBytes + 64 * index);
  return out;
}

/// deps:
///   store, rpc(method, params), now
///   live() → whether Desk has switched live copying on; owners: Set of invited owner addresses
///   signerFor(copier) → { address, sign(message) → Promise<64 bytes> }
///   perps: { open, decrease, close, send, positions } (_jupiter-perps.mjs, owner = copy wallet)
///   tokens: { order, send, describe, quoteBack } (Jupiter Ultra and token metadata)
export function createSolExecutor({ store, rpc, now = Date.now, live, owners, signerFor, perps, tokens, logger = console }) {
  async function gate(copier) {
    if (!live()) refuse("Live copying isn't switched on for Desk yet.");
    if (!owners.has(copier.owner)) refuse("This account isn't invited to live copying.");
    if (copier.rules?.mode !== "live") refuse("This copy wallet runs in shadow.");
    if (await store.get(SC.halt)) refuse("Desk has paused all copying.");
    if (await store.get(SC.pause(copier.owner))) refuse("Copying is paused for this wallet.");
    if (copier.paused) refuse("You paused copying.");
  }

  async function budget(copier) {
    const hour = Math.floor(now() / 3_600_000);
    const count = Number((await store.get(SXK.orders(copier.owner, hour))) ?? 0);
    if (count >= ORDERS_PER_HOUR) refuse(`Copied ${ORDERS_PER_HOUR} times this hour already; waiting for the next.`);
  }

  /// What is being signed against the grant and the beta. Closes and trims are never capped.
  function within(copier, move, today) {
    const caps = copier.caps;
    const cap = (key) => Math.min(caps[key], BETA[key]);
    if (move.kind === "open" || move.kind === "increase") {
      if (!(move.margin > 0) || move.margin > cap("maxPerPerp")) refuse(`A copy's margin is at most ${cap("maxPerPerp")} AUSD.`);
      if (move.kind === "open" && move.leverage > cap("maxLeverage")) refuse(`Leverage is at most ${cap("maxLeverage")}x.`);
      if (today.spent + move.margin > cap("maxDailySpend") + 0.005) refuse("Today's spending limit is reached.");
      if (today.lost >= cap("maxDailyLoss")) refuse("Today's loss limit is reached.");
    }
    if (move.kind === "buy") {
      if (!(move.usd > 0) || move.usd > cap("maxPerTokenBuy")) refuse(`A token copy is at most ${cap("maxPerTokenBuy")} AUSD.`);
      if (today.spent + move.usd > cap("maxDailySpend") + 0.005) refuse("Today's spending limit is reached.");
      if (today.lost >= cap("maxDailyLoss")) refuse("Today's loss limit is reached.");
    }
  }

  /// Signs and sends one transaction for `copier`, with an intent before and an audit row after.
  async function sign(copier, transaction, purpose, send) {
    let checked;
    try { checked = firewall(Buffer.from(transaction, "base64"), { copyWallet: copier.copyWallet, owner: copier.owner }); }
    catch (error) { if (error instanceof FirewallError) refuse(`Desk's firewall refused it: ${error.message}`); throw error; }
    if (await store.get(SC.halt)) refuse("Desk has paused all copying.");
    const signer = await signerFor(copier);
    if (signer.address !== copier.copyWallet) refuse("The signing key isn't this copy wallet's.");
    const id = `${now()}-${Math.random().toString(36).slice(2, 8)}`;
    await store.set(SXK.intent(copier.owner, id), JSON.stringify({ purpose, state: "signing", at: now() }), { ex: 30 * 86_400 });
    const signed = await signAs(Buffer.from(transaction, "base64"), copier.copyWallet, signer.sign);
    const hash = transactionId(signed);
    const programs = [...new Set(checked.instructions.map((ix) => ix.program))];
    const audit = async (result) => {
      await store.lpush(SXK.audit(copier.owner), JSON.stringify({ at: now(), purpose, hash, programs, result }));
      await store.ltrim(SXK.audit(copier.owner), 0, 1_999);
    };
    let sent;
    try { sent = await send(signed.toString("base64")); } catch (error) { sent = { ok: false, reason: error.message }; }
    await store.set(SXK.intent(copier.owner, id), JSON.stringify({ purpose, state: sent.ok ? "sent" : "failed", hash, at: now(), signature: sent.signature ?? null }), { ex: 30 * 86_400 });
    await audit(sent.ok ? `sent ${sent.signature ?? hash}` : `failed: ${sent.reason ?? "unknown"}`);
    return { ...sent, hash };
  }

  async function counted(copier, result) {
    const hour = Math.floor(now() / 3_600_000);
    await store.incr(SXK.orders(copier.owner, hour));
    await store.expire(SXK.orders(copier.owner, hour), 3_700);
    if (result.ok) { await store.del(SXK.failures(copier.owner)); return; }
    const streak = await store.incr(SXK.failures(copier.owner));
    if (streak >= FAILURES_TO_PAUSE) {
      await store.set(SC.pause(copier.owner), "failures");
      logger.warn?.(`sol-copy: ${copier.owner} paused after ${streak} failed copies in a row`);
    }
  }

  const perpSend = (action) => async (transaction) => {
    const out = await perps.send({ transaction, action });
    return out.status === 200 ? { ok: true, signature: out.body.signature } : { ok: false, reason: out.body?.error ?? `status ${out.status}` };
  };
  const swapSend = (request) => async (transaction) => {
    const out = await tokens.send({ transaction, request });
    return out.status === 200 ? { ok: true, signature: out.body.signature } : { ok: false, reason: out.body?.error ?? `status ${out.status}` };
  };

  async function copyPosition(copier, market, side) {
    const held = await perps.positions({ owner: copier.copyWallet });
    if (!held) refuse("The copy wallet's positions couldn't be read.");
    return held.find((p) => p.market === market && p.side === side) ?? null;
  }

  /// A token the copy may buy: its mint and freeze authorities given up, a pool worth trading,
  /// and a quote back out that returns most of what goes in.
  async function safeToBuy(mint, usd) {
    const [info] = (await tokens.describe([mint])) ?? [];
    if (!info) refuse("The token couldn't be looked up.");
    if (info.audit?.mintAuthorityDisabled === false) refuse("Its creator can still mint more of it.");
    if (info.audit?.freezeAuthorityDisabled === false) refuse("Its creator can still freeze it.");
    if (Number(info.liquidity ?? 0) < MIN_POOL_USD) refuse(`Its pool is under ${MIN_POOL_USD.toLocaleString("en-US")} USD.`);
    if (info.organicScoreLabel === "low") refuse("Jupiter scores its trading as mostly not real.");
    return info;
  }

  /// One decision of the engine's, live. Returns { ok, signature, ... } or { ok: false, reason }.
  async function act(copier, move, today = { spent: 0, lost: 0 }) {
    try {
      await gate(copier);
      if (move.kind === "open" || move.kind === "increase" || move.kind === "buy") await budget(copier);
      within(copier, move, today);
      if (move.kind === "open" || move.kind === "increase" || move.kind === "buy") await ensureFloat(copier);
      let result;
      if (move.kind === "open" || move.kind === "increase") {
        const existing = move.kind === "increase" ? await copyPosition(copier, move.market, move.side) : null;
        if (move.kind === "increase" && !existing) refuse("The copy's position isn't open any more.");
        const leverage = move.kind === "open" ? move.leverage : existing.leverage;
        const built = await perps.open({ owner: copier.copyWallet, market: move.market, side: move.side, usd: move.margin, leverage: Math.max(1.1, Math.min(leverage, copier.caps.maxLeverage)) });
        if (built.status !== 200) refuse(built.body?.error ?? "Jupiter couldn't build the copy.");
        result = await sign(copier, built.body.transaction, `${move.kind} ${move.side} ${move.market} ${move.margin}`, perpSend("increase-position"));
        result.spent = move.margin;
      } else if (move.kind === "decrease" || move.kind === "close") {
        const position = await copyPosition(copier, move.market, move.side);
        if (!position) return { ok: true, nothing: true };
        const whole = move.kind === "close" || move.fraction >= 0.95;
        const built = whole
          ? await perps.close({ owner: copier.copyWallet, position: position.id })
          : await perps.decrease({ owner: copier.copyWallet, position: position.id, sizeUsd: position.size * move.fraction });
        if (built.status !== 200) refuse(built.body?.error ?? "Jupiter couldn't build the close.");
        result = await sign(copier, built.body.transaction, `${whole ? "close" : "trim"} ${move.side} ${move.market}`, perpSend("decrease-position"));
        result.pnl = Number(built.body.quote?.pnl) || 0;
      } else if (move.kind === "buy") {
        await safeToBuy(move.mint, move.usd);
        const built = await tokens.order({ owner: copier.copyWallet, mint: move.mint, side: "buy", usd: move.usd });
        if (built.status !== 200) refuse(built.body?.error ?? "Jupiter couldn't route the buy.");
        const back = await tokens.quoteBack({ mint: move.mint, amount: built.body.out });
        if (!(back >= move.usd * ROUND_TRIP_FLOOR)) refuse("Can't sell back: selling it straight away would return too little.");
        result = await sign(copier, built.body.transaction, `buy ${move.mint} ${move.usd}`, swapSend(built.body.request));
        result.spent = move.usd;
        result.bought = built.body.out;
      } else if (move.kind === "sell") {
        const built = await tokens.order({ owner: copier.copyWallet, mint: move.mint, side: "sell", fraction: move.fraction });
        if (built.status === 404) return { ok: true, nothing: true };
        if (built.status !== 200) refuse(built.body?.error ?? "Jupiter couldn't route the sale.");
        result = await sign(copier, built.body.transaction, `sell ${move.mint} ${move.fraction}`, swapSend(built.body.request));
        result.received = built.body.outUsd ?? null;
      } else {
        refuse("Not something Desk copies.");
      }
      await counted(copier, result);
      return result;
    } catch (error) {
      if (error instanceof Refusal) return { ok: false, refused: true, reason: error.message };
      logger.warn?.(`sol-copy: ${copier.owner} ${move.kind}: ${error.message}`);
      return { ok: false, reason: "Something went wrong building the copy; nothing was signed." };
    }
  }

  /// What the copy wallet holds, from the chain.
  async function balance(copier) {
    const [lamports, accounts] = await Promise.all([
      rpc("getBalance", [copier.copyWallet, { commitment: "confirmed" }]),
      rpc("getTokenAccountsByOwner", [copier.copyWallet, { mint: USDC }, { encoding: "jsonParsed", commitment: "confirmed" }]),
    ]);
    const usdcRaw = (accounts?.value ?? []).reduce((sum, a) => sum + BigInt(a.account?.data?.parsed?.info?.tokenAmount?.amount ?? "0"), 0n);
    return { lamports: BigInt(lamports?.value ?? 0), usdcRaw, usdc: Number(usdcRaw) / 1e6, sol: Number(lamports?.value ?? 0) / 1e9, at: now() };
  }

  /// Keeps a little SOL in the copy wallet: with less than the float, 2 USDC is swapped to SOL,
  /// gaslessly (Jupiter pays that one fee).
  async function ensureFloat(copier) {
    const held = await balance(copier);
    if (held.lamports >= FLOAT_MIN_LAMPORTS) return;
    if (held.usdc < FLOAT_TOP_UP_USD + 1) refuse("The copy wallet is out of money.");
    const quote = await tokens.float({ owner: copier.copyWallet, usd: FLOAT_TOP_UP_USD });
    if (!quote?.transaction) refuse("The copy wallet couldn't get SOL for its fees.");
    const sent = await sign(copier, quote.transaction, `float ${FLOAT_TOP_UP_USD} USDC to SOL`, swapSend(quote.request));
    if (!sent.ok) refuse("The copy wallet couldn't get SOL for its fees.");
  }

  /// Money out, as the owner asked (sol-withdraw, sol-disable): everything closed and sold first
  /// when `closeAll`, then the USDC to the owner, and when turning off, the SOL too. Returns what
  /// was paid out. It runs whatever the copier's mode, but only for invited owners and never
  /// during a halt, and pays only the grant's owner.
  async function withdraw(copier, { closeAll, turningOff, heldMints = [] }) {
    if (await store.get(SC.halt)) refuse("Desk has paused all copying.");
    if (!owners.has(copier.owner)) refuse("This account isn't invited.");
    if (closeAll) {
      for (const position of (await perps.positions({ owner: copier.copyWallet })) ?? []) {
        const built = await perps.close({ owner: copier.copyWallet, position: position.id });
        if (built.status === 200) await sign(copier, built.body.transaction, `close ${position.side} ${position.market} (withdraw)`, perpSend("decrease-position"));
      }
      for (const mint of heldMints) {
        const built = await tokens.order({ owner: copier.copyWallet, mint, side: "sell", fraction: 1 });
        if (built.status === 200) await sign(copier, built.body.transaction, `sell ${mint} 1 (withdraw)`, swapSend(built.body.request));
      }
    }
    const held = await balance(copier);
    const lamports = turningOff && held.lamports > FEE_RESERVE_LAMPORTS * 2n ? held.lamports - FEE_RESERVE_LAMPORTS * 2n : 0n;
    if (held.usdcRaw === 0n && lamports === 0n) return { paid: 0 };
    if (held.lamports < FEE_RESERVE_LAMPORTS) refuse("The copy wallet has no SOL to pay the fee for sending its money back.");
    const latest = await rpc("getLatestBlockhash", [{ commitment: "finalized" }]);
    const tx = payoutTransaction({ copyWallet: copier.copyWallet, owner: copier.owner, usdcRaw: held.usdcRaw, lamports, blockhash: latest.value.blockhash, compile: compileTransaction });
    const sent = await sign(copier, tx.toString("base64"), `payout ${held.usdc} USDC to owner`, async (transaction) => {
      const signature = await rpc("sendTransaction", [transaction, { encoding: "base64", preflightCommitment: "confirmed" }]);
      for (let i = 0; i < 40; i += 1) {
        await new Promise((r) => setTimeout(r, 750));
        const seen = (await rpc("getSignatureStatuses", [[signature]]))?.value?.[0];
        if (seen?.err) return { ok: false, reason: "Solana refused the payout." };
        if (seen?.confirmationStatus === "confirmed" || seen?.confirmationStatus === "finalized") return { ok: true, signature };
      }
      return { ok: false, reason: "The payout wasn't confirmed in time; check before trying again." };
    });
    if (!sent.ok) refuse(sent.reason);
    // What actually left, read back from the chain, not what was asked.
    const after = await balance(copier);
    const paid = Number(held.usdcRaw - after.usdcRaw) / 1e6;
    await moveCustody(store, -Math.min(paid, Number(copier.budget ?? paid)), Infinity);
    return { paid, signature: sent.signature };
  }

  return { act, balance, withdraw, ensureFloat, gate };
}

/// The order of one builder Jupiter Perps lacks in _jupiter-perps.mjs: a decrease by size.
export async function decreaseBySize({ fetchImpl = fetch, owner, position, sizeUsd, perpsApi = "https://perps-api.jup.ag/v1" }) {
  const micro = Math.floor(Number(sizeUsd) * 1e6);
  if (!(micro > 0)) return { status: 400, body: { error: "Nothing to trim." } };
  const response = await fetchImpl(`${perpsApi}/positions/decrease`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ positionPubkey: position, desiredMint: USDC, entirePosition: false, collateralUsdDelta: "0", sizeUsdDelta: String(micro), maxSlippageBps: "200" }),
  });
  const json = await response.json().catch(() => null);
  if (!response.ok || !json?.serializedTxBase64) return { status: 502, body: { error: json?.message ?? "Jupiter couldn't build the trim." } };
  return { status: 200, body: { transaction: json.serializedTxBase64, quote: { pnl: Number(json.quote?.pnlAfterFeesUsd) || 0 } } };
}

/// A plain quote of `amount` of a token back into USDC, in dollars; null when there's no route.
export async function quoteBack({ fetchImpl = fetch, mint, amount }) {
  const query = new URLSearchParams({ inputMint: mint, outputMint: USDC, amount: String(amount) });
  try {
    const response = await fetchImpl(`https://lite-api.jup.ag/ultra/v1/order?${query}`);
    const json = await response.json();
    return Number(json?.outAmount) > 0 ? Number(json.outAmount) / 1e6 : null;
  } catch { return null; }
}

export const parseJSON = parse;
