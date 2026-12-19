import assert from "node:assert/strict";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519";
import { privateKeyToAccount } from "viem/accounts";

import { lookupName, resolveIdentities } from "../api/_identity.mjs";
import { linkMessage, linkedEvm, saveLink } from "../api/_link.mjs";
import { profileMessage, saveProfile } from "../api/_profile.mjs";
import { base58 } from "../api/_solana-tx.mjs";
import { memoryStore } from "../api/_store.mjs";
import { createHandler } from "../api/traders.mjs";

const NOW = 1_790_000_000_000;
const account = privateKeyToAccount("0x" + "11".repeat(32));
const other = privateKeyToAccount("0x" + "22".repeat(32));
const solanaKey = (fill) => {
  const seed = new Uint8Array(32).fill(fill);
  return { seed, address: base58(ed25519.getPublicKey(seed)) };
};
const SOL = solanaKey(7);
const SOL_OTHER = solanaKey(9);
const quiet = async () => ({ ok: false, json: async () => ({}) });

async function signed({ evm = account, solana = SOL, timestamp = NOW, evmSigner = evm, solanaSigner = solana } = {}) {
  const message = linkMessage(evm.address, solana.address, timestamp);
  return {
    address: evm.address,
    solana: solana.address,
    timestamp,
    signature: await evmSigner.signMessage({ message }),
    solanaSignature: Buffer.from(ed25519.sign(new TextEncoder().encode(message), solanaSigner.seed)).toString("base64"),
  };
}

async function withProfile(store) {
  const signature = await account.signMessage({ message: profileMessage(account.address, NOW) });
  const saved = await saveProfile(store, { address: account.address, timestamp: NOW, signature, name: "Frank", tag: "frank", bio: "gm" }, { now: NOW });
  assert.equal(saved.status, 200);
}

test("both keys signing links the Solana address to the wallet, both ways", async () => {
  const store = memoryStore();
  const outcome = await saveLink(store, await signed(), { now: NOW });
  assert.equal(outcome.status, 200);
  assert.equal(store.values.get(`link:sol:${SOL.address}`), account.address.toLowerCase());
  assert.equal(store.values.get(`link:evm:${account.address.toLowerCase()}`), SOL.address);
  assert.equal((await linkedEvm(store, [SOL.address])).get(SOL.address), account.address.toLowerCase());
});

test("another wallet's signature is refused", async () => {
  const store = memoryStore();
  const outcome = await saveLink(store, await signed({ evmSigner: other }), { now: NOW });
  assert.equal(outcome.status, 401);
  assert.equal(store.values.has(`link:sol:${SOL.address}`), false);
});

test("another Solana key's signature is refused", async () => {
  const store = memoryStore();
  const outcome = await saveLink(store, await signed({ solanaSigner: SOL_OTHER }), { now: NOW });
  assert.equal(outcome.status, 401);
  assert.match(outcome.body.error, /Solana/);
  const missing = await saveLink(store, { ...(await signed()), solanaSignature: "" }, { now: NOW });
  assert.equal(missing.status, 401);
  assert.equal(store.values.has(`link:sol:${SOL.address}`), false);
});

test("a stale timestamp is refused", async () => {
  const store = memoryStore();
  const outcome = await saveLink(store, await signed({ timestamp: NOW - 11 * 60_000 }), { now: NOW });
  assert.equal(outcome.status, 400);
});

test("relinking to another wallet needs both keys, and lets go of the old wallet", async () => {
  const store = memoryStore();
  assert.equal((await saveLink(store, await signed(), { now: NOW })).status, 200);
  store.values.delete(`link:rate:${SOL.address}`);
  // The other wallet alone cannot take the Solana address.
  assert.equal((await saveLink(store, await signed({ evm: other, solanaSigner: SOL_OTHER }), { now: NOW })).status, 401);
  assert.equal(store.values.get(`link:sol:${SOL.address}`), account.address.toLowerCase());
  assert.equal((await saveLink(store, await signed({ evm: other }), { now: NOW })).status, 200);
  assert.equal(store.values.get(`link:sol:${SOL.address}`), other.address.toLowerCase());
  assert.equal(store.values.has(`link:evm:${account.address.toLowerCase()}`), false);
});

test("a linked Solana address resolves to the Desk name, and saving the link refreshes the cache", async () => {
  const store = memoryStore();
  await withProfile(store);
  const before = await resolveIdentities([SOL.address], { fetchImpl: quiet, store });
  assert.equal(before[SOL.address].name, null);
  assert.ok(store.values.has(`id2:${SOL.address}`));

  assert.equal((await saveLink(store, await signed(), { now: NOW })).status, 200);
  assert.equal(store.values.has(`id2:${SOL.address}`), false);
  const after = await resolveIdentities([SOL.address, account.address], { fetchImpl: quiet, store });
  const identity = after[SOL.address];
  assert.equal(identity.name, "Frank");
  assert.equal(identity.source, "desk");
  assert.equal(identity.tag, "frank");
  assert.equal(identity.bio, "gm");
  assert.equal(identity.evm, account.address.toLowerCase());
  assert.equal(after[account.address.toLowerCase()].solana, SOL.address);

  const found = await lookupName("@frank", { fetchImpl: quiet, store });
  assert.equal(found.address, account.address.toLowerCase());
  assert.equal(found.solana, SOL.address);
});

test("a profile change clears the linked Solana address's cached name", async () => {
  const store = memoryStore();
  await withProfile(store);
  assert.equal((await saveLink(store, await signed(), { now: NOW })).status, 200);
  await resolveIdentities([SOL.address], { fetchImpl: quiet, store });
  assert.ok(store.values.has(`id2:${SOL.address}`));
  store.values.delete(`profile:rate:${account.address.toLowerCase()}`);
  await withProfile(store);
  assert.equal(store.values.has(`id2:${SOL.address}`), false);
});

test("the route takes a POST and refuses a GET", async () => {
  const store = memoryStore();
  const handler = createHandler({ store, fetchImpl: quiet, chain: null, ens: null, ensAddress: null });
  const reply = (resolve) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.code = code; return this; }, json(body) { resolve({ code: this.code, body }); } };
    return res;
  };
  const get = await new Promise((resolve) => handler({ method: "GET", query: { view: "link" }, headers: {} }, reply(resolve)));
  assert.equal(get.code, 405);
  const body = await signed({ timestamp: Date.now() });
  const post = await new Promise((resolve) => handler({ method: "POST", query: { view: "link" }, headers: {}, body }, reply(resolve)));
  assert.equal(post.code, 200);
  assert.equal(post.body.solana, SOL.address);
});
