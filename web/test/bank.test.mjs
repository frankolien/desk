import assert from "node:assert/strict";
import { test } from "node:test";

import {
  FOLLOW_UNPAID_MS, LATE_MS, MAX_NAIRA, MIN_NAIRA, PAY_WINDOW_MS, STUCK_MS, USDC,
  bankEnv, bankRate, deliveredTo, describe, handleBank, parseOrder, phaseOf,
} from "../api/_bank.mjs";

const WALLET = "0x50B240678777451BEfd67B7e8c3b4366482ba8F9";
const OWNER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re";
const ID = "6b0d4e08c8abdacde0001a2b";
const T0 = Date.parse("2026-11-30T10:20:56.501Z");
const ENV = bankEnv({ PAJ_BUSINESS_API_KEY: "key-under-test" });

// The partner's answer to an unpaid ₦5,000 order, as production returned it on 30 Nov 2026.
const created = (over = {}) => ({
  id: ID, mint: USDC, currency: "NGN", amount: 3.444875, usdcAmount: 3.44, fiatAmount: 5000,
  accountNumber: "9012345678", accountName: "JIT/Paj Inc.", bank: "Nombank MFB", recipient: OWNER,
  rate: 1452.02, status: "INIT", transactionType: "ON_RAMP", createdAt: "2026-11-30T10:20:56.501Z",
  fee: 0, chain: "SOLANA", referenceId: "desk-1", ...over,
});

function memory() {
  const kv = new Map();
  const lists = new Map();
  return {
    kv, lists,
    get: async (key) => kv.get(key) ?? null,
    set: async (key, value) => { kv.set(key, value); return true; },
    mget: async (keys) => keys.map((key) => kv.get(key) ?? null),
    incr: async (key) => { const next = Number(kv.get(key) ?? 0) + 1; kv.set(key, String(next)); return next; },
    expire: async () => 1,
    lpush: async (key, value) => { lists.set(key, [value, ...(lists.get(key) ?? [])]); return 1; },
    ltrim: async (key, start, stop) => { lists.set(key, (lists.get(key) ?? []).slice(start, stop + 1)); return "OK"; },
    lrange: async (key, start, stop) => (lists.get(key) ?? []).slice(start, stop + 1),
  };
}

function recorder() {
  const out = { status: null, body: null, headers: {} };
  return { out, res: { setHeader(k, v) { out.headers[k] = v; }, status(code) { out.status = code; return this; }, json(value) { out.body = value; return out; } } };
}

/// A partner that answers each order read with the next status in `script`, then keeps the last.
function partner(script = ["INIT"], { order = created(), signature = "5ZP5sig" } = {}) {
  const calls = [];
  let reads = 0;
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.endsWith("/pub/v2/rate?currency=NGN")) return { status: 200, json: async () => ({ onRampRate: { rate: 1452.02 }, offRampRate: { rate: 1434.71 } }) };
    if (url.endsWith("/pub/v2/onramp")) return { status: 201, json: async () => order };
    const status = script[Math.min(reads++, script.length - 1)];
    if (status === "DOWN") throw new Error("timeout");
    if (status === 404) return { status: 404, json: async () => ({ message: "Transaction not found", statusCode: 404 }) };
    return { status: 200, json: async () => ({ ...order, status, ...(status === "COMPLETED" ? { signature } : {}) }) };
  };
  return { calls, fetchImpl };
}

const chain = (delivered = "3144875") => async (method) => {
  if (method === "getTokenAccountsByOwner") return { value: [] };
  return { meta: { err: null, preTokenBalances: [], postTokenBalances: [{ owner: OWNER, mint: USDC, uiTokenAmount: { amount: delivered } }] } };
};

async function run(deps, req) {
  const { out, res } = recorder();
  await handleBank({ query: {}, headers: {}, ...req }, res, { env: ENV, sleep: async () => {}, ...deps });
  return out;
}

