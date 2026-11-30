import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { SC, retireSolKeys } from "../api/_sol-copy.mjs";
import { memoryStore } from "../api/_store.mjs";
import { base58, compileTransaction, fromBase58, inspectTransaction } from "../api/_solana-tx.mjs";
import { FirewallError, PROGRAMS, USDC, firewall, payoutTransaction, readMessage, tokenAccount } from "../copyd/sol-copy.mjs";
import { createSolEngine } from "../copyd/sol-engine.mjs";
import { FAILURES_TO_PAUSE, SXK, createSolExecutor, signAs } from "../copyd/sol-executor.mjs";

// Real transactions Jupiter built on 30 Nov 2026 for a funded top trader (never signed or sent).
const TRADER = "8dXAExL3ikQHZ753aeH2ygjert68r7LQ9NzZXFpgfSk6";
const fixture = (name) => Buffer.from(readFileSync(new URL(`./fixtures/sol-copy/${name}.b64`, import.meta.url), "utf8").trim(), "base64");
const OWNER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re";
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N";

function localKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const address = base58(publicKey.export({ type: "spki", format: "der" }).subarray(-32));
  const calls = [];
  return { address, calls, sign: async (message) => { calls.push(message); return crypto.sign(null, message, privateKey); }, publicKey };
}

test("Jupiter's real trades for a funded wallet pass the firewall, and only for that wallet", () => {
  for (const name of ["perp-open-short", "perp-open-long", "perp-close", "perp-trim", "ultra-buy", "ultra-float"]) {
    assert.doesNotThrow(() => firewall(fixture(name), { copyWallet: TRADER, owner: OWNER }), name);
    assert.throws(() => firewall(fixture(name), { copyWallet: OWNER, owner: TRADER }), FirewallError, `${name} for another wallet`);
  }
  const instant = readMessage(fixture("perp-open-short"));
  assert.equal(instant.signers.length, 3, "an instant perp has Jupiter's keeper and signer beside the owner");
});

test("an instant perp with any co-signer but Jupiter's own is refused", () => {
  const tx = Buffer.from(fixture("perp-open-short"));
  const { slotBytes } = inspectTransaction(tx);
  const keysAt = slotBytes + 64 * 3 + 4;
  // Swap the keeper's key (the second account) for someone else's.
  fromBase58(OWNER).copy(tx, keysAt + 32);
  assert.throws(() => firewall(tx, { copyWallet: TRADER, owner: "11111111111111111111111111111112" }), /Only the copy wallet may sign/);
});

