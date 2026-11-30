import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

import { createCopyHandler } from "../api/_copy.mjs";
import { SC, prepareText } from "../api/_sol-copy.mjs";
import { memoryStore } from "../api/_store.mjs";
import { deviceCanonical } from "../api/_copy.mjs";
import { BETA, grantText, readMessage } from "../copyd/sol-copy.mjs";
import { base58 } from "../api/_solana-tx.mjs";

const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

function fakeKms() {
  const keys = new Map();
  return {
    keys,
    async send(command) {
      const name = command.constructor.name;
      const input = command.input;
      switch (name) {
        case "CreateKeyCommand": {
          const id = `key-${keys.size + 1}`;
          const priv = crypto.createPrivateKey({ key: Buffer.concat([PKCS8, crypto.randomBytes(32)]), format: "der", type: "pkcs8" });
          keys.set(id, { priv, spki: crypto.createPublicKey(priv).export({ format: "der", type: "spki" }), enabled: true, tags: input.Tags });
          return { KeyMetadata: { KeyId: id } };
        }
        case "CreateAliasCommand": return {};
        case "GetPublicKeyCommand": return { KeyId: input.KeyId, KeySpec: "ECC_NIST_EDWARDS25519", PublicKey: new Uint8Array(keys.get(input.KeyId).spki) };
        case "DisableKeyCommand": keys.get(input.KeyId).enabled = false; return {};
        case "ScheduleKeyDeletionCommand": return {};
        default: throw new Error(`unexpected ${name}`);
      }
    },
  };
}

const solanaKeypair = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  return { address: base58(publicKey.export({ type: "spki", format: "der" }).subarray(-32)), sign: (bytes) => crypto.sign(null, Buffer.from(bytes), privateKey).toString("base64") };
};
const deviceKeypair = () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const raw = publicKey.export({ type: "spki", format: "der" }).subarray(-65);
  return { key: raw.toString("base64url"), sign: (message) => crypto.sign("sha256", Buffer.from(message), privateKey).toString("base64url") };
};

function fakeRpc({ lands = true } = {}) {
  const sent = [];
  const rpc = async (method, params) => {
    if (method === "getLatestBlockhash") return { value: { blockhash: base58(Buffer.alloc(32, 3)) } };
    if (method === "sendTransaction") { sent.push(params[0]); return "sig1"; }
    if (method === "getSignatureStatuses") return { value: [lands ? { confirmationStatus: "confirmed" } : { err: { InstructionError: [1, "Custom"] } }] };
    throw new Error(`unexpected ${method}`);
  };
  rpc.sent = sent;
  return rpc;
}

function setup({ invited = true, lands = true, live = false } = {}) {
  const store = memoryStore();
  const owner = solanaKeypair();
  const device = deviceKeypair();
  const clock = { t: Date.UTC(2026, 10, 21, 12) };
  const rpc = fakeRpc({ lands });
  const deps = { store, kms: fakeKms(), solanaRpc: rpc, solCopyOwners: new Set(invited ? [owner.address] : []), solCopyLive: live, sleep: async () => {}, now: () => clock.t };
  const handler = createCopyHandler(() => deps);
  const call = async (action, { body = {}, text, headers = {} } = {}) => {
    const out = {};
    const res = { setHeader() {}, status(code) { out.status = code; return this; }, json(value) { out.body = value; return this; } };
    await handler({ method: "POST", query: { action }, body: text ?? JSON.stringify(body), headers }, res);
    return out;
  };
  const signedCall = async (action, body = {}, { nonce = crypto.randomBytes(12).toString("base64url"), as = device } = {}) => {
    const text = JSON.stringify(body);
    const time = String(clock.t);
    const message = deviceCanonical({ chainId: "solana", method: "POST", target: `/api/copy/${action}`, time, nonce, body: text });
    return call(action, { text, headers: { "x-desk-owner": owner.address, "x-desk-time": time, "x-desk-nonce": nonce, "x-desk-signature": as.sign(message) } });
  };
  const signFunding = (base64) => {
    const tx = Buffer.from(base64, "base64");
    const { message } = readMessage(tx);
    Buffer.from(owner.sign(message), "base64").copy(tx, 1);
    return tx.toString("base64");
  };
  const caps = { maxPerPerp: 20, maxLeverage: 10, maxPerTokenBuy: 10, maxDailySpend: 50, maxDailyLoss: 30 };
  const turnOn = async ({ amount = 50, grantCaps = caps, tamper = (b) => b } = {}) => {
    const issuedAt = clock.t;
    const prepared = await call("sol-prepare", { body: { owner: owner.address, issuedAt, signature: owner.sign(prepareText({ owner: owner.address, issuedAt })) } });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.body));
    const fund = await call("sol-funding", { body: { owner: owner.address, amount } });
    const text = grantText({ owner: owner.address, copyWallet: prepared.body.copyWallet, deviceKey: device.key, perps: true, tokens: true, caps: grantCaps, issuedAt });
    const body = tamper({ owner: owner.address, amount, grant: { text, signature: owner.sign(text) }, funding: fund.body.transaction ? signFunding(fund.body.transaction) : null });
    return { prepared, enabled: await call("sol-enable", { body }) };
  };
  return { store, owner, device, clock, rpc, deps, call, signedCall, turnOn, signFunding, caps };
}

