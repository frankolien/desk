import assert from "node:assert/strict";
import { test } from "node:test";

import { SC } from "../api/_sol-copy.mjs";
import { memoryStore } from "../api/_store.mjs";
import { createSolEngine, solReads } from "../copyd/sol-engine.mjs";

const OWNER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re";
const LEADER = "DTyR54C98jtA2CVqZtSXN8afQasGyYMkdnJt2KNQoHYb";
const MINT = "Bqf1735XAJWE1b6nHTaqRSqHbkSTj9MDVSDzapSaxzCH";
const caps = { maxPerPerp: 20, maxLeverage: 10, maxPerTokenBuy: 10, maxDailySpend: 50, maxDailyLoss: 30 };

async function setup({ perps = true, tokens = true, paused = false } = {}) {
  const store = memoryStore();
  const copier = {
    owner: OWNER, copyWallet: "copy", stage: "on", paused, perps: true, tokens: true, caps,
    rules: { mode: "shadow", perPerp: 20, leverage: 10, perBuy: 5, leaders: { [LEADER]: { perps, tokens, since: 0 } } },
  };
  await store.set(SC.copier(OWNER), JSON.stringify(copier));
  await store.sadd(SC.copiers, OWNER);
  const world = { positions: [], events: [], last: "sig0", failPerps: false, failTokens: false };
  const reads = {
    perps: async () => (world.failPerps ? null : world.positions),
    tokenEvents: async () => (world.failTokens ? null : { events: world.events.splice(0), last: world.last }),
  };
  const clock = { t: Date.UTC(2026, 10, 21, 12) };
  const engine = createSolEngine({ store, reads, now: () => clock.t, logger: { warn() {} } });
  const log = async () => (await store.lrange(SC.log(OWNER), 0, 99)).map((row) => JSON.parse(row));
  const book = async () => JSON.parse((await store.get(SC.open(OWNER))) ?? "[]");
  return { store, world, engine, log, book, clock };
}

test("what a leader already holds is the baseline; only later moves are copied, on paper", async () => {
  const { world, engine, log, book } = await setup({ tokens: false });
  world.positions = [{ market: "BTC", side: "long", size: 1_000, collateral: 100 }];
  await engine.tick();
  assert.deepEqual(await log(), []);
  world.positions = [...world.positions, { market: "SOL", side: "short", size: 2_000, collateral: 100 }];
  const round = await engine.tick();
  assert.equal(round.decided, 1);
  const [row] = await log();
  assert.equal(row.kind, "open");
  assert.equal(row.what, "Short SOL");
  assert.equal(row.mode, "shadow");
  assert.equal(row.margin, 20);
  assert.equal((await book()).length, 1);
  world.positions = [world.positions[0]];
  await engine.tick();
  assert.equal((await log())[0].kind, "close");
  assert.deepEqual(await book(), []);
});

test("a failed read changes nothing: it never reads as the leader closing everything", async () => {
  const { world, engine, log, book } = await setup({ tokens: false });
  await engine.tick();
  world.positions = [{ market: "SOL", side: "short", size: 2_000, collateral: 100 }];
  await engine.tick();
  world.failPerps = true;
  await engine.tick();
  assert.equal((await book()).length, 1);
  assert.equal((await log()).length, 1);
  world.failPerps = false;
  await engine.tick();
  assert.equal((await book()).length, 1);
});

test("paused copiers and a halt decide nothing", async () => {
  const paused = await setup({ tokens: false, paused: true });
  await paused.engine.tick();
  paused.world.positions = [{ market: "SOL", side: "short", size: 2_000, collateral: 100 }];
  await paused.engine.tick();
  assert.deepEqual(await paused.log(), []);

  const halted = await setup({ tokens: false });
  await halted.store.set(SC.halt, "1");
  assert.deepEqual(await halted.engine.tick(), { halted: true });
});

test("token buys copy once at the copier's amount, and sells take the leader's share", async () => {
  const { world, engine, log, store } = await setup({ perps: false });
  await engine.tick();
  world.events = [{ kind: "buy", mint: MINT, amount: 1_000 }, { kind: "buy", mint: MINT, amount: 500 }];
  await engine.tick();
  let rows = await log();
  assert.deepEqual(rows.map((r) => r.kind).reverse(), ["buy", "skip"]);
  assert.equal(rows[1].usd, 5);
  world.events = [{ kind: "sell", mint: MINT, amount: 750, before: 1_500 }];
  await engine.tick();
  rows = await log();
  assert.equal(rows[0].kind, "sell");
  assert.equal(rows[0].fraction, 0.5);
  assert.equal(JSON.parse(await store.get(SC.held(OWNER)))[MINT], 2.5);
});