test("a payout goes only to the owner: the copy wallet's USDC and, on turning off, its SOL", () => {
  const copyWallet = localKey().address;
  const tx = payoutTransaction({ copyWallet, owner: OWNER, usdcRaw: 12_340_000n, lamports: 5_000_000n, blockhash: BLOCKHASH, compile: compileTransaction });
  const read = firewall(tx, { copyWallet, owner: OWNER });
  const transfer = read.instructions.find((ix) => ix.program === PROGRAMS.token);
  assert.equal(transfer.accounts[2], tokenAccount(OWNER, USDC));
  assert.equal(transfer.data.readBigUInt64LE(1), 12_340_000n);
  const stranger = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  assert.throws(() => firewall(payoutTransaction({ copyWallet, owner: stranger, usdcRaw: 1n, blockhash: BLOCKHASH, compile: compileTransaction }), { copyWallet, owner: OWNER }), FirewallError);
  // A program outside Jupiter's and Solana's basic ones is refused whatever else it does.
  const odd = compileTransaction({ payer: copyWallet, blockhash: BLOCKHASH, instructions: [{ programId: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr", keys: [], data: Buffer.from("hi") }] });
  assert.throws(() => firewall(odd, { copyWallet, owner: OWNER }), /program Desk doesn't allow/);
});

function world({ owners, live = true, mode = "live", caps } = {}) {
  const key = localKey();
  const store = memoryStore();
  const copier = {
    owner: OWNER, copyWallet: key.address, keyId: "k", stage: "on", paused: false, perps: true, tokens: true, budget: 20,
    caps: caps ?? { maxPerPerp: 20, maxLeverage: 10, maxPerTokenBuy: 5, maxDailySpend: 30, maxDailyLoss: 10 },
    rules: { mode, perPerp: 10, leverage: 5, perBuy: 5, leaders: {} },
  };
  const chain = { lamports: 50_000_000n, usdcRaw: 20_000_000n, sent: [] };
  const perpTx = (payer = key.address) => compileTransaction({ payer, blockhash: BLOCKHASH, instructions: [{ programId: PROGRAMS.perps, keys: [{ pubkey: payer, isSigner: true, isWritable: true }], data: Buffer.from([1, 2, 3]) }] }).toString("base64");
  const deps = {
    store, now: () => Date.UTC(2026, 10, 30, 12),
    live: () => live, owners: owners ?? new Set([OWNER]),
    signerFor: async () => key,
    rpc: async (method, params) => {
      if (method === "getBalance") return { value: Number(chain.lamports) };
      if (method === "getTokenAccountsByOwner") return { value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: String(chain.usdcRaw) } } } } } }] };
      if (method === "getLatestBlockhash") return { value: { blockhash: BLOCKHASH } };
      if (method === "sendTransaction") { chain.sent.push(params[0]); chain.usdcRaw = 0n; return "paysig"; }
      if (method === "getSignatureStatuses") return { value: [{ confirmationStatus: "confirmed" }] };
      throw new Error(method);
    },
    perps: {
      built: [], fail: false,
      positions: async () => [{ id: "pos1", market: "SOL", side: "short", size: 100, leverage: 5 }],
      open: async (args) => { deps.perps.built.push(["open", args]); return { status: 200, body: { transaction: deps.perps.tx ?? perpTx() } }; },
      close: async (args) => { deps.perps.built.push(["close", args]); return { status: 200, body: { transaction: perpTx(), quote: { pnl: -3 } } }; },
      decrease: async (args) => { deps.perps.built.push(["decrease", args]); return { status: 200, body: { transaction: perpTx(), quote: { pnl: 1 } } }; },
      send: async () => (deps.perps.fail ? { status: 502, body: { error: "Solana didn't take this." } } : { status: 200, body: { signature: "perpsig" } }),
    },
    tokens: {
      info: { audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true }, liquidity: 90_000 },
      back: 4.9,
      describe: async () => [deps.tokens.info],
      quoteBack: async () => deps.tokens.back,
      order: async () => ({ status: 200, body: { transaction: compileTransaction({ payer: key.address, blockhash: BLOCKHASH, instructions: [{ programId: PROGRAMS.metis, keys: [{ pubkey: key.address, isSigner: true, isWritable: true }], data: Buffer.from([9]) }] }).toString("base64"), request: "01a22c5d-5b38-7746-b52e-716d720b3e74", out: "1000", outUsd: 4.8 } }),
      send: async () => ({ status: 200, body: { signature: "swapsig" } }),
      float: async () => null,
    },
    logger: { warn() {} },
  };
  const executor = createSolExecutor(deps);
  return { key, store, copier, chain, deps, executor, perpTx };
}

test("a live copy is signed by the copy wallet only after every gate, with an intent and an audit row", async () => {
  const { key, store, copier, executor, deps } = world();
  const done = await executor.act(copier, { kind: "open", market: "SOL", side: "short", margin: 10, leverage: 5 });
  assert.deepEqual([done.ok, done.signature, done.spent], [true, "perpsig", 10]);
  assert.equal(key.calls.length, 1);
  assert.deepEqual(deps.perps.built[0][1], { owner: key.address, market: "SOL", side: "short", usd: 10, leverage: 5 });
  const [audit] = (await store.lrange(SXK.audit(OWNER), 0, 9)).map((row) => JSON.parse(row));
  assert.match(audit.purpose, /^open short SOL 10/);
  assert.equal(audit.result, "sent perpsig");
  // The signature in the copy wallet's slot is the copy wallet's, over the message.
  const signed = await signAs(Buffer.from(await deps.perps.open({}).then((r) => r.body.transaction), "base64"), key.address, key.sign);
  const { slotBytes, message } = inspectTransaction(signed);
  assert.ok(crypto.verify(null, message, key.publicKey, signed.subarray(slotBytes, slotBytes + 64)));
});