test("a transfer is a wallet, the account's Solana address and whole naira within the limits", () => {
  assert.deepEqual(parseOrder({ wallet: WALLET, owner: OWNER, naira: 5000 }), { wallet: WALLET, owner: OWNER, naira: 5000 });
  assert.equal(parseOrder({ wallet: WALLET, owner: OWNER, naira: "20000" }).naira, 20000);
  assert.equal(parseOrder({ wallet: "0x1", owner: OWNER, naira: 5000 }).reason, "invalid");
  assert.equal(parseOrder({ wallet: WALLET, owner: WALLET, naira: 5000 }).reason, "invalid");
  assert.equal(parseOrder({ wallet: WALLET, owner: OWNER, naira: 5000.5 }).reason, "invalid");
  assert.equal(parseOrder({ wallet: WALLET, owner: OWNER, naira: MIN_NAIRA - 1 }).reason, "too-small");
  assert.equal(parseOrder({ wallet: WALLET, owner: OWNER, naira: MAX_NAIRA + 1 }).reason, "over-cap");
  assert.equal(parseOrder({ wallet: WALLET, owner: OWNER, naira: MAX_NAIRA }).naira, MAX_NAIRA);
  assert.equal(parseOrder(null).reason, "invalid");
});

test("every status the partner can report reads as one phase, and ERROR is not an ending", () => {
  const base = { createdAt: T0 };
  const at = (record, ms) => phaseOf({ ...base, ...record }, T0 + ms);
  assert.equal(at({ status: "INIT" }, 60_000), "waiting");
  assert.equal(at({ status: "INIT", sentAt: T0 + 30_000 }, 60_000), "looking");
  assert.equal(at({ status: "INIT" }, PAY_WINDOW_MS + 1), "expired");
  assert.equal(at({ status: "INIT", sentAt: T0 + 30_000 }, PAY_WINDOW_MS + LATE_MS - 1), "looking");
  assert.equal(at({ status: "INIT", sentAt: T0 + 30_000 }, PAY_WINDOW_MS + LATE_MS + 1), "missing");
  assert.equal(at({ status: "PROCESSING" }, 120_000), "arriving");
  assert.equal(at({ status: "PAID" }, 120_000), "arriving");
  assert.equal(at({ status: "ERROR", errorAt: T0 + 120_000 }, 180_000), "delayed");
  assert.equal(at({ status: "ERROR", errorAt: T0 }, STUCK_MS + 1), "stuck");
  assert.equal(at({ status: "COMPLETED" }, 300_000), "arrived");
  assert.equal(at({ status: "FAILED" }, 300_000), "failed");
  assert.equal(at({ status: "CANCELLED" }, 300_000), "failed");
  assert.equal(at({ status: "GONE" }, 4 * 86_400_000), "expired");
  assert.equal(at({ status: "GONE", sentAt: T0 }, 4 * 86_400_000), "missing");
  assert.equal(at({ status: "GONE", paidAt: T0 }, 4 * 86_400_000), "stuck");
  assert.equal(at({ status: "SOMETHING_NEW" }, 60_000), "waiting");
});

test("the bank account is shown only while it can still be paid", () => {
  const record = { id: ID, naira: 5000, pay: 5000, usdc: 3.444875, rate: 1452.02, bank: "Nombank MFB", accountNumber: "9012345678", accountName: "JIT/Paj Inc.", status: "INIT", createdAt: T0 };
  assert.deepEqual(describe(record, T0 + 1000).account, { bank: "Nombank MFB", number: "9012345678", name: "JIT/Paj Inc." });
  assert.equal(describe(record, T0 + 1000).expiresAt, T0 + PAY_WINDOW_MS);
  assert.equal(describe({ ...record, sentAt: T0 }, T0 + PAY_WINDOW_MS + 1).account, null);
  assert.equal(describe(record, T0 + PAY_WINDOW_MS + 1).account, null);
  assert.equal(describe({ ...record, status: "PROCESSING" }, T0 + 1000).account, null);
  assert.deepEqual(describe({ ...record, status: "COMPLETED" }, T0 + 1000).arrived, { amount: 3.444875, exact: false });
});

test("what arrived is read from the delivery itself, for this owner's USDC only", () => {
  const row = (owner, mint, amount) => ({ owner, mint, uiTokenAmount: { amount } });
  assert.equal(deliveredTo(OWNER, { meta: { err: null, preTokenBalances: [row(OWNER, USDC, "1000000")], postTokenBalances: [row(OWNER, USDC, "4444875"), row("someone", USDC, "9")] } }), 3.444875);
  assert.equal(deliveredTo(OWNER, { meta: { err: null, preTokenBalances: [], postTokenBalances: [row(OWNER, "So11111111111111111111111111111111111111112", "5")] } }), null);
  assert.equal(deliveredTo(OWNER, { meta: { err: { InstructionError: [] }, postTokenBalances: [row(OWNER, USDC, "5")] } }), null);
  assert.equal(deliveredTo(OWNER, null), null);
});