test("a token bought and sold out again before Desk looked is not copied at all", async () => {
  const { world, engine, log, store } = await setup({ perps: false });
  await engine.tick();
  world.events = [{ kind: "buy", mint: MINT, amount: 1_000 }, { kind: "sell", mint: MINT, amount: 1_000, before: 1_000 }];
  await engine.tick();
  const rows = await log();
  assert.deepEqual(rows.map((r) => r.kind).reverse(), ["skip", "skip"]);
  assert.equal(rows[1].reason, "They sold it again before Desk saw the buy.");
  assert.deepEqual(JSON.parse(await store.get(SC.held(OWNER))), {});
  // Sold only part of it: the buy is still copied.
  world.events = [{ kind: "buy", mint: MINT, amount: 1_000 }, { kind: "sell", mint: MINT, amount: 300, before: 1_000 }];
  await engine.tick();
  assert.deepEqual((await log()).slice(0, 2).map((r) => r.kind).reverse(), ["buy", "sell"]);
});

test("a round cut short by a rate limit keeps what it read, and a transaction the node never finds is passed over", async () => {
  const NOW = Date.UTC(2026, 10, 30, 12);
  const sigs = [
    { signature: "s4", blockTime: NOW / 1000 - 10 }, { signature: "s3", blockTime: NOW / 1000 - 20 },
    { signature: "lost", blockTime: NOW / 1000 - 3_600 }, { signature: "s1", blockTime: NOW / 1000 - 4_000 },
  ];
  let limited = new Set(["s3"]);
  const rpc = async (method, params) => {
    if (method === "getSignaturesForAddress") return sigs.slice(0, sigs.findIndex((s) => s.signature === params[1].until) >>> 0);
    const sig = params[0];
    if (sig === "lost") throw new Error("solana -32020: Transaction lost not found");
    if (limited.has(sig)) throw new Error("solana 429");
    return { slot: 1 };
  };
  const solanaMovement = (wallet, signature) => ({ time: 1, out: [], in: [{ token: MINT, raw: BigInt(signature.slice(1)) }] });
  const reads = solReads({ rpc, openPositions: async () => [], solanaMovement, now: () => NOW });
  const first = await reads.tokenEvents(LEADER, "s0");
  assert.deepEqual(first.events.map((e) => e.amount), [1]);
  assert.equal(first.last, "lost", "s1 read, the lost one passed over, stopped at the rate limit");
  limited = new Set();
  const second = await reads.tokenEvents(LEADER, first.last);
  assert.deepEqual(second.events.map((e) => e.amount), [3, 4]);
  assert.equal(second.last, "s4");
  // A transaction that just landed and isn't found yet is waited for, not skipped.
  sigs.unshift({ signature: "s5", blockTime: NOW / 1000 - 5 });
  const fresh = solReads({ rpc: async (m, p) => (m === "getTransaction" ? null : rpc(m, p)), openPositions: async () => [], solanaMovement, now: () => NOW });
  assert.equal((await fresh.tokenEvents(LEADER, "s4")).last, "s4");
});

test("token trades are read from the chain oldest first, from where the last round stopped", async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === "getSignaturesForAddress") return [{ signature: "s2" }, { signature: "s1", err: null }, { signature: "bad", err: { x: 1 } }];
    return { slot: 1 };
  };
  const solanaMovement = (wallet, signature) => ({ time: 1, out: signature === "s1" ? [{ token: MINT, raw: 3n, after: 1n }] : [], in: signature === "s2" ? [{ token: MINT, raw: 5n }] : [] });
  const reads = solReads({ rpc, openPositions: async () => [], solanaMovement });
  const first = await reads.tokenEvents(LEADER, null);
  assert.deepEqual(first, { events: [], last: "s2" });
  const read = await reads.tokenEvents(LEADER, "s0");
  assert.deepEqual(read.events.map((e) => `${e.kind}:${e.amount}`), ["sell:3", "buy:5"]);
  assert.equal(read.events[0].before, 4);
  assert.deepEqual(calls.find(([m]) => m === "getSignaturesForAddress")[1][1].until, undefined);
  assert.equal(calls.filter(([m]) => m === "getSignaturesForAddress")[1][1][1].until, "s0");
  const broken = solReads({ rpc: async () => { throw new Error("429"); }, openPositions: async () => { throw new Error("down"); }, solanaMovement });
  assert.equal(await broken.tokenEvents(LEADER, "s0"), null);
  assert.equal(await broken.perps(LEADER), null);
});