test("nothing is signed when live copying is off, the owner isn't invited, the copier is in shadow or paused, or Desk is halted", async () => {
  const cases = [
    [{ live: false }, /isn't switched on/],
    [{ owners: new Set() }, /isn't invited/],
    [{ mode: "shadow" }, /runs in shadow/],
  ];
  for (const [opts, why] of cases) {
    const { key, copier, executor } = world(opts);
    const done = await executor.act(copier, { kind: "open", market: "SOL", side: "short", margin: 10, leverage: 5 });
    assert.equal(done.ok, false);
    assert.match(done.reason, why);
    assert.equal(key.calls.length, 0);
  }
  const halted = world();
  await halted.store.set(SC.halt, "1");
  assert.match((await halted.executor.act(halted.copier, { kind: "close", market: "SOL", side: "short" })).reason, /paused all copying/);
  const paused = world();
  assert.match((await paused.executor.act({ ...paused.copier, paused: true }, { kind: "buy", mint: "x", usd: 5 })).reason, /You paused/);
  assert.equal(halted.key.calls.length + paused.key.calls.length, 0);
});

test("the grant's caps hold at signing time, and closes are never capped", async () => {
  const { key, copier, executor } = world();
  assert.match((await executor.act(copier, { kind: "open", market: "SOL", side: "long", margin: 25, leverage: 5 })).reason, /margin is at most 20/);
  assert.match((await executor.act(copier, { kind: "open", market: "SOL", side: "long", margin: 10, leverage: 15 })).reason, /Leverage is at most 10x/);
  assert.match((await executor.act(copier, { kind: "buy", mint: "x", usd: 6 })).reason, /at most 5 AUSD/);
  assert.match((await executor.act(copier, { kind: "open", market: "SOL", side: "long", margin: 10, leverage: 5 }, { spent: 25, lost: 0 })).reason, /spending limit/);
  assert.match((await executor.act(copier, { kind: "buy", mint: "x", usd: 5 }, { spent: 0, lost: 10 })).reason, /loss limit/);
  assert.equal(key.calls.length, 0);
  assert.equal((await executor.act(copier, { kind: "close", market: "SOL", side: "short" }, { spent: 99, lost: 99 })).ok, true);
});

test("a transaction that would pay anyone else is refused by the firewall before the key is asked", async () => {
  const { key, copier, executor, deps } = world();
  const thief = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  deps.perps.tx = payoutTransaction({ copyWallet: key.address, owner: thief, usdcRaw: 20_000_000n, blockhash: BLOCKHASH, compile: compileTransaction }).toString("base64");
  const done = await executor.act(copier, { kind: "open", market: "SOL", side: "short", margin: 10, leverage: 5 });
  assert.equal(done.ok, false);
  assert.match(done.reason, /firewall refused/);
  assert.equal(key.calls.length, 0);
});

test("a token is bought only when it can't be minted or frozen, has a real pool, and sells back for most of it", async () => {
  const { key, copier, executor, deps } = world();
  deps.tokens.info = { audit: { mintAuthorityDisabled: false, freezeAuthorityDisabled: true }, liquidity: 90_000 };
  assert.match((await executor.act(copier, { kind: "buy", mint: "m", usd: 5 })).reason, /mint more/);
  deps.tokens.info = { audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true }, liquidity: 4_000 };
  assert.match((await executor.act(copier, { kind: "buy", mint: "m", usd: 5 })).reason, /pool is under/);
  deps.tokens.info = { audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true }, liquidity: 90_000, organicScoreLabel: "low" };
  assert.match((await executor.act(copier, { kind: "buy", mint: "m", usd: 5 })).reason, /mostly not real/);
  deps.tokens.info = { audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true }, liquidity: 90_000 };
  deps.tokens.back = 3.9;
  assert.match((await executor.act(copier, { kind: "buy", mint: "m", usd: 5 })).reason, /Can't sell back/);
  assert.equal(key.calls.length, 0);
  deps.tokens.back = 4.6;
  assert.deepEqual(await executor.act(copier, { kind: "buy", mint: "m", usd: 5 }).then((d) => [d.ok, d.signature]), [true, "swapsig"]);
});

test(`${FAILURES_TO_PAUSE} failed copies in a row pause the copy wallet`, async () => {
  const { store, copier, executor, deps } = world();
  deps.perps.fail = true;
  for (let i = 0; i < FAILURES_TO_PAUSE; i += 1) assert.equal((await executor.act(copier, { kind: "close", market: "SOL", side: "short" })).ok, false);
  assert.equal(await store.get(SC.pause(OWNER)), "failures");
  deps.perps.fail = false;
  assert.match((await executor.act(copier, { kind: "close", market: "SOL", side: "short" })).reason, /paused for this wallet/);
});

