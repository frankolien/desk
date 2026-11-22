import assert from "node:assert/strict";
import { test } from "node:test";

import { FUEL_USD, MIN_SOL, RELAY_DEPOSIT, SPONSOR_LAMPORTS, balanceOf, cashOut, cashSend, fuel, handleBets, mintFor, openUsdcAccount, order, overview, sponsor, usdcAccount, movedAgainst, LAST_CALL_SECONDS, sponsorCanPay, sell, soldTooLow, foldHistory, betHistory } from "../api/_bets.mjs";
import { predictionsTopUpKey } from "../api/_send.mjs";
import { memoryStore } from "../api/_store.mjs";
import { JUPUSD, USDC } from "../api/_jupiter.mjs";
import crypto from "node:crypto";
import { compileTransaction, ed25519Signer, fromBase58, inspectTransaction } from "../api/_solana-tx.mjs";

const OWNER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re";
const MAKER = "Grr9WnZdcetQywtFXog81UhqmnJyvFhb4AT3ipw44mZP";

/// The least a transaction can be and still name its signers, fee payer first.
function transaction(...signers) {
  const slots = Buffer.concat([Buffer.from([signers.length]), Buffer.alloc(64 * signers.length)]);
  const message = Buffer.concat([Buffer.from([signers.length, 0, 0, signers.length]), ...signers.map(fromBase58), Buffer.alloc(40)]);
  return Buffer.concat([slots, message]).toString("base64");
}

const up = { marketId: "POLY-7092085-0", title: "Up", status: "open", pricing: { buyYesPriceUsd: 190000, sellYesPriceUsd: 180000 } };
const down = { marketId: "POLY-7092085-1", title: "Down", status: "open", pricing: { buyYesPriceUsd: 830000, sellYesPriceUsd: 820000 } };

/// Jupiter as these routes see it. `asked` records every call so a test can say what wasn't made.
function jupiter({ sol = 0.03, usdc = 0, jupusd = 0, markets = [up, down], built = transaction(OWNER), relay = null, quote = { transaction: transaction(MAKER, OWNER), requestId: "01a1e980-6bac-7758-ace3-6c7f72c88057", outAmount: "20458419", gasless: true } } = {}) {
  const asked = [];
  const fetchImpl = async (url, init = {}) => {
    const path = String(url).replace("https://api.jup.ag", "");
    asked.push({ path, body: init.body ? JSON.parse(init.body) : null });
    const answer = (json, status = 200) => ({ ok: status < 400, status, json: async () => json });
    if (path.startsWith("/ultra/v1/holdings/")) {
      const account = (amount) => (amount ? [{ uiAmount: amount, amount: String(Math.round(amount * 1e6)) }] : []);
      return answer({ uiAmount: sol, tokens: { [USDC]: account(usdc), [JUPUSD]: account(jupusd) } });
    }
    if (path.startsWith("/prediction/v1/positions?")) return answer({ data: [] });
    if (path.startsWith("/prediction/v1/events/")) return answer({ eventId: "POLY-1401805", markets });
    if (path === "/prediction/v1/orders") return answer({ transaction: built, txMeta: { lastValidBlockHeight: 42 }, order: { orderPubkey: "ord", positionPubkey: "pos", contracts: "24", orderCostUsd: "4890000", estimatedTotalFeeUsd: "107000" } });
    if (path.startsWith("/ultra/v1/order?")) return answer(quote);
    if (path === "https://api.relay.link/quote") return relay ? answer(relay) : answer({}, 500);
    return answer({}, 404);
  };
  return { fetchImpl, asked, paths: () => asked.map((a) => a.path.split("?")[0]) };
}
const bet = { owner: OWNER, event: "1401805", market: "7092085", side: 0, usd: 5 };

test("the balance is one dollar figure, rounded down, and says whether it can bet yet", () => {
  assert.deepEqual(balanceOf({ sol: 0.0394059941, usdc: 3.80437, jupusd: 5.045375 }), { dollars: 8.84, sol: 0.039406, fuelled: true, canFuel: true });
  assert.deepEqual(balanceOf({ sol: 0, usdc: 1.2, jupusd: 0 }), { dollars: 1.2, sol: 0, fuelled: false, canFuel: false });
  assert.equal(balanceOf({ sol: MIN_SOL, usdc: 0, jupusd: 0 }).fuelled, true);
});