test("the rate is the partner's buying rate, held a minute, and an old one is marked stale", async () => {
  const store = memory();
  let clock = T0;
  const { fetchImpl, calls } = partner();
  assert.deepEqual(await bankRate({ fetchImpl, env: ENV, store, now: () => clock }), { rate: 1452.02, stale: false });
  assert.deepEqual(await bankRate({ fetchImpl, env: ENV, store, now: () => clock + 30_000 }), { rate: 1452.02, stale: false });
  assert.equal(calls.length, 1);
  clock += 10 * 60_000;
  const down = async () => { throw new Error("timeout"); };
  assert.deepEqual(await bankRate({ fetchImpl: down, env: ENV, store, now: () => clock, sleep: async () => {} }), { rate: 1452.02, stale: true });
  assert.equal(await bankRate({ fetchImpl: down, env: ENV, store, now: () => clock + 3 * 3_600_000, sleep: async () => {} }), null);
});

test("opening a transfer sends one order for the account's own Solana address and hands back the bank account", async () => {
  const store = memory();
  const { fetchImpl, calls } = partner();
  const deps = { fetchImpl, store, rpc: chain(), now: () => T0 + 2000 };
  const out = await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  assert.equal(out.status, 201);
  assert.deepEqual([out.body.id, out.body.phase, out.body.naira, out.body.pay, out.body.usdc, out.body.rate, out.body.firstTime], [ID, "waiting", 5000, 5000, 3.444875, 1452.02, true]);
  assert.deepEqual(out.body.account, { bank: "Nombank MFB", number: "9012345678", name: "JIT/Paj Inc." });
  assert.equal(out.headers["Cache-Control"], "private, no-store");
  const sent = calls.find((c) => c.url.endsWith("/pub/v2/onramp"));
  assert.equal(sent.init.headers["x-api-key"], "key-under-test");
  const body = JSON.parse(sent.init.body);
  assert.deepEqual([body.fiatAmount, body.currency, body.chain, body.mint, body.recipient, body.externalUserId], [5000, "NGN", "SOLANA", USDC, OWNER, `desk-${WALLET.toLowerCase()}`]);
  assert.match(body.referenceId, /^desk-[0-9a-f-]{36}$/);
  assert.equal(JSON.stringify(out.body).includes("key-under-test"), false);

  // Asking again for the same amount while it is unpaid gives the same account, not a second one.
  const again = await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  assert.deepEqual([again.status, again.body.id], [200, ID]);
  assert.equal(calls.filter((c) => c.url.endsWith("/pub/v2/onramp")).length, 1);
});

test("an order that would pay somewhere else, or comes back without an account, is never shown", async () => {
  for (const order of [created({ recipient: "4C8XFXBPG1Dm2eBs68oixjsVEzjxz5pwTDrLCR17ZRGz" }), created({ accountNumber: "" }), created({ mint: "So11111111111111111111111111111111111111112" }), created({ amount: 0 })]) {
    const out = await run({ fetchImpl: partner(["INIT"], { order }).fetchImpl, store: memory(), rpc: chain(), now: () => T0 }, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
    assert.deepEqual([out.status, out.body.reason], [502, "unusable"]);
    assert.equal(out.body.account, undefined);
  }
});

test("a refusal, a timeout and a missing key each say what happened, without naming the partner", async () => {
  const answer = (status, body) => async (url) => (url.includes("/onramp") ? { status, json: async () => body } : { status: 200, json: async () => ({ onRampRate: { rate: 1452.02 } }) });
  const post = (fetchImpl, env = ENV) => run({ fetchImpl, store: memory(), rpc: chain(), now: () => T0, env }, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  let out = await post(answer(400, { message: "Amount is less than the minimum allowed" }));
  assert.deepEqual([out.status, out.body.reason], [400, "too-small"]);
  out = await post(answer(400, { message: ["fiatAmount exceeds the maximum"] }));
  assert.deepEqual([out.status, out.body.reason], [400, "over-cap"]);
  out = await post(answer(400, { message: "Paj could not create a virtual account" }));
  assert.deepEqual([out.status, out.body.reason, /paj/i.test(out.body.error)], [400, "refused", false]);
  out = await post(answer(503, null));
  assert.deepEqual([out.status, out.body.reason], [502, "unreachable"]);
  assert.match(out.body.error, /Nothing was charged/);
  out = await post(async () => { throw new Error("timeout"); });
  assert.deepEqual([out.status, out.body.reason], [502, "unreachable"]);
  out = await post(answer(401, { message: "Invalid API key" }));
  assert.deepEqual([out.status, out.body.reason], [503, "not-configured"]);
  out = await post(answer(201, created()), bankEnv({}));
  assert.deepEqual([out.status, out.body.reason], [503, "not-configured"]);
  out = await run({ fetchImpl: answer(201, created()), store: memory(), env: bankEnv({}) }, { method: "GET" });
  assert.deepEqual([out.status, out.body.available], [200, false]);
  out = await post(answer(201, created()), ENV);
  assert.equal(out.status, 201);
  out = await run({ fetchImpl: answer(201, created()), store: memory(), rpc: chain(), now: () => T0 }, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 500 } });
  assert.deepEqual([out.status, out.body.reason], [400, "too-small"]);
  out = await run({ fetchImpl: answer(201, created()), store: memory(), rpc: chain(), now: () => T0 }, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 60_000 } });
  assert.deepEqual([out.status, out.body.reason], [400, "over-cap"]);
});