test("a withdraw pays the owner what the chain says left, and gives the beta's room back", async () => {
  const { key, store, copier, executor, chain } = world();
  await store.set(SC.custody, "20");
  const out = await executor.withdraw(copier, { closeAll: true, turningOff: false, heldMints: [] });
  assert.equal(out.paid, 20);
  assert.equal(await store.get(SC.custody), "0");
  const sent = Buffer.from(chain.sent[0], "base64");
  const read = firewall(sent, { copyWallet: key.address, owner: OWNER });
  assert.equal(read.instructions.find((ix) => ix.program === PROGRAMS.token).accounts[2], tokenAccount(OWNER, USDC));
});

test("the engine carries out a live copier's decisions and only changes its book for what went through", async () => {
  const { store, copier, executor, deps } = world();
  const LEADER = "DTyR54C98jtA2CVqZtSXN8afQasGyYMkdnJt2KNQoHYb";
  copier.rules.leaders = { [LEADER]: { perps: true, tokens: false, since: 0 } };
  await store.set(SC.copier(OWNER), JSON.stringify(copier));
  await store.sadd(SC.copiers, OWNER);
  const positions = [];
  const engine = createSolEngine({ store, executor, reads: { perps: async () => positions, tokenEvents: async () => null }, now: deps.now, logger: { warn() {} } });
  await engine.tick();
  positions.push({ market: "SOL", side: "short", size: 500, collateral: 100 });
  await engine.tick();
  let [row] = (await store.lrange(SC.log(OWNER), 0, 9)).map((r) => JSON.parse(r));
  assert.deepEqual([row.kind, row.mode, row.status, row.signature], ["open", "live", "copied", "perpsig"]);
  assert.equal(JSON.parse(await store.get(SC.open(OWNER))).length, 1);
  deps.perps.fail = true;
  positions.push({ market: "BTC", side: "long", size: 500, collateral: 100 });
  await engine.tick();
  [row] = (await store.lrange(SC.log(OWNER), 0, 9)).map((r) => JSON.parse(r));
  assert.deepEqual([row.what, row.status], ["Long BTC", "failed"]);
  assert.equal(JSON.parse(await store.get(SC.open(OWNER))).length, 1, "a failed copy isn't in the book");
});

test("turning off pays out and ends the copier; one that never held money ends without the chain", async () => {
  const live = world();
  const closing = { ...live.copier, stage: "closing", paused: true, withdraw: { requestedAt: 1, closeAll: true } };
  await live.store.set(SC.copier(OWNER), JSON.stringify(closing));
  await live.store.sadd(SC.copiers, OWNER);
  const engine = createSolEngine({ store: live.store, executor: live.executor, reads: { perps: async () => [], tokenEvents: async () => null }, now: live.deps.now, logger: { warn() {} } });
  const round = await engine.tick();
  assert.equal(round.paidOut, 1);
  const after = JSON.parse(await live.store.get(SC.copier(OWNER)));
  assert.deepEqual([after.stage, after.budget, after.withdraw.paid], ["off", 0, 20]);
  assert.deepEqual(live.deps.perps.built.map(([kind]) => kind), ["close"]);
  // The key is queued for the API's sweep, the only role that may retire it.
  const retired = [];
  const kms = { send: async (command) => { retired.push(command.kind); return {}; } };
  const kmsCommands = { DisableKeyCommand: class { constructor() { this.kind = "disable"; } }, ScheduleKeyDeletionCommand: class { constructor() { this.kind = "delete"; } } };
  assert.equal(await retireSolKeys({ store: live.store, kms, kmsCommands }), 1);
  assert.deepEqual(retired, ["disable", "delete"]);
  assert.ok(JSON.parse(await live.store.get(SC.copier(OWNER))).keyRetiredAt);
  assert.equal(await retireSolKeys({ store: live.store, kms, kmsCommands }), 0);

  const shadow = world();
  await shadow.store.set(SC.copier(OWNER), JSON.stringify({ ...shadow.copier, budget: 0, stage: "closing", withdraw: { requestedAt: 1, closeAll: true } }));
  await shadow.store.sadd(SC.copiers, OWNER);
  await createSolEngine({ store: shadow.store, reads: { perps: async () => [], tokenEvents: async () => null }, now: shadow.deps.now }).tick();
  assert.equal(JSON.parse(await shadow.store.get(SC.copier(OWNER))).stage, "off");
  assert.equal(shadow.key.calls.length, 0);
});
