#!/usr/bin/env node
// The Solana prediction spike: one real bet on Polymarket's current "Bitcoin Up or Down"
// window, placed on Solana through Jupiter with a local test wallet, timed end to end.
//
//   node tools/solana-bet.mjs                      what the wallet holds and the live window
//   node tools/solana-bet.mjs bet up 5 --yes       buy $5 of Up in the current 15-minute window
//   node tools/solana-bet.mjs bet down 5 --window 5m --yes
//   node tools/solana-bet.mjs bet up 5 --jupiter --yes   the same, sent through Jupiter as the phone does
//   node tools/solana-bet.mjs fuel 3 --yes       turn $3 of USDC into SOL for fees, holding no SOL
//   node tools/solana-bet.mjs claim --yes          collect the payout of every settled winning bet
//   node tools/solana-bet.mjs cash 0x… --yes       the whole balance back to AUSD in that Desk wallet
//
// The wallet is ~/.desk-spike/solana-test-wallet.json ({ address, pkcs8 }), made outside the
// repo and holding small test funds only. Without --yes the order is built and inspected but
// never signed or sent.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { cashOut, cashSend, cashStatus } from "../web/api/_bets.mjs";
import { JUPITER, JUPUSD, USDC, buildClaim, buildOrder, jupiterEvent, orderState, orderStatus, positions, resolveSide, swapSend } from "../web/api/_jupiter.mjs";
import { solanaRpc } from "../web/api/_solana.mjs";
import { ed25519Signer, inspectTransaction, signTransaction, transactionId } from "../web/api/_solana-tx.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback; };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)} s`;

const walletFile = path.join(os.homedir(), ".desk-spike", "solana-test-wallet.json");
const wallet = ed25519Signer(JSON.parse(fs.readFileSync(walletFile, "utf8")).pkcs8);
// Solana's own public endpoint: the default in _solana.mjs refuses token-account lookups.
const rpc = solanaRpc(process.env.SOLANA_RPC || "https://api.mainnet-beta.solana.com");
const WINDOWS = { "5m": 300, "15m": 900 };

async function balances() {
  const lamports = (await rpc("getBalance", [wallet.address])).value;
  const accounts = await rpc("getTokenAccountsByOwner", [wallet.address, { mint: USDC }, { encoding: "jsonParsed" }]);
  const total = (list) => list.value.reduce((sum, a) => sum + Number(a.account.data.parsed.info.tokenAmount.uiAmount ?? 0), 0);
  const paid = await rpc("getTokenAccountsByOwner", [wallet.address, { mint: JUPUSD }, { encoding: "jsonParsed" }]);
  return { sol: lamports / 1e9, usdc: total(accounts), jupusd: total(paid) };
}

async function currentWindow(window) {
  const span = WINDOWS[window];
  if (!span) throw new Error(`window is 5m or 15m, not ${window}`);
  const start = Math.floor(Date.now() / 1000 / span) * span;
  const gamma = await (await fetch(`https://gamma-api.polymarket.com/events?slug=btc-updown-${window}-${start}`)).json();
  const polymarket = gamma?.[0];
  if (!polymarket) throw new Error("Polymarket has no window open right now");
  const event = await jupiterEvent({ polymarketEventId: polymarket.id });
  if (!event) throw new Error("Jupiter doesn't list this window");
  const marketId = polymarket.markets[0].id;
  return { title: polymarket.title, end: start + span, up: resolveSide(event, marketId, 0), down: resolveSide(event, marketId, 1) };
}

const price = (side) => (side?.buy == null ? "—" : `${Math.round(side.buy * 100)}¢`);

async function status() {
  const held = await balances();
  console.log(`wallet   ${wallet.address}`);
  console.log(`holds    ${held.usdc.toFixed(2)} USDC · ${held.jupusd.toFixed(2)} JupUSD · ${held.sol.toFixed(4)} SOL`);
  const window = await currentWindow(option("--window", "15m"));
  console.log(`window   ${window.title} · ${window.end - Math.floor(Date.now() / 1000)} s left`);
  console.log(`prices   Up ${price(window.up)} · Down ${price(window.down)}`);
  await sleep(2200);
  const mine = await positions({ owner: wallet.address });
  for (const p of mine.body.positions ?? []) {
    console.log(`position ${p.title} · ${p.side} · ${p.shares} shares · cost $${p.cost} · value $${p.value}${p.claimable ? " · claimable" : ""}`);
  }
  if (!(mine.body.positions ?? []).length) console.log("position none");
}

