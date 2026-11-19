import assert from "node:assert/strict";
import { test } from "node:test";

import { expect, landed, messageKey, summary } from "../api/_usage.mjs";

/// Just enough of Redis for the counter: strings, sets, lists and a pipeline.
function memoryStore() {
  const strings = new Map(), sets = new Map(), lists = new Map();
  const run = ([op, key, ...args]) => {
    switch (op) {
      case "GET": return strings.get(key) ?? null;
      case "SET": { if (args.includes("NX") && strings.has(key)) return null; strings.set(key, args[0]); return "OK"; }
      case "DEL": return strings.delete(key) ? 1 : 0;
      case "SADD": { const s = sets.get(key) ?? new Set(); sets.set(key, s); const had = s.has(args[0]); s.add(args[0]); return had ? 0 : 1; }
      case "SCARD": return sets.get(key)?.size ?? 0;
      case "INCR": { const v = Number(strings.get(key) ?? 0) + 1; strings.set(key, String(v)); return v; }
      case "INCRBYFLOAT": { const v = Number(strings.get(key) ?? 0) + Number(args[0]); strings.set(key, String(v)); return String(v); }
      case "LPUSH": { const l = lists.get(key) ?? []; lists.set(key, l); l.unshift(...args.reverse()); return l.length; }
      case "LTRIM": { lists.set(key, (lists.get(key) ?? []).slice(Number(args[0]), Number(args[1]) + 1)); return "OK"; }
      case "LRANGE": return (lists.get(key) ?? []).slice(Number(args[0]), Number(args[1]) + 1);
      default: throw new Error("unsupported " + op);
    }
  };
  return {
    get: async (key) => run(["GET", key]),
    set: async (key, value, { ex, nx } = {}) => run(["SET", key, value, ...(nx ? ["NX"] : [])]) === "OK",
    pipeline: async (commands) => commands.map((c) => run(c.map(String))),
  };
}

/// A transaction with one signature slot and a message, signed or not.
const tx = (message, signature = 0) => Buffer.concat([Buffer.from([1]), Buffer.alloc(64, signature), Buffer.from(message)]).toString("base64");

test("the message key ignores the signature", () => {
  assert.equal(messageKey(tx("buy 5 Up")), messageKey(tx("buy 5 Up", 7)));
  assert.notEqual(messageKey(tx("buy 5 Up")), messageKey(tx("buy 6 Up")));
});

test("a trade counts once it's sent, once, with its signature and no owner", async () => {
  const store = memoryStore();
  const now = Date.parse("2026-11-19T10:00:00Z");
  await expect({ store, transaction: tx("bet A"), kind: "bet", owner: "alice", usd: 5 });
  await expect({ store, transaction: tx("perp B"), kind: "perp-open", owner: "bob", usd: 50, market: "SOL" });
  await expect({ store, transaction: tx("protect C"), kind: "protect", owner: "bob", usd: 5 });
  await expect({ store, transaction: tx("never sent"), kind: "bet", owner: "carol", usd: 100 });

  assert.equal(await landed({ store, transaction: tx("bet A", 9), signature: "sigA", now }), true);
  assert.equal(await landed({ store, transaction: tx("bet A", 9), signature: "sigA", now }), false, "a retry isn't a second trade");
  await landed({ store, transaction: tx("perp B", 3), signature: "sigB", now });
  await landed({ store, transaction: tx("protect C", 4), signature: "sigC", now });
  assert.equal(await landed({ store, transaction: tx("unknown", 1), signature: "x", now }), false, "only trades Desk built");

  const out = await summary({ store, now });
  assert.equal(out.status, 200);
  assert.equal(out.body.users, 2);
  assert.equal(out.body.usersToday, 2);
  assert.equal(out.body.trades, 3);
  assert.equal(out.body.volume, 60);
  assert.deepEqual(out.body.byKind["perp-open"], { trades: 1, volume: 50 });
  assert.equal(out.body.recent[0].signature, "sigC");
  assert.equal(out.body.recent[0].link, "https://solscan.io/tx/sigC");
  assert.ok(!JSON.stringify(out.body).includes("alice"), "owners stay private");
});

test("without a store nothing is counted and nothing breaks", async () => {
  await expect({ store: null, transaction: tx("a"), kind: "bet", owner: "x", usd: 5 });
  assert.equal(await landed({ store: null, transaction: tx("a"), signature: "s" }), false);
  const broken = { get: async () => { throw new Error("down"); }, set: async () => { throw new Error("down"); }, pipeline: async () => { throw new Error("down"); } };
  await expect({ store: broken, transaction: tx("a"), kind: "bet", owner: "x", usd: 5 });
  assert.equal(await landed({ store: broken, transaction: tx("a"), signature: "s" }), false);
  assert.equal((await summary({ store: null })).status, 503);
});
