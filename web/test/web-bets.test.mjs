import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { hashTypedData, verifyTypedData } from "viem";

import { PERPS, PREDICTION, QUOTED, Refused, SOLANA_CHAIN, SWAPS, checkAnyChainSend, checkMonSwap, signSolana } from "../public/app/bets.js";
import { swapTransaction, summarizeSwap } from "../api/swap-quote.mjs";
import { SWAP_PROGRAMS } from "../api/_solana-tokens.mjs";
import { tradeRefusal } from "../api/_jupiter-perps.mjs";
import { deriveSolanaKey, deriveWallet } from "../public/app/keys.js";
import { compileTransaction } from "../api/_solana-tx.mjs";
import { ed25519 } from "@noble/curves/ed25519";

// A real prepared send from production's /api/relay-quote?view=send, for the test wallet that
// DeskAuth's vector derives (PRF 1…32), sending 20 AUSD to its Solana key.
const fixture = JSON.parse(readFileSync(new URL("./fixtures/any-chain-send-solana.json", import.meta.url), "utf8"));
const prf = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const wallet = deriveWallet(prf);
const solana = deriveSolanaKey(prf);
const asked = { wallet: wallet.address, amountRaw: "20000000", chainId: SOLANA_CHAIN, recipient: solana.address, now: (Number(fixture.intent.deadline) - 120) * 1000 };
const clone = () => JSON.parse(JSON.stringify(fixture));
const bigints = (typed) => {
  const ints = (fields, message) => Object.fromEntries(Object.entries(message).map(([k, v]) => [k, /int/.test(fields.find((f) => f.name === k)?.type ?? "") ? BigInt(v) : v]));
  const types = { [typed.primaryType]: typed.types[typed.primaryType] };
  return { domain: { ...typed.domain, chainId: BigInt(typed.domain.chainId) }, types, primaryType: typed.primaryType, message: ints(types[typed.primaryType], typed.message) };
};

test("a real prepared send passes, and the browser's digests are the ones the wallet should sign", async () => {
  const digests = checkAnyChainSend(fixture, asked);
  assert.equal(digests.send, hashTypedData(bigints(fixture.typedData.send)));
  assert.equal(digests.permit, hashTypedData(bigints(fixture.typedData.permit)));
  const signature = await wallet.account.sign({ hash: digests.send });
  assert.ok(await verifyTypedData({ address: wallet.address, ...bigints(fixture.typedData.send), signature }));
});

test("anything that differs from what was asked is refused before a key is used", () => {
  const refused = (mutate, options = {}) => {
    const prepared = clone();
    mutate(prepared);
    assert.throws(() => checkAnyChainSend(prepared, { ...asked, ...options }), Refused);
  };
  refused(() => {}, { recipient: "FcEZuQMjmzXYjUQbuiVPjZJXkAoYYV6Xm41PcMJtguSX" });
  refused(() => {}, { amountRaw: "19000000" });
  refused(() => {}, { wallet: "0x7755000000000000000000000000000000009651" });
  refused(() => {}, { now: (Number(fixture.intent.deadline) + 1) * 1000 });
  refused((p) => { p.recipient = "someone else"; });
  refused((p) => { p.calls.push({ to: "0x1111111111111111111111111111111111111111", value: "0", data: "0x" }); });
  refused((p) => { p.calls[0].data = p.calls[0].data.replace("4cd00e387622c35bddb9b4c962c136462338bc31", "1111111111111111111111111111111111111111"); });
  refused((p) => { p.intent.callsHash = "0x" + "00".repeat(32); });
  refused((p) => { p.typedData.send.domain.verifyingContract = "0x1111111111111111111111111111111111111111"; });
  refused((p) => { p.typedData.send.message.amount = "21000000"; });
  refused((p) => { p.typedData.send.domain.chainId = "1"; });
  refused((p) => { p.typedData.send.types.Send.push({ name: "extra", type: "uint256" }); });
  refused((p) => { p.typedData.permit.message.spender = "0x1111111111111111111111111111111111111111"; });
  refused((p) => { p.typedData.permit.domain.verifyingContract = "0x1111111111111111111111111111111111111111"; });
});