test("a transfer is followed from waiting to the amount that actually landed", async () => {
  const store = memory();
  let clock = T0 + 5000;
  const { fetchImpl } = partner(["INIT", "INIT", "PROCESSING", "COMPLETED"]);
  const deps = { fetchImpl, store, rpc: chain("3144875"), now: () => clock };
  await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  const read = () => run(deps, { method: "GET", query: { order: ID, wallet: WALLET } });

  assert.equal((await read()).body.phase, "waiting");
  const sent = await run(deps, { method: "POST", body: { wallet: WALLET, order: ID, sent: true } });
  assert.deepEqual([sent.body.phase, sent.body.sent], ["looking", true]);
  clock += 60_000;
  let out = await read();
  assert.deepEqual([out.body.phase, out.body.account], ["arriving", null]);
  clock += 60_000;
  out = await read();
  // The first delivery to a new wallet pays for its token account out of what was sent.
  assert.deepEqual([out.body.phase, out.body.arrived, out.body.signature], ["arrived", { amount: 3.144875, exact: true }, "5ZP5sig"]);
  // Settled: nothing more is asked of the partner.
  const settled = await run({ ...deps, fetchImpl: async () => { throw new Error("should not be called"); } }, { method: "GET", query: { order: ID, wallet: WALLET } });
  assert.equal(settled.body.phase, "arrived");
});

test("ERROR then COMPLETED lands: the transfer is delayed, never failed, and then arrives", async () => {
  const store = memory();
  let clock = T0 + 5000;
  const { fetchImpl } = partner(["PROCESSING", "ERROR", "ERROR", "COMPLETED"]);
  const deps = { fetchImpl, store, rpc: chain("3444875"), now: () => clock };
  await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  const read = async () => (await run(deps, { method: "GET", query: { order: ID, wallet: WALLET } })).body;
  assert.equal((await read()).phase, "arriving");
  clock += 60_000;
  assert.equal((await read()).phase, "delayed");
  clock += 6 * 3_600_000;
  assert.equal((await read()).phase, "delayed");
  clock += 60_000;
  assert.deepEqual((await read()).arrived, { amount: 3.444875, exact: true });
});

test("a day of ERROR asks for a person, and an order the partner has dropped says which kind of lost it is", async () => {
  let store = memory();
  let clock = T0 + 5000;
  let deps = { fetchImpl: partner(["ERROR"]).fetchImpl, store, rpc: chain(), now: () => clock };
  await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  const read = async () => (await run(deps, { method: "GET", query: { order: ID, wallet: WALLET } })).body.phase;
  assert.equal(await read(), "delayed");
  clock += STUCK_MS + 60_000;
  assert.equal(await read(), "stuck");

  store = memory();
  clock = T0 + 5000;
  deps = { fetchImpl: partner([404]).fetchImpl, store, rpc: chain(), now: () => clock };
  await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  // A 404 inside the hour is a hiccup, not a verdict.
  assert.equal(await read(), "waiting");
  await run(deps, { method: "POST", body: { wallet: WALLET, order: ID, sent: true } });
  clock += PAY_WINDOW_MS + LATE_MS + 60_000;
  assert.equal(await read(), "missing");
});