test("only invited owners can make a copy wallet, and only with their own signature", async () => {
  const outsider = setup({ invited: false });
  const issuedAt = outsider.clock.t;
  const refused = await outsider.call("sol-prepare", { body: { owner: outsider.owner.address, issuedAt, signature: outsider.owner.sign(prepareText({ owner: outsider.owner.address, issuedAt })) } });
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /invite-only/);

  const { call, owner, clock } = setup();
  const forged = await call("sol-prepare", { body: { owner: owner.address, issuedAt: clock.t, signature: solanaKeypair().sign(prepareText({ owner: owner.address, issuedAt: clock.t })) } });
  assert.equal(forged.status, 401);
  const first = await call("sol-prepare", { body: { owner: owner.address, issuedAt: clock.t, signature: owner.sign(prepareText({ owner: owner.address, issuedAt: clock.t })) } });
  assert.equal(first.status, 200);
  assert.equal(first.body.beta.budget, BETA.budget);
  const again = await call("sol-prepare", { body: { owner: owner.address, issuedAt: clock.t, signature: owner.sign(prepareText({ owner: owner.address, issuedAt: clock.t })) } });
  assert.equal(again.body.copyWallet, first.body.copyWallet);
});

test("turning on moves the budget, holds the custody total, and starts in shadow", async () => {
  const { turnOn, store, rpc, signedCall } = setup();
  const { prepared, enabled } = await turnOn();
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.equal(enabled.body.copier.copyWallet, prepared.body.copyWallet);
  assert.equal(enabled.body.copier.rules.mode, "shadow");
  assert.equal(rpc.sent.length, 1);
  assert.equal(await store.get(SC.custody), "50");
  const state = await signedCall("sol-state");
  assert.equal(state.status, 200);
  assert.equal(state.body.copier.budget, 50);
});

test("the funding transfer, grant, budget and beta are all held", async () => {
  const flipped = setup();
  const { enabled: changed } = await flipped.turnOn({ tamper: (b) => { const tx = Buffer.from(b.funding, "base64"); tx[tx.length - 2] ^= 1; return { ...b, funding: tx.toString("base64") }; } });
  assert.equal(changed.status, 400);
  const moved = setup();
  const { enabled: otherAmount } = await moved.turnOn({ tamper: (b) => ({ ...b, amount: 40 }) });
  assert.equal(otherAmount.status, 400);

  const elsewhere = setup();
  const { enabled: wrongWallet } = await elsewhere.turnOn({ tamper: (b) => {
    const text = b.grant.text.replace(/Copy wallet: .*/, `Copy wallet: ${solanaKeypair().address}`);
    return { ...b, grant: { text, signature: elsewhere.owner.sign(text) } };
  } });
  assert.equal(wrongWallet.status, 400);
  assert.match(wrongWallet.body.error, /another copy wallet/);

  const stranger = setup();
  const { enabled: notTheirs } = await stranger.turnOn({ tamper: (b) => ({ ...b, grant: { ...b.grant, signature: solanaKeypair().sign(b.grant.text) } }) });
  assert.equal(notTheirs.status, 403);

  const big = setup();
  const { enabled: tooMuch } = await big.turnOn({ amount: BETA.budget + 1 });
  assert.equal(tooMuch.status, 403);
  assert.equal(big.rpc.sent.length, 0);

  const greedy = setup();
  const { enabled: greedyGrant } = await greedy.turnOn({ grantCaps: { ...greedy.caps, maxLeverage: BETA.maxLeverage + 5 } });
  assert.equal(greedyGrant.status, 403);
  assert.match(greedyGrant.body.error, /beta/);
});

test("a full beta or a transfer that doesn't land turns nothing on and holds nothing", async () => {
  const full = setup();
  await full.store.set(SC.custody, String(BETA.custody - 10));
  const { enabled } = await full.turnOn({ amount: 50 });
  assert.equal(enabled.status, 403);
  assert.equal(full.rpc.sent.length, 0);
  assert.equal(await full.store.get(SC.custody), String(BETA.custody - 10));

  const failing = setup({ lands: false });
  const { enabled: failed } = await failing.turnOn();
  assert.equal(failed.status, 502);
  assert.equal(await failing.store.get(SC.custody), "0");
  assert.equal(await failing.store.get(SC.copier(failing.owner.address)), null);
});