test("a bet spends winnings first and never splits across the two dollars", () => {
  assert.equal(mintFor({ usdc: 20, jupusd: 5 }, 5), JUPUSD);
  assert.equal(mintFor({ usdc: 20, jupusd: 4.99 }, 5), USDC);
  assert.equal(mintFor({ usdc: 3, jupusd: 3 }, 5), null);
});

test("the overview is the balance and the open bets", async () => {
  const out = await overview({ fetchImpl: jupiter({ usdc: 10 }).fetchImpl, owner: OWNER });
  assert.equal(out.status, 200);
  assert.deepEqual([out.body.balance.dollars, out.body.minimum, out.body.fuel, out.body.bets], [10, 5, FUEL_USD, []]);
  assert.equal((await overview({ fetchImpl: jupiter().fetchImpl, owner: "0xabc" })).status, 502);
});

test("a bet is built from the side Desk shows, paid from the dollar that covers it", async () => {
  const winnings = jupiter({ usdc: 20, jupusd: 6 });
  const out = await order({ fetchImpl: winnings.fetchImpl, ...bet });
  assert.equal(out.status, 200);
  assert.deepEqual([out.body.side, out.body.price, out.body.order.shares, out.body.order.cost, out.body.order.fee], ["Up", 0.19, 24, 4.89, 0.107]);
  const posted = winnings.asked.find((a) => a.path === "/prediction/v1/orders").body;
  assert.deepEqual(posted, { ownerPubkey: OWNER, marketId: "POLY-7092085-0", isYes: true, isBuy: true, depositAmount: "5000000", depositMint: JUPUSD });

  const deposited = jupiter({ usdc: 20, jupusd: 1 });
  await order({ fetchImpl: deposited.fetchImpl, ...bet, side: 1 });
  const second = deposited.asked.find((a) => a.path === "/prediction/v1/orders").body;
  assert.deepEqual([second.marketId, second.depositMint], ["POLY-7092085-1", USDC]);
});

test("a bet is refused before Jupiter builds anything when it can't go through", async () => {
  const refused = async (world, over = {}) => {
    const out = await order({ fetchImpl: world.fetchImpl, ...bet, ...over });
    assert.ok(!world.paths().includes("/prediction/v1/orders"), "no order was built");
    return [out.status, out.body.reason];
  };
  assert.deepEqual(await refused(jupiter({ usdc: 20 }), { side: 2 }), [400, "invalid"]);
  assert.deepEqual(await refused(jupiter({ usdc: 20 }), { usd: 4.99 }), [400, "minimum"]);
  assert.deepEqual(await refused(jupiter({ usdc: 20, sol: 0.006 })), [409, "fuel"]);
  assert.deepEqual(await refused(jupiter({ usdc: 3, jupusd: 3 })), [402, "funds"]);
  assert.deepEqual(await refused(jupiter({ usdc: 20, markets: [] })), [404, "unlisted"]);
  assert.deepEqual(await refused(jupiter({ usdc: 20, markets: [{ ...up, status: "closed" }, down] })), [409, "closed"]);
});

test("a bet reads the balance once when it pays, and looks again only when it seems short", async () => {
  const holdingsAsked = (world) => world.paths().filter((p) => p.startsWith("/ultra/v1/holdings/")).length;
  const paid = jupiter({ usdc: 20 });
  assert.equal((await order({ fetchImpl: paid.fetchImpl, ...bet })).status, 200);
  assert.equal(holdingsAsked(paid), 1);

  // Money that landed a moment ago: the first answer is the old one, the second has it.
  const arriving = jupiter({ usdc: 20 });
  let reads = 0;
  const late = async (url, init) => {
    const answer = await arriving.fetchImpl(url, init);
    if (!String(url).includes("/holdings/")) return answer;
    reads += 1;
    return reads === 1 ? { ok: true, status: 200, json: async () => ({ uiAmount: 0.03, tokens: {} }) } : answer;
  };
  assert.equal((await order({ fetchImpl: late, ...bet })).status, 200);
  assert.equal(reads, 2);

  const short = jupiter({ usdc: 3 });
  assert.equal((await order({ fetchImpl: short.fetchImpl, ...bet })).body.reason, "funds");
  assert.equal(holdingsAsked(short), 2);
});

