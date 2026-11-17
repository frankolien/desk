#!/usr/bin/env node
// The Solana prediction spike: one real bet on Polymarket's current "Bitcoin Up or Down"
// window, placed on Solana through Jupiter with a local test wallet, timed end to end.
//
//   node tools/solana-bet.mjs                      what the wallet holds and the live window
//   node tools/solana-bet.mjs bet up 5 --yes       buy $5 of Up in the current 15-minute window
//   node tools/solana-bet.mjs bet down 5 --window 5m --yes
//
// The wallet is ~/.desk-spike/solana-test-wallet.json ({ address, pkcs8 }), made outside the
// repo and holding small test funds only. Without --yes the order is built and inspected but
// never signed or sent.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { USDC, buildOrder, jupiterEvent, orderStatus, positions, resolveSide } from "../web/api/_jupiter.mjs";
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
  const usdc = accounts.value.reduce((sum, a) => sum + Number(a.account.data.parsed.info.tokenAmount.uiAmount ?? 0), 0);
  return { sol: lamports / 1e9, usdc };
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
  console.log(`holds    ${held.usdc.toFixed(2)} USDC · ${held.sol.toFixed(4)} SOL`);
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

  const began = Date.now();
  const built = await buildOrder({ owner: wallet.address, marketId: side.marketId, isYes: side.isYes, usd });
  if (built.status !== 200) throw new Error(`Jupiter wouldn't build it: ${built.body.error}`);
  console.log(`built    in ${seconds(began)} · ${built.body.order.shares} shares · cost $${built.body.order.cost} · fee $${built.body.order.fee}`);

  const unsigned = Buffer.from(built.body.transaction, "base64");
  const seen = inspectTransaction(unsigned);
  console.log(`tx       ${unsigned.length} bytes · fee payer ${seen.feePayer === wallet.address ? "this wallet" : seen.feePayer} · signers ${seen.signers.length}`);
  if (!flag("--yes")) { console.log("stopped  not signed or sent (add --yes to place the bet)"); return; }

  const before = await balances();
  const signed = signTransaction(unsigned, wallet);
  const sent = Date.now();
  const signature = await rpc("sendTransaction", [signed.toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 5 }]);
  console.log(`sent     ${signature} (${transactionId(signed) === signature ? "id matches" : "id differs"})`);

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
    if (text === "filled" || text === "failed") break;
  }

  const after = await balances();
  console.log(`spent    ${(before.usdc - after.usdc).toFixed(4)} USDC · ${(before.sol - after.sol).toFixed(6)} SOL`);
  console.log(`total    ${seconds(began)} from asking to ${last}`);
}

const run = args[0] === "bet" ? bet : status;
run().catch((error) => { console.error(`failed   ${error.message}`); process.exit(1); });