test("steering is signed by the phone, once each, and stays inside the grant", async () => {
  const { turnOn, signedCall, store, owner } = setup();
  await turnOn();
  const leader = solanaKeypair().address;
  const ruled = await signedCall("sol-rules", { leaders: { [leader]: { perps: true, tokens: false } }, perPerp: 15 });
  assert.equal(ruled.status, 200, JSON.stringify(ruled.body));
  assert.deepEqual(await store.smembers(SC.followers(leader)), [owner.address]);
  assert.equal((await signedCall("sol-rules", { perPerp: 21 })).status, 403);
  assert.equal((await signedCall("sol-rules", { leverage: 11 })).status, 403);
  const live = await signedCall("sol-rules", { mode: "live" });
  assert.equal(live.status, 403);
  assert.match(live.body.error, /shadow first/);
  assert.equal((await signedCall("sol-rules", { leaders: { [owner.address]: { perps: true } } })).status, 400);

  assert.equal((await signedCall("sol-state", {}, { as: deviceKeypair() })).status, 401);
  const nonce = crypto.randomBytes(12).toString("base64url");
  assert.equal((await signedCall("sol-pause", {}, { nonce })).status, 200);
  assert.equal((await signedCall("sol-pause", {}, { nonce })).status, 409);

  const withdraw = await signedCall("sol-withdraw", { closeAll: true });
  assert.equal(withdraw.body.copier.withdraw.closeAll, true);
  const off = await signedCall("sol-disable");
  assert.equal(off.body.copier.stage, "closing");
  assert.deepEqual(await store.smembers(SC.followers(leader)), []);
});

test("live can be chosen once Desk switches it on", async () => {
  const { turnOn, signedCall } = setup({ live: true });
  await turnOn();
  const live = await signedCall("sol-rules", { mode: "live" });
  assert.equal(live.status, 200);
  assert.equal(live.body.copier.rules.mode, "live");
});

test("the app asks whether to show Auto-Copy, and only invited owners are told yes", async () => {
  const invited = setup();
  assert.deepEqual((await invited.call("sol-access", { body: { owner: invited.owner.address } })).body, { invited: true, on: false });
  await invited.turnOn();
  assert.deepEqual((await invited.call("sol-access", { body: { owner: invited.owner.address } })).body, { invited: true, on: true });
  const outsider = setup({ invited: false });
  assert.deepEqual((await outsider.call("sol-access", { body: { owner: outsider.owner.address } })).body, { invited: false, on: false });
});

test("a shadow run can be turned on with no budget: nothing is sent and nothing is held", async () => {
  const { turnOn, store, rpc } = setup();
  const { enabled } = await turnOn({ amount: 0, tamper: (b) => ({ ...b, amount: 0, funding: undefined }) });
  assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
  assert.equal(enabled.body.copier.budget, 0);
  assert.equal(enabled.body.copier.rules.mode, "shadow");
  assert.equal(rpc.sent.length, 0);
  assert.equal(await store.get(SC.custody), null);
});

test("a shadow copy wallet can be funded later to go live, within the beta, and only by its owner's signed transfer", async () => {
  const { turnOn, store, rpc, call, owner, signFunding, signedCall } = setup({ live: true });
  await turnOn({ amount: 0, tamper: (b) => ({ ...b, amount: 0, funding: undefined }) });
  const asked = await call("sol-funding", { body: { owner: owner.address, amount: 20 } });
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const forged = Buffer.from(asked.body.transaction, "base64");
  const funded = await call("sol-fund", { body: { owner: owner.address, amount: 20, funding: forged.toString("base64") } });
  assert.equal(funded.status, 403, "an unsigned transfer is refused");
  const ok = await call("sol-fund", { body: { owner: owner.address, amount: 20, funding: signFunding(asked.body.transaction) } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.copier.budget, 20);
  assert.equal(await store.get(SC.custody), "20");
  assert.equal(rpc.sent.length, 1);
  // Past the beta's per-wallet budget is refused before anything is built.
  const over = await call("sol-funding", { body: { owner: owner.address, amount: 81 } });
  assert.equal(over.status, 403);
  const live = await signedCall("sol-rules", { mode: "live" });
  assert.equal(live.status, 200, JSON.stringify(live.body));
  assert.equal(live.body.copier.rules.mode, "live");
});