test("a built bet that doesn't ask for the owner's signature is never handed to the phone", async () => {
  const out = await order({ fetchImpl: jupiter({ usdc: 20, built: transaction(MAKER) }).fetchImpl, ...bet });
  assert.deepEqual([out.status, out.body.reason, out.body.transaction], [502, "unavailable", undefined]);
});

test("fuelling swaps a fixed amount into SOL, and only when someone else pays the fee", async () => {
  const empty = jupiter({ sol: 0, usdc: 20 });
  const out = await fuel({ fetchImpl: empty.fetchImpl, owner: OWNER });
  assert.equal(out.status, 200);
  assert.deepEqual([out.body.request, out.body.usd, out.body.sol], ["01a1e980-6bac-7758-ace3-6c7f72c88057", 1.5, 0.020458419]);
  const asked = new URLSearchParams(empty.asked.find((a) => a.path.startsWith("/ultra/v1/order?")).path.split("?")[1]);
  assert.deepEqual([asked.get("inputMint"), asked.get("amount"), asked.get("taker")], [USDC, "1500000", OWNER]);

  const reason = async (world) => (await fuel({ fetchImpl: world.fetchImpl, owner: OWNER })).body.reason;
  assert.equal(await reason(jupiter({ sol: 0.0065, usdc: 20 })), "fuelled");
  assert.equal(await reason(jupiter({ sol: 0, usdc: 1 })), "funds");
  const quoted = { requestId: "01a1e980-6bac-7758-ace3-6c7f72c88057", outAmount: "20458419" };
  assert.equal(await reason(jupiter({ sol: 0, usdc: 20, quote: { ...quoted, transaction: transaction(MAKER, OWNER), gasless: false } })), "unavailable");
  assert.equal(await reason(jupiter({ sol: 0, usdc: 20, quote: { ...quoted, transaction: transaction(OWNER, MAKER), gasless: true } })), "unavailable");
  assert.equal(await reason(jupiter({ sol: 0, usdc: 20, quote: { ...quoted, transaction: transaction(MAKER), gasless: true } })), "unavailable");
});

test("the routes take the right method and are never cached", async () => {
  const respond = async (method, query, body) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; } };
    await handleBets({ method, query, body }, res, { fetchImpl: jupiter({ usdc: 20 }).fetchImpl });
    return res;
  };
  assert.equal((await respond("POST", { view: "bets", owner: OWNER })).code, 405);
  assert.equal((await respond("GET", { view: "bet-order" })).code, 405);
  const seen = await respond("GET", { view: "bets", owner: OWNER });
  assert.deepEqual([seen.code, seen.headers["Cache-Control"], seen.body.balance.dollars], [200, "no-store", 20]);
  const built = await respond("POST", { view: "bet-order" }, bet);
  assert.deepEqual([built.code, built.body.side], [200, "Up"]);
  assert.equal((await respond("POST", { view: "bet-send" }, { transaction: "nope" })).code, 400);
  assert.equal((await respond("GET", { view: "bet-nothing" })).code, 404);
});

const DESK = "0x50B240678777451BEfd67B7e8c3b4366482ba8F9";
const REQUEST = "0x" + "17".repeat(32);
const BLOCKHASH = "T95trSdTNWVuvww3v6iK9MdgnJm7qPYEGnb8zGbP7Y9";
const deposit = (over = {}) => ({
  programId: RELAY_DEPOSIT, data: "0b9c60da27a3b413c0c62d0000000000",
  keys: [{ pubkey: OWNER, isSigner: true, isWritable: true }, { pubkey: USDC, isSigner: false, isWritable: false }, { pubkey: MAKER, isSigner: false, isWritable: true }], ...over,
});
const relayed = (instructions = [deposit()], arrives = "11.96") => ({ steps: [{ id: "deposit", requestId: REQUEST, items: [{ data: { instructions } }] }], details: { currencyOut: { amountFormatted: arrives } } });
const rpc = async (method) => (method === "getLatestBlockhash" ? { value: { blockhash: BLOCKHASH } } : "5ig");