test("someone who pays and closes the app without saying so still sees it arrive", async () => {
  const store = memory();
  let clock = T0 + 5000;
  const { fetchImpl } = partner(["INIT", "COMPLETED"]);
  const deps = { fetchImpl, store, rpc: chain("3444875"), now: () => clock };
  await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  clock += PAY_WINDOW_MS + 5 * 60_000;
  let list = await run(deps, { method: "GET", query: { wallet: WALLET } });
  assert.deepEqual([list.body.available, list.body.rate, list.body.orders[0].phase], [true, 1452.02, "expired"]);
  list = await run(deps, { method: "GET", query: { wallet: WALLET } });
  assert.deepEqual([list.body.orders[0].phase, list.body.orders[0].arrived.amount], ["arrived", 3.444875]);
  // Past three hours an unpaid order is no longer asked about, or listed.
  const quiet = memory();
  const unpaid = { fetchImpl: partner(["INIT"]).fetchImpl, store: quiet, rpc: chain(), now: () => clock };
  clock = T0 + 5000;
  await run(unpaid, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  clock += FOLLOW_UNPAID_MS + 60_000;
  assert.deepEqual((await run(unpaid, { method: "GET", query: { wallet: WALLET } })).body.orders, []);
});

test("a transfer called off before paying is no longer listed, unless the money is sent anyway", async () => {
  const store = memory();
  const { fetchImpl, calls } = partner(["INIT", "INIT", "PROCESSING"]);
  const deps = { fetchImpl, store, rpc: chain(), now: () => T0 + 5000 };
  await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  const cancelled = await run(deps, { method: "POST", body: { wallet: WALLET, order: ID, cancelled: true } });
  assert.equal(cancelled.status, 200);
  assert.deepEqual((await run(deps, { method: "GET", query: { wallet: WALLET } })).body.orders, []);
  // Paid all the same: it comes back, because the money is on its way.
  assert.deepEqual((await run(deps, { method: "GET", query: { wallet: WALLET } })).body.orders.map((o) => o.phase), ["arriving"]);

  // Asking for the same amount again brings the same account back, and it is listed once more.
  const again = memory();
  const fresh = { fetchImpl: partner(["INIT"]).fetchImpl, store: again, rpc: chain(), now: () => T0 + 5000 };
  await run(fresh, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  await run(fresh, { method: "POST", body: { wallet: WALLET, order: ID, cancelled: true } });
  const reopened = await run(fresh, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  assert.deepEqual([reopened.status, reopened.body.id], [200, ID]);
  assert.deepEqual((await run(fresh, { method: "GET", query: { wallet: WALLET } })).body.orders.map((o) => o.phase), ["waiting"]);
  // Another wallet cannot call it off.
  assert.equal((await run(fresh, { method: "POST", body: { wallet: "0x0000000000000000000000000000000000000001", order: ID, cancelled: true } })).status, 404);
  assert.ok(calls.length > 0);
});

test("the partner being down leaves a transfer where it was, and another wallet cannot read it", async () => {
  const store = memory();
  let clock = T0 + 5000;
  const { fetchImpl } = partner(["PROCESSING", "DOWN", "DOWN"]);
  const deps = { fetchImpl, store, rpc: chain(), now: () => clock };
  await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 } });
  const read = (wallet = WALLET) => run(deps, { method: "GET", query: { order: ID, wallet } });
  assert.equal((await read()).body.phase, "arriving");
  clock += 60_000;
  const down = await read();
  assert.deepEqual([down.status, down.body.phase], [200, "arriving"]);
  const other = await read("0x0000000000000000000000000000000000000001");
  assert.deepEqual([other.status, other.body.reason], [404, "not-found"]);
  assert.equal((await run(deps, { method: "GET", query: { order: "nope", wallet: WALLET } })).status, 404);
  assert.equal((await run(deps, { method: "DELETE" })).status, 405);
});

test("a wallet can open only so many transfers in an hour", async () => {
  const store = memory();
  let clock = T0;
  let n = 0;
  const fetchImpl = async (url) => (url.includes("/onramp")
    ? { status: 201, json: async () => created({ id: `6b0d4e08c8abdacde00000${String(10 + n++)}`, fiatAmount: 5000 + n, createdAt: new Date(clock).toISOString() }) }
    : { status: 200, json: async () => ({ onRampRate: { rate: 1452.02 } }) });
  const deps = { fetchImpl, store, rpc: chain(), now: () => clock };
  for (let i = 0; i < 6; i++) {
    clock += 61_000;
    assert.equal((await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 5000 + i * 1000 } })).status, 201);
  }
  clock += 61_000;
  const refused = await run(deps, { method: "POST", body: { wallet: WALLET, owner: OWNER, naira: 20_000 } });
  assert.deepEqual([refused.status, refused.body.reason], [429, "too-many"]);
});