const BLOCKHASH = "11111111111111111111111111111111";
const tx = (programId, payer = solana.address) => compileTransaction({
  payer, blockhash: BLOCKHASH,
  instructions: [{ programId, keys: [{ pubkey: payer, isSigner: true, isWritable: true }], data: Uint8Array.from([1]) }],
}).toString("base64");

test("a bet transaction is signed only when it's addressed to the account and calls a bet's programs", () => {
  const signed = Buffer.from(signSolana(tx("3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp"), solana, PREDICTION), "base64");
  const message = signed.subarray(65);
  assert.ok(ed25519.verify(signed.subarray(1, 65), message, solana.publicKey));
  assert.throws(() => signSolana(tx("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), solana, PREDICTION), /program this kind of trade doesn't use/);
  assert.throws(() => signSolana(tx("3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp", "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re"), solana, PREDICTION), /isn't addressed to your account/);
});

// The shapes Jupiter builds for a perp, with the test wallet as the owner: a request (the owner
// alone), an instant short (oracle update, signature check, two co-signers), an instant long
// (the owner's account for the coin made first) and a long on SOL (a wrapped account closed after).
const P = { perps: "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu", doves: "DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e", ed25519: "Ed25519SigVerify111111111111111111111111111",
  ata: "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", token: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", system: "11111111111111111111111111111111", budget: "ComputeBudget111111111111111111111111111111" };
const KEEPER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re", SIGNER = "3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp", TEMP = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", MINT = "61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH";
const me = solana.address;
const k = (pubkey, isSigner = false) => ({ pubkey, isSigner, isWritable: true });
const build = (instructions) => compileTransaction({ payer: me, blockhash: BLOCKHASH, instructions }).toString("base64");
const budget = { programId: P.budget, keys: [], data: Uint8Array.from([2, 1, 0, 0, 0]) };
const trade = { programId: P.perps, keys: [k(KEEPER, true), k(SIGNER, true), k(me, true), k(TEMP)], data: Uint8Array.from([0xa4, 0x7e, 0x44, 0xb6]) };
const oracle = { programId: P.doves, keys: [k(KEEPER, true), k(MINT)], data: Uint8Array.from([0xcb, 0x3b]) };
const sigCheck = { programId: P.ed25519, keys: [], data: Uint8Array.from([1, 0, 16, 0]) };
const makeAccount = (payer = me, wallet = me, data = [1]) => ({ programId: P.ata, keys: [k(payer, true), k(TEMP), k(wallet, wallet === me), k(MINT), k(P.system), k(P.token)], data: Uint8Array.from(data) });
const closeAccount = (to = me, data = [9]) => ({ programId: P.token, keys: [k(TEMP), k(to), k(me, true)], data: Uint8Array.from(data) });
const SHAPES = {
  request: build([budget, { programId: P.perps, keys: [k(me, true), k(TEMP)], data: Uint8Array.from([1]) }]),
  short: build([budget, sigCheck, oracle, oracle, trade]),
  long: build([budget, makeAccount(), { programId: P.perps, keys: [k(TEMP)], data: Uint8Array.from([0xe4]) }, trade]),
  solLong: build([budget, makeAccount(), trade, closeAccount()]),
};
const BAD = {
  "a token transfer": build([budget, trade, { programId: P.token, keys: [k(TEMP), k(KEEPER), k(me, true)], data: Uint8Array.from([3, 1, 0, 0, 0, 0, 0, 0, 0]) }]),
  "an account closed to someone else": build([budget, trade, closeAccount(KEEPER)]),
  "an account made for someone else": build([budget, makeAccount(me, KEEPER), trade]),
  "a nested-account recovery": build([budget, makeAccount(me, me, [2]), trade]),
  "a SOL transfer": build([budget, trade, { programId: P.system, keys: [k(me, true), k(KEEPER)], data: Uint8Array.from([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]) }]),
  "a swap": build([budget, trade, { programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", keys: [k(me, true)], data: Uint8Array.from([1]) }]),
  "a signature check that names an account": build([budget, { programId: P.ed25519, keys: [k(MINT)], data: Uint8Array.from([1]) }, trade]),
  "only an oracle update": build([budget, oracle, { programId: P.perps, keys: [k(KEEPER, true), k(TEMP)], data: Uint8Array.from([1]) }]),
};

test("a perp trade is signed in every shape Jupiter builds one, by the browser and the server alike", () => {
  for (const [name, tx] of Object.entries(SHAPES)) {
    assert.equal(tradeRefusal(tx, me), null, `the server refuses ${name}`);
    const signed = Buffer.from(signSolana(tx, solana, PERPS), "base64");
    const slots = signed[0];
    assert.ok(ed25519.verify(signed.subarray(1, 65), signed.subarray(1 + 64 * slots), solana.publicKey), `${name} isn't signed in the owner's slot`);
  }
});

test("a perp trade that would do anything else with the owner's signature is refused by both", () => {
  for (const [name, tx] of Object.entries(BAD)) {
    assert.notEqual(tradeRefusal(tx, me), null, `the server signs off on ${name}`);
    assert.throws(() => signSolana(tx, solana, PERPS), Refused, `the browser signs ${name}`);
  }
  // Someone else's trade, and a bet's or a swap's programs.
  assert.notEqual(tradeRefusal(SHAPES.short, KEEPER), null);
  assert.throws(() => signSolana(tx("3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp"), solana, PERPS), /program/);
  assert.throws(() => signSolana(tx("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"), solana, PERPS), /program/);
});

test("a token swap is signed against the same programs the server holds it to, and never a perp's or a bet's", () => {
  assert.deepEqual([...SWAPS].sort(), [...SWAP_PROGRAMS].sort());
  assert.ok(signSolana(tx("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"), solana, SWAPS));
  assert.throws(() => signSolana(tx("PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu"), solana, SWAPS), /program/);
  assert.throws(() => signSolana(tx("3ZZuTbwC6aJbvteyVxXUS7gtFYdf7AuXeitx6VyvjvUp"), solana, SWAPS), /program/);
  assert.throws(() => signSolana(tx("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re"), solana, SWAPS), /isn't addressed to your account/);
});

test("a MON-for-AUSD swap is signed only as the server builds one: to the allowance holder, carrying exactly the MON sold", () => {
  const wei = 100n * 10n ** 18n;
  // What 0x answers, shaped as the server's own check and summary leave it.
  const answer = { sellAmount: wei.toString(), buyAmount: "1316419", minBuyAmount: "1303255", totalNetworkFee: "44886885000000000",
    transaction: { to: "0x0000000000001ff3684f28c67538d4d072c22734", data: "0x2213bc0b" + "00".repeat(64), value: wei.toString() } };
  const side = "MON";
  const built = swapTransaction(answer, wei.toString(), side);
  assert.ok(built, "the server accepts its own shape");
  const quote = summarizeSwap(answer, built, wei.toString(), side);
  assert.deepEqual(checkMonSwap(quote, wei), built);
  const changed = (mutate) => { const q = JSON.parse(JSON.stringify(quote)); mutate(q); return checkMonSwap(q, wei); };
  assert.equal(changed((q) => { q.transaction.to = "0x1111111111111111111111111111111111111111"; }), null);
  assert.equal(changed((q) => { q.transaction.value = (wei + 1n).toString(); }), null);
  assert.equal(changed((q) => { q.transaction.chainId = 1; }), null);
  assert.equal(changed((q) => { q.receive.symbol = "MON"; }), null);
  assert.equal(changed((q) => { q.receive.minimum = "0"; }), null);
  assert.equal(checkMonSwap(quote, wei - 1n), null);
});

test("the swap that turns dollars into fee SOL is signed only through the market maker's program", () => {
  assert.ok(signSolana(tx("61DFfeTKM7trxYcPQCM78bJ794ddZprZpAwAnLiwTpYH"), solana, QUOTED));
  assert.throws(() => signSolana(tx("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"), solana, QUOTED), /program/);
  assert.throws(() => signSolana(tx("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), solana, QUOTED), /program/);
});