test("cashing out swaps winnings to USDC first, all of them", async () => {
  const world = jupiter({ usdc: 3.8, jupusd: 9.9, quote: { transaction: transaction(OWNER), requestId: "01a1ebd2-9eab-734a-80fb-e7de2c1bf6f3", outAmount: "9896000" } });
  const out = await cashOut({ fetchImpl: world.fetchImpl, rpc, owner: OWNER, to: DESK });
  assert.deepEqual([out.status, out.body.step, out.body.request], [200, "swap", "01a1ebd2-9eab-734a-80fb-e7de2c1bf6f3"]);
  const asked = new URLSearchParams(world.asked.find((a) => a.path.startsWith("/ultra/v1/order?")).path.split("?")[1]);
  assert.deepEqual([asked.get("inputMint"), asked.get("outputMint"), asked.get("amount")], [JUPUSD, USDC, "9900000"]);
  assert.ok(!world.paths().includes("https://api.relay.link/quote"), "nothing is moved until the swap has landed");

  const thin = jupiter({ jupusd: 9.9, quote: { transaction: transaction(OWNER), requestId: "01a1ebd2-9eab-734a-80fb-e7de2c1bf6f3", outAmount: "9000000" } });
  assert.equal((await cashOut({ fetchImpl: thin.fetchImpl, rpc, owner: OWNER, to: DESK })).body.reason, "unavailable", "a swap that loses a tenth is not offered");
});

test("with only USDC left, cashing out is Relay's deposit, built for the owner to sign", async () => {
  const world = jupiter({ usdc: 12, relay: relayed() });
  const out = await cashOut({ fetchImpl: world.fetchImpl, rpc, owner: OWNER, to: DESK });
  assert.deepEqual([out.status, out.body.step, out.body.id, out.body.sends, out.body.arrives], [200, "move", REQUEST, 12, 11.96]);
  const seen = inspectTransaction(Buffer.from(out.body.transaction, "base64"));
  assert.deepEqual([seen.signers, seen.programs, seen.versioned], [[OWNER], [RELAY_DEPOSIT], false]);
  const asked = world.asked.find((a) => a.path === "https://api.relay.link/quote").body;
  assert.deepEqual(asked, { user: OWNER, recipient: DESK, originChainId: 792703809, destinationChainId: 143, originCurrency: USDC, destinationCurrency: "0x00000000efe302beaa2b3e6e1b18d08d69a9012a", amount: "12000000", tradeType: "EXACT_INPUT" });
});

