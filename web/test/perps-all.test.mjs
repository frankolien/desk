import assert from "node:assert/strict";
import { test } from "node:test";

import { SWITCH_RATIO, canonical, choose, unified, venueRows } from "../api/_perps-all.mjs";

const NOW = Date.parse("2026-12-01T20:00:00Z");
const DAY = 86_400_000;

// Volumes as each venue reported them on 1 Dec 2026.
const JUPITER = [
  { symbol: "BTC", name: "Bitcoin", price: 60_239, change: 2.76, volume: 35_192_196 },
  { symbol: "ETH", name: "Ethereum", price: 1_677, change: 2.55, volume: 21_996_312 },
  { symbol: "SOL", name: "Solana", price: 73.2, change: 3.2, volume: 76_595_583 },
];
const PHOENIX = [
  { symbol: "BTC", name: "Bitcoin", kind: "crypto", logo: "https://x/btc.png", price: 60_250, change: 2.7, volume: 7_850_000, maxLeverage: 40 },
  { symbol: "SOL", name: "Solana", kind: "crypto", price: 73.3, change: 3.1, volume: 2_960_000, maxLeverage: 25 },
  { symbol: "NEAR", name: "Near", kind: "crypto", price: 2.9, change: 1, volume: 118_000, maxLeverage: 10 },
  { symbol: "MON", name: "Monad", kind: "crypto", price: 0.009, change: -2, volume: 171_000, maxLeverage: 5 },
  { symbol: "TSLA", name: "Tesla", kind: "stock", logo: "https://x/tsla.png", price: 410, change: 0.4, volume: 153_000, maxLeverage: 10 },
  { symbol: "kPEPE", name: "1000 PEPE", kind: "crypto", price: 0.01, change: 0, volume: 129_000, maxLeverage: 10 },
];
const PERPL = [
  { name: "BTC", mark: 60_200, change: 0.027, volume24h: 1_325_000, maxLeverage: 15, isOpen: true },
  { name: "MON", mark: 0.009, change: -0.02, volume24h: 1_724_000, maxLeverage: 10, isOpen: true },
  { name: "NEAR", mark: 2.9, change: 0.01, volume24h: 36_000, maxLeverage: 3, isOpen: true },
];

function memory() {
  const kv = new Map();
  return {
    kv,
    mget: async (keys) => keys.map((k) => kv.get(k) ?? null),
    pipeline: async (commands) => {
      for (const [op, key, value] of commands) {
        if (op === "SET") kv.set(key, value);
        if (op === "LPUSH") kv.set(key, [value, ...(kv.get(key) ?? [])]);
      }
      return [];
    },
  };
}

test("an asset is matched across venues by the symbol traders know it by, and never with a different asset", () => {
  assert.deepEqual(["BTC", "btc", "BTC-PERP", "WBTC", "cbBTC", "SOL/USD", "WETH"].map(canonical), ["BTC", "BTC", "BTC", "BTC", "BTC", "SOL", "ETH"]);
  assert.equal(canonical("kPEPE"), "kPEPE", "a thousand PEPE is not PEPE");
  assert.notEqual(canonical("META"), canonical("MET"));
  assert.equal(canonical(""), null);
  assert.equal(venueRows({ perpl: [{ name: "BTC", mark: 1, change: 0.05, volume24h: 9, isOpen: false }] }).length, 0, "a closed market isn't offered");
});