async function bet() {
  const which = args[1];
  const usd = Number(args[2] ?? 5);
  if (which !== "up" && which !== "down") throw new Error("bet up or bet down");
  const window = await currentWindow(option("--window", "15m"));
  const side = window[which];
  const left = window.end - Math.floor(Date.now() / 1000);
  console.log(`window   ${window.title} · ${left} s left`);
  console.log(`buying   $${usd} of ${side.label} at ${price(side)} (${side.marketId})`);
  await sleep(2200);

  // Winnings first, the way the app pays for a bet.
  const mint = (await balances()).jupusd >= usd ? JUPUSD : USDC;
  const began = Date.now();
  const built = await buildOrder({ owner: wallet.address, marketId: side.marketId, isYes: side.isYes, usd, mint });
  if (built.status !== 200) throw new Error(`Jupiter wouldn't build it: ${built.body.error}`);
  console.log(`built    in ${seconds(began)} · ${built.body.order.shares} shares · cost $${built.body.order.cost} · fee $${built.body.order.fee}`);

  const unsigned = Buffer.from(built.body.transaction, "base64");
  const seen = inspectTransaction(unsigned);
  console.log(`tx       ${unsigned.length} bytes · fee payer ${seen.feePayer === wallet.address ? "this wallet" : seen.feePayer} · signers ${seen.signers.length}`);
  if (!flag("--yes")) { console.log("stopped  not signed or sent (add --yes to place the bet)"); return; }

  const before = await balances();
  const signed = signTransaction(unsigned, wallet);
  const sent = Date.now();
  let signature = transactionId(signed);
  if (flag("--jupiter")) {
    // The way the phone sends: through Jupiter's execute, with no RPC of our own.
    const response = await fetch(`${JUPITER}/execute`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ signedTransaction: signed.toString("base64") }) });
    console.log(`execute  ${response.status} in ${seconds(sent)} · ${JSON.stringify(await response.json().catch(() => null)).slice(0, 400)}`);
  } else {
    signature = await rpc("sendTransaction", [signed.toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 5 }]);
  }
  console.log(`sent     ${signature}`);

  let landed = null;
  let last = "";
  for (let i = 0; i < 60; i += 1) {
    await sleep(2200);
    if (!landed) {
      const found = (await rpc("getSignatureStatuses", [[signature]])).value[0];
      if (found?.err) throw new Error(`the transaction failed on chain: ${JSON.stringify(found.err)}`);
      if (found?.confirmationStatus === "confirmed" || found?.confirmationStatus === "finalized") {
        landed = Date.now();
        console.log(`landed   ${seconds(sent)} after sending`);
      }
    }
    const state = await orderStatus({ orderId: built.body.order.id });
    const text = state?.status ?? state?.data?.status ?? "unknown";
    if (text !== last) { console.log(`order    ${text} at ${seconds(sent)}`); last = text; }
    if (orderState(state) !== "pending") break;
  }

  const after = await balances();
  console.log(`spent    ${(before.usdc - after.usdc).toFixed(4)} USDC · ${(before.sol - after.sol).toFixed(6)} SOL`);
  console.log(`total    ${seconds(began)} from asking to ${last}`);
}

const SOL = "So11111111111111111111111111111111111111112";
const ULTRA = "https://api.jup.ag/ultra/v1";

// Jupiter won't build a bet for a wallet with no SOL. A wallet that holds only dollars gets
// its first SOL here: an Ultra swap where the market maker pays the network fee.
async function fuel() {
  const usd = Number(args[1] ?? 3);
  if (!(usd >= 1 && usd <= 10)) throw new Error("fuel takes $1 to $10");
  const began = Date.now();
  const query = new URLSearchParams({ inputMint: USDC, outputMint: SOL, amount: String(Math.round(usd * 1e6)), taker: wallet.address });
  const quote = await (await fetch(`${ULTRA}/order?${query}`)).json();
  if (!quote?.transaction) throw new Error(`Jupiter wouldn't quote it: ${quote?.errorMessage ?? quote?.error ?? "no transaction"}`);
  console.log(`quote    $${usd} USDC for ${(Number(quote.outAmount) / 1e9).toFixed(5)} SOL · gasless ${quote.gasless} · ${quote.router}`);

  const unsigned = Buffer.from(quote.transaction, "base64");
  const seen = inspectTransaction(unsigned);
  console.log(`tx       ${unsigned.length} bytes · fee payer ${seen.feePayer === wallet.address ? "this wallet" : seen.feePayer} · signers ${seen.signers.length}`);
  if (seen.feePayer === wallet.address) throw new Error("this swap would need SOL the wallet doesn't have");
  if (!flag("--yes")) { console.log("stopped  not signed or sent (add --yes to swap)"); return; }

  const before = await balances();
  const signed = signTransaction(unsigned, wallet);
  const response = await fetch(`${ULTRA}/execute`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ signedTransaction: signed.toString("base64"), requestId: quote.requestId }),
  });
  const done = await response.json();
  console.log(`swap     ${done.status ?? "unknown"}${done.signature ? ` · ${done.signature}` : ""}${done.error ? ` · ${done.error}` : ""} in ${seconds(began)}`);
  await sleep(4000);
  const after = await balances();
  console.log(`now      ${after.usdc.toFixed(2)} USDC · ${after.sol.toFixed(5)} SOL (was ${before.usdc.toFixed(2)} · ${before.sol.toFixed(5)})`);
}