test("a cash-out is refused when it isn't one clean deposit for a fair amount", async () => {
  const reason = async (world, to = DESK) => (await cashOut({ fetchImpl: world.fetchImpl, rpc, owner: OWNER, to })).body.reason;
  assert.equal(await reason(jupiter({ usdc: 12, relay: relayed() }), "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re"), "invalid");
  assert.equal(await reason(jupiter({ usdc: 0.4 })), "empty");
  assert.equal(await reason(jupiter({ usdc: 12, sol: 0 })), "fuel");
  assert.equal(await reason(jupiter({ usdc: 12 })), "unavailable", "Relay is down");
  assert.equal(await reason(jupiter({ usdc: 12, relay: relayed([deposit(), deposit()]) })), "unavailable");
  assert.equal(await reason(jupiter({ usdc: 12, relay: relayed([deposit({ programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" })]) })), "unavailable");
  assert.equal(await reason(jupiter({ usdc: 12, relay: relayed([deposit({ keys: [{ pubkey: MAKER, isSigner: true, isWritable: true }] })]) })), "unavailable");
  assert.equal(await reason(jupiter({ usdc: 12, relay: relayed([deposit()], "11.5") })), "unavailable", "more than 3% lost on the way");
});

test("only a signed Relay deposit is sent on to Solana", async () => {
  const sent = [];
  const sending = async (method, params) => { sent.push(method); return "5ig" + params[0].length; };
  const move = compileTransaction({ payer: OWNER, blockhash: BLOCKHASH, instructions: [{ ...deposit(), data: Buffer.from(deposit().data, "hex") }] }).toString("base64");
  const out = await cashSend({ rpc: sending, transaction: move });
  assert.deepEqual([out.status, out.body.signature, sent], [200, "5ig" + move.length, ["sendTransaction"]]);
  const transfer = compileTransaction({ payer: OWNER, blockhash: BLOCKHASH, instructions: [{ ...deposit({ programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }), data: Buffer.alloc(9) }] }).toString("base64");
  assert.equal((await cashSend({ rpc: sending, transaction: transfer })).status, 400);
  assert.equal((await cashSend({ rpc: sending, transaction: "nope" })).status, 400);
  assert.equal(sent.length, 1);
});

const sponsorKey = () => ed25519Signer(crypto.generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "der" }).toString("base64"));
const DESK_WALLET = "0x77555a011a5c0dbb8b2ec27302aead72c2e39651";
function chain({ fails = false } = {}) {
  const sent = [];
  const rpc = async (method, params) => {
    if (method === "getLatestBlockhash") return { value: { blockhash: BLOCKHASH } };
    if (method === "sendTransaction") { sent.push(Buffer.from(params[0], "base64")); return "sig" + sent.length; }
    if (method === "getSignatureStatuses") return { value: [fails ? { err: { custom: 1 } } : { confirmationStatus: "confirmed" }] };
    throw new Error(method);
  };
  return { rpc, sent };
}
const quick = async () => {};

test("Desk pays a new bettor's first SOL, once, and only for a side it funded", async () => {
  const signer = sponsorKey();
  const store = memoryStore();
  const { rpc, sent } = chain();
  assert.equal(await sponsor({ store, rpc, signer, owner: OWNER, sleep: quick }), false, "not funded through Desk");
  assert.equal(sent.length, 0);

  await store.set(predictionsTopUpKey(OWNER), DESK_WALLET);
  assert.equal(await sponsor({ store, rpc, signer, owner: OWNER, sleep: quick }), true);
  const seen = inspectTransaction(sent[0]);
  assert.deepEqual([seen.signers, seen.programs, seen.signed], [[signer.address], ["11111111111111111111111111111111"], [true]]);
  const data = seen.message.subarray(seen.message.length - 12);
  assert.deepEqual([data.readUInt32LE(0), data.readBigUInt64LE(4)], [2, SPONSOR_LAMPORTS]);

  assert.equal(await sponsor({ store, rpc, signer, owner: OWNER, sleep: quick }), false, "never twice for one side");
  await store.set(predictionsTopUpKey(MAKER), DESK_WALLET);
  assert.equal(await sponsor({ store, rpc, signer, owner: MAKER, sleep: quick }), false, "never twice for one Desk wallet");
  assert.equal(sent.length, 1);
});

test("the overview sets a funded new side up itself and stops asking for a setup charge", async () => {
  const signer = sponsorKey();
  const store = memoryStore();
  await store.set(predictionsTopUpKey(OWNER), DESK_WALLET);
  const { rpc, sent } = chain();
  const out = await overview({ fetchImpl: jupiter({ sol: 0, usdc: 6.59 }).fetchImpl, owner: OWNER, store, rpc, signer, sleep: quick });
  assert.deepEqual([out.status, out.body.balance.fuelled, out.body.fuel, sent.length], [200, true, 0, 1]);

  const unfunded = await overview({ fetchImpl: jupiter({ sol: 0, usdc: 6.59 }).fetchImpl, owner: MAKER, store, rpc, signer, sleep: quick });
  assert.deepEqual([unfunded.body.balance.fuelled, sent.length], [false, 1]);
  const failed = chain({ fails: true });
  const other = memoryStore();
  await other.set(predictionsTopUpKey(OWNER), DESK_WALLET);
  const stuck = await overview({ fetchImpl: jupiter({ sol: 0, usdc: 6.59 }).fetchImpl, owner: OWNER, store: other, rpc: failed.rpc, signer, sleep: quick });
  assert.equal(stuck.body.balance.fuelled, false, "a transfer that failed on chain doesn't count");
  const unsponsored = await overview({ fetchImpl: jupiter({ sol: 0, usdc: 6.59 }).fetchImpl, owner: OWNER, store, rpc, signer: null });
  assert.equal(unsponsored.body.fuel, FUEL_USD, "without a sponsor the person still pays it");
});

test("a USDC account address is derived the way Solana does it", () => {
  assert.equal(usdcAccount(OWNER), "28yhcK1qHVybaRhEXX4DQYMFvgkdvWsA6FKacq9RPxCa", "the test wallet's real USDC account");
});

test("Desk opens a new recipient's USDC account before its first top-up, once per Desk wallet", async () => {
  const signer = sponsorKey();
  const store = memoryStore();
  const opened = new Set();
  const sent = [];
  const rpc = async (method, params) => {
    if (method === "getAccountInfo") return { value: opened.has(params[0]) ? { lamports: 2039280 } : null };
    if (method === "getLatestBlockhash") return { value: { blockhash: BLOCKHASH } };
    if (method === "sendTransaction") { sent.push(Buffer.from(params[0], "base64")); opened.add(usdcAccount(MAKER)); return "sig"; }
    if (method === "getSignatureStatuses") return { value: [{ confirmationStatus: "confirmed" }] };
    throw new Error(method);
  };
  assert.equal(await openUsdcAccount({ store, rpc, signer, owner: MAKER, funder: DESK_WALLET, sleep: quick }), true);
  const seen = inspectTransaction(sent[0]);
  assert.deepEqual([seen.signers, seen.programs], [[signer.address], ["ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"]]);
  assert.equal(await openUsdcAccount({ store, rpc, signer, owner: MAKER, funder: DESK_WALLET, sleep: quick }), true, "already open: nothing sent");
  assert.equal(await openUsdcAccount({ store, rpc, signer, owner: OWNER, funder: DESK_WALLET, sleep: quick }), false, "one per Desk wallet");
  assert.equal(sent.length, 1);
});

test("no bet in a round's last 30 seconds, checked after the money has moved", async () => {
  const close = 1_795_209_900;
  const closing = { ...up, closeTime: close };
  const world = jupiter({ usdc: 20, markets: [closing, down] });
  const late = await order({ fetchImpl: world.fetchImpl, ...bet, now: (close - 14) * 1000 });
  assert.equal(late.status, 409);
  assert.equal(late.body.reason, "closing");
  const early = await order({ fetchImpl: jupiter({ usdc: 20, markets: [closing, down] }).fetchImpl, ...bet, now: (close - LAST_CALL_SECONDS - 5) * 1000 });
  assert.equal(early.status, 200);
});

test("a side at 2c or less, or 98c or more, is all but decided and isn't bought", async () => {
  // The $7 bet of 20 Nov 2026: Down at a tenth of a cent, 14 seconds before the round closed.
  const dead = { ...down, pricing: { buyYesPriceUsd: 1000, sellYesPriceUsd: 0 } };
  const out = await order({ fetchImpl: jupiter({ usdc: 20, markets: [up, dead] }).fetchImpl, ...bet, side: 1 });
  assert.equal(out.status, 409);
  assert.equal(out.body.reason, "decided");
  assert.match(out.body.error, /0¢/);
  const sure = { ...up, pricing: { buyYesPriceUsd: 985000, sellYesPriceUsd: 980000 } };
  assert.equal((await order({ fetchImpl: jupiter({ usdc: 20, markets: [sure, down] }).fetchImpl, ...bet })).body.reason, "decided");
});

test("a price that moved against the person while their money moved isn't taken", async () => {
  assert.equal(movedAgainst(0.19, 0.20), false, "a cent is fine");
  assert.equal(movedAgainst(0.19, 0.22), true, "3c on 19c is too far");
  assert.equal(movedAgainst(0.60, 0.65), false, "5c on 60c is within a tenth");
  assert.equal(movedAgainst(0.60, 0.70), true);
  assert.equal(movedAgainst(0.60, 0.40), false, "cheaper is never refused");
  assert.equal(movedAgainst(null, 0.5), false, "an older app sends no price");
  const out = await order({ fetchImpl: jupiter({ usdc: 20 }).fetchImpl, ...bet, seen: 0.12 });
  assert.equal(out.status, 409);
  assert.equal(out.body.reason, "moved");
  assert.match(out.body.error, /12¢ to 19¢/);
  assert.equal((await order({ fetchImpl: jupiter({ usdc: 20 }).fetchImpl, ...bet, seen: 0.19 })).status, 200);
});

test("an empty sponsor isn't promised: setup is said to cost, not said to be free", async () => {
  const signer = { address: "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re", sign: () => Buffer.alloc(64) };
  const errors = [];
  const original = console.error;
  console.error = (line) => errors.push(line);
  try {
    // The sponsor on 20 Nov 2026: 0.0079 SOL against a 0.012 SOL gift.
    assert.equal(await sponsorCanPay({ rpc: async () => ({ value: 7_871_256 }), signer }), false);
    assert.match(errors[0], /is low/);
    assert.equal(await sponsorCanPay({ rpc: async () => ({ value: 500_000_000 }), signer }), true);
    assert.equal(await sponsorCanPay({ rpc: async () => { throw new Error("rpc down"); }, signer }), true, "a slow RPC charges nobody");
    assert.equal(await sponsorCanPay({ rpc: async () => ({ value: 1 }), signer: null }), false);
  } finally {
    console.error = original;
  }
});

test("a cash-out that would fetch noticeably less than shown isn't sold", async () => {
  assert.equal(soldTooLow(10, 9.5, 20), false, "5% down is fine");
  assert.equal(soldTooLow(10, 8.5, 20), true, "15% down, 1.50 on 20 shares");
  assert.equal(soldTooLow(1, 0.85, 20), false, "under 2c a share is noise");
  assert.equal(soldTooLow(null, 1, 10), false, "an older app sends nothing to compare");
  const position = (value, claimable = false) => ({ pubkey: "Pos1111111111111111111111111111111111111111", marketId: "POLY-7092085-0", isYes: true, contractsDecimal: "20", valueUsd: String(value * 1e6), claimable });
  const world = (pos) => async (url) => {
    if (String(url).includes("/positions?")) return new Response(JSON.stringify({ data: pos ? [pos] : [] }));
    if (String(url).includes("/positions/")) return new Response(JSON.stringify({ transaction: transaction(OWNER), order: { orderPubkey: "Ord1111111111111111111111111111111111111111" } }));
    return new Response("{}", { status: 404 });
  };
  const id = "Pos1111111111111111111111111111111111111111";
  const dropped = await sell({ fetchImpl: world(position(8)), owner: OWNER, position: id, seen: 10 });
  assert.equal(dropped.status, 409);
  assert.equal(dropped.body.reason, "moved");
  assert.match(dropped.body.error, /\$8\.00 now, down from \$10\.00/);
  const held = await sell({ fetchImpl: world(position(9.8)), owner: OWNER, position: id, seen: 10 });
  assert.equal(held.status, 200);
  assert.equal(held.body.value, 9.8);
  assert.equal((await sell({ fetchImpl: world(position(20, true)), owner: OWNER, position: id, seen: 20 })).body.reason, "claimable");
  assert.equal((await sell({ fetchImpl: world(null), owner: OWNER, position: id })).body.reason, "missing");
});

/// Jupiter history events, as its /history route sends them, for one position.
function happened(position, type, { at, isBuy = false, isYes = true, cost = 0, fee = 0, shares = 0, net = 0, pnl = null, payout = 0, result = null, market = "POLY-7180803-0", title = "Down" } = {}) {
  const micro = (n) => String(Math.round(n * 1_000_000));
  return {
    id: at, eventType: type, timestamp: at, positionPubkey: position, signature: `sig-${position}-${type}-${at}`, isBuy, isYes,
    totalCostUsd: micro(cost), feeUsd: micro(fee), filledContractsDecimal: String(shares), netProceedsUsd: micro(net),
    realizedPnl: pnl === null ? null : micro(pnl), payoutAmountUsd: micro(payout),
    marketMetadata: { marketId: market, title, result, closeTime: 1795209600 },
    eventMetadata: { eventId: "POLY-1427273", title: "Bitcoin Up or Down - November 20, 4:15PM-4:20PM ET", imageUrl: "btc.png", beginAt: "1795209300", subcategory: "btc", closeTime: 1795209600 },
  };
}

test("every bet ends up in the history as won, lost, sold or open, so none vanishes", () => {
  const events = [
    // Lost: staked $4.98 including Jupiter's $0.38 fee.
    happened("L", "order_created", { at: 1, isBuy: true }),
    happened("L", "order_filled", { at: 2, isBuy: true, cost: 4.6, fee: 0.38, shares: 46 }),
    happened("L", "position_lost", { at: 9, pnl: -4.98, result: "no" }),
    // Won and collected.
    happened("W", "order_filled", { at: 3, isBuy: true, cost: 9.29, fee: 0.69, shares: 40.39 }),
    happened("W", "payout_claimed", { at: 10, payout: 40.39, pnl: 30.41, result: "yes" }),
    // Sold early, and the side went on to win.
    happened("S", "order_filled", { at: 4, isBuy: true, cost: 4.75, fee: 0.25, shares: 8.79 }),
    happened("S", "order_filled", { at: 5, isBuy: false, net: 7.06, shares: 8.79, pnl: 2.07, result: "yes" }),
    // Settled for a win, not collected yet.
    happened("C", "order_filled", { at: 6, isBuy: true, cost: 4.5, fee: 0.5, shares: 10, result: "yes" }),
    // Still running.
    happened("O", "order_filled", { at: 7, isBuy: true, cost: 4.5, fee: 0.5, shares: 9 }),
    // Created and never filled: no bet.
    happened("X", "order_created", { at: 8, isBuy: true }),
  ];
  const { rows, summary } = foldHistory(events);
  const by = Object.fromEntries(rows.map((row) => [row.id, row]));
  assert.deepEqual(rows.map((row) => row.id), ["O", "C", "S", "W", "L"]);
  assert.deepEqual({ outcome: by.L.outcome, staked: by.L.staked, fee: by.L.fee, returned: by.L.returned, pnl: by.L.pnl, price: by.L.price }, { outcome: "lost", staked: 4.98, fee: 0.38, returned: 0, pnl: -4.98, price: 0.1 });
  assert.deepEqual({ outcome: by.W.outcome, returned: by.W.returned, pnl: by.W.pnl }, { outcome: "won", returned: 40.39, pnl: 30.41 });
  assert.deepEqual({ outcome: by.S.outcome, returned: by.S.returned, pnl: by.S.pnl, sideWon: by.S.sideWon, held: by.S.held }, { outcome: "sold", returned: 7.06, pnl: 2.07, sideWon: true, held: 8.79 });
  assert.deepEqual({ outcome: by.C.outcome, returned: by.C.returned, pnl: by.C.pnl }, { outcome: "won", returned: null, pnl: 5 });
  assert.deepEqual({ outcome: by.O.outcome, pnl: by.O.pnl }, { outcome: "open", pnl: null });
  assert.equal(by.L.pick, "Down");
  assert.equal(by.L.event, "1427273");
  assert.deepEqual(summary, { bets: 5, won: 2, lost: 1, sold: 1, open: 1, staked: 24.96, fees: 2.32, pnl: 32.5 });
});

test("bet history pages through Jupiter and refuses what isn't a Solana address", async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    const start = Number(new URL(url).searchParams.get("start"));
    const data = start === 0 ? [happened("A", "order_filled", { at: 1, isBuy: true, cost: 5, fee: 0.4, shares: 10 })] : [happened("B", "order_filled", { at: 2, isBuy: true, cost: 5, fee: 0.4, shares: 10 })];
    return new Response(JSON.stringify({ data, pagination: { hasNext: start === 0 } }));
  };
  const out = await betHistory({ fetchImpl, owner: OWNER });
  assert.equal(out.status, 200);
  assert.equal(out.body.rows.length, 2);
  assert.equal(out.body.complete, true);
  assert.equal(asked.length, 2);
  assert.match(asked[0], /ownerPubkey=F8uV78/);
  assert.equal((await betHistory({ fetchImpl, owner: "0xabc" })).body.reason, "invalid");
  assert.equal((await betHistory({ fetchImpl: async () => new Response("no", { status: 500 }), owner: OWNER })).body.reason, "unavailable");
});