test("one row per asset, on the Solana venue with the most volume, sorted by that volume", async () => {
  const rows = await unified({ jupiter: JUPITER, phoenix: PHOENIX, perpl: PERPL, now: NOW });
  const venue = Object.fromEntries(rows.map((r) => [r.symbol, r.venue]));
  assert.deepEqual(venue, { SOL: "jupiter", BTC: "jupiter", ETH: "jupiter", MON: "phoenix", TSLA: "phoenix", kPEPE: "phoenix", NEAR: "phoenix" });
  assert.equal(new Set(rows.map((r) => r.symbol)).size, rows.length, "no asset twice");
  assert.deepEqual(rows.map((r) => r.symbol).slice(0, 3), ["SOL", "BTC", "ETH"]);
  const btc = rows.find((r) => r.symbol === "BTC");
  assert.deepEqual([btc.cover, btc.maxLeverage, btc.logo, btc.alsoOn.map((o) => o.venue)], [true, 50, "https://x/btc.png", ["phoenix", "perpl"]]);
  const mon = rows.find((r) => r.symbol === "MON");
  // Perpl trades MON ten times more, but Solana comes first while a Solana venue lists it.
  assert.deepEqual([mon.cover, mon.venueSymbol, mon.alsoOn.map((o) => o.venue)], [false, "MON", ["perpl"]]);
  const onlyMonad = await unified({ jupiter: [], phoenix: [], perpl: PERPL, now: NOW });
  assert.ok(onlyMonad.every((r) => r.venue === "perpl"), "Perpl still carries what no Solana venue lists");
  assert.equal(rows.find((r) => r.symbol === "TSLA").kind, "stock");
});

test("a venue takes an asset over only with half again the volume on two daily checks running", () => {
  const offers = (jupiter, phoenix) => [{ venue: "jupiter", volume: jupiter }, { venue: "phoenix", volume: phoenix }];
  let held = choose(offers(100, 50), null, NOW);
  assert.equal(held.venue, "jupiter");
  // Ahead, but by less than half again: nothing moves.
  held = choose(offers(100, 140), held, NOW + DAY);
  assert.deepEqual([held.venue, held.streak], ["jupiter", 0]);
  // Far ahead once: noted, not moved.
  held = choose(offers(100, 100 * SWITCH_RATIO), held, NOW + 2 * DAY);
  assert.deepEqual([held.venue, held.challenger, held.streak], ["jupiter", "phoenix", 1]);
  // Asking again the same day changes nothing.
  assert.deepEqual(choose(offers(100, 900), held, NOW + 2 * DAY + 3_600_000).streak, 1);
  // The next day too: it moves.
  held = choose(offers(100, 200), held, NOW + 3 * DAY);
  assert.deepEqual([held.venue, held.changed], ["phoenix", true]);
  // A gap of a day starts the count again.
  let other = choose(offers(100, 50), null, NOW);
  other = choose(offers(100, 300), other, NOW + DAY);
  other = choose(offers(100, 300), other, NOW + 3 * DAY);
  assert.deepEqual([other.venue, other.streak], ["jupiter", 1]);
  // A venue that stops listing the asset loses it at once.
  assert.equal(choose([{ venue: "phoenix", volume: 1 }], { venue: "jupiter", since: "x", checked: "x", challenger: null, streak: 0 }, NOW).venue, "phoenix");
});

test("the choice is kept, so a quiet day for the leader doesn't move the row", async () => {
  const store = memory();
  await unified({ jupiter: JUPITER, phoenix: PHOENIX, perpl: PERPL, store, now: NOW });
  // The next day Phoenix out-trades Jupiter on BTC by half again, once.
  const busy = PHOENIX.map((m) => (m.symbol === "BTC" ? { ...m, volume: 60_000_000 } : m));
  let rows = await unified({ jupiter: JUPITER, phoenix: busy, perpl: PERPL, store, now: NOW + DAY });
  assert.equal(rows.find((r) => r.symbol === "BTC").venue, "jupiter");
  rows = await unified({ jupiter: JUPITER, phoenix: busy, perpl: PERPL, store, now: NOW + 2 * DAY });
  assert.equal(rows.find((r) => r.symbol === "BTC").venue, "phoenix");
  const history = store.kv.get("perps:venue:1:history").map((h) => JSON.parse(h));
  assert.deepEqual([history[0].asset, history[0].from, history[0].to], ["BTC", "jupiter", "phoenix"]);
});