// Collects every settled, winning position's payout back into the wallet as USDC.
async function claim() {
  const mine = await positions({ owner: wallet.address });
  const ready = (mine.body.positions ?? []).filter((p) => p.claimable && !p.claimed);
  if (!ready.length) { console.log("claim    nothing to collect yet"); return; }
  for (const p of ready) {
    await sleep(2200);
    const began = Date.now();
    const built = await buildClaim({ owner: wallet.address, positionId: p.id });
    if (built.status !== 200) throw new Error(`Jupiter wouldn't build it: ${built.body.error}`);
    const unsigned = Buffer.from(built.body.transaction, "base64");
    const seen = inspectTransaction(unsigned);
    console.log(`claim    ${p.title} · ${p.side} · pays $${built.body.payout}`);
    console.log(`tx       ${unsigned.length} bytes · fee payer ${seen.feePayer === wallet.address ? "this wallet" : seen.feePayer} · signers ${seen.signers.length}`);
    if (!flag("--yes")) { console.log("stopped  not signed or sent (add --yes to collect)"); continue; }

    const before = await balances();
    const signed = signTransaction(unsigned, wallet);
    const sent = Date.now();
    const signature = await rpc("sendTransaction", [signed.toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 5 }]);
    console.log(`sent     ${signature}`);
    let landed = false;
    for (let i = 0; i < 30 && !landed; i += 1) {
      await sleep(2000);
      const found = (await rpc("getSignatureStatuses", [[signature]])).value[0];
      if (found?.err) throw new Error(`the transaction failed on chain: ${JSON.stringify(found.err)}`);
      landed = found?.confirmationStatus === "confirmed" || found?.confirmationStatus === "finalized";
    }
    if (!landed) throw new Error("the transaction never landed");
    console.log(`landed   ${seconds(sent)} after sending`);
    // The payout is JupUSD. The position's deposit comes back later, when a keeper closes it.
    const after = await balances();
    console.log(`received ${(after.jupusd - before.jupusd).toFixed(4)} JupUSD · ${(after.sol - before.sol).toFixed(6)} SOL · ${seconds(began)} in all`);
    console.log(`now      ${after.usdc.toFixed(2)} USDC · ${after.jupusd.toFixed(2)} JupUSD · ${after.sol.toFixed(5)} SOL`);
  }
}

// The whole balance back to AUSD in a Desk wallet on Monad, through the routes the phone
// uses: a swap of any winnings into USDC, then Relay's deposit.
async function cash() {
  const to = args[1];
  if (!/^0x[a-fA-F0-9]{40}$/.test(to ?? "")) throw new Error("cash takes the Desk wallet to pay: cash 0x…");
  const began = Date.now();
  for (let step = 0; step < 3; step += 1) {
    const next = await cashOut({ owner: wallet.address, to });
    if (next.status !== 200) { console.log(`${step ? "done" : "refused"}     ${next.body.error} (${next.body.reason})`); return; }
    const unsigned = Buffer.from(next.body.transaction, "base64");
    const seen = inspectTransaction(unsigned);
    console.log(`${next.body.step.padEnd(8)} ${unsigned.length} bytes · programs ${[...new Set(seen.programs)].join(" ")}`);
    if (next.body.step === "move") console.log(`moving   ${next.body.sends} USDC, about ${next.body.arrives} AUSD arrives at ${to}`);
    if (!flag("--yes")) { console.log("stopped  not signed or sent (add --yes to cash out)"); return; }
    const signed = signTransaction(unsigned, wallet).toString("base64");
    const sent = Date.now();
    if (next.body.step === "swap") {
      const done = await swapSend({ transaction: signed, request: next.body.request });
      console.log(`swapped  ${done.status} ${done.body.signature ?? done.body.error} in ${seconds(sent)}`);
      if (done.status !== 200) return;
      await sleep(4000);
      continue;
    }
    const done = await cashSend({ transaction: signed });
    console.log(`sent     ${done.status} ${done.body.signature ?? done.body.error}`);
    if (done.status !== 200) return;
    let last = "";
    for (let i = 0; i < 40 && last !== "filled" && last !== "failed"; i += 1) {
      await sleep(1500);
      const state = (await cashStatus({ id: next.body.id })).body.status;
      if (state !== last) { console.log(`relay    ${state} at ${seconds(sent)}`); last = state; }
    }
    console.log(`total    ${seconds(began)} · request ${next.body.id}`);
    return;
  }
}

const run = { bet, fuel, claim, cash }[args[0]] ?? status;
run().catch((error) => { console.error(`failed   ${error.message}`); process.exit(1); });
