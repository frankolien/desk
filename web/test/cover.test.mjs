import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { cover, levelOf, liquidationAt, listedSpans, pickLevel, spanOf } from "../api/_cover.mjs";
import { polymarketRate, sharesFor } from "../api/_fairodds.mjs";

// The week of 23 to 29 November as Jupiter listed it with Bitcoin at $61,400.
const week = JSON.parse(readFileSync(new URL("./fixtures/cover-week.json", import.meta.url), "utf8"));
const PRICE = 61_400;
const START = Date.parse("2026-11-23T08:00:00Z");
// The lists are kept ten minutes; each test reads at its own hour so none sees another's.
let hour = 0;
const later = () => START + (hour++) * 3_600_000;

const listing = (id, title, closeTime) => ({ eventId: `POLY-${id}`, isActive: true, metadata: { title, closeTime } });
const BITCOIN = [
  listing(89502, "What price will Bitcoin hit in 2026?", "2027-01-01T05:00:00Z"),
  listing(1292829, "What price will Bitcoin hit in November?", "2026-12-01T05:00:00Z"),
  listing(1446094, "What price will Bitcoin hit November 23-29?", "2026-11-30T05:00:00Z"),
  listing(1446095, "What price will Bitcoin hit on November 23?", "2026-11-24T05:00:00Z"),
];
const priced = (pairs) => ({ eventId: "POLY-0", markets: pairs.map(([title, cents], i) => ({ marketId: `POLY-${9000 + i}`, status: "open", title, pricing: { buyYesPriceUsd: cents * 10_000 } })) });

const jupiter = ({ search = BITCOIN, events = {} } = {}) => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    const reply = (json) => ({ ok: json != null, status: json != null ? 200 : 404, json: async () => json });
    if (String(url).includes("/events/search")) return reply({ data: search });
    const id = /\/events\/POLY-(\d+)/.exec(String(url))?.[1];
    return reply(events[id] ?? (id === "1446094" ? week : null));
  };
  return { fetchImpl, asked };
};

test("a title says which span it is, and the yearly one is not offered", () => {
  assert.equal(spanOf("What price will Bitcoin hit on November 23?", "Bitcoin"), "day");
  assert.equal(spanOf("What price will Bitcoin hit November 23-29?", "Bitcoin"), "week");
  assert.equal(spanOf("What price will Bitcoin hit in November?", "Bitcoin"), "month");
  assert.equal(spanOf("What price will Bitcoin hit in 2026?", "Bitcoin"), null);
  assert.equal(spanOf("What price will Ethereum hit in November?", "Bitcoin"), null);
  assert.equal(spanOf("What will the average monthly Ethereum gas price hit before 2027?", "Ethereum"), null);
});

test("a market's title is a direction and a price", () => {
  assert.deepEqual(levelOf("↓ 56,000"), { down: true, level: 56_000 });
  assert.deepEqual(levelOf("↑ 64,000"), { down: false, level: 64_000 });
  assert.deepEqual(levelOf("↓ 60"), { down: true, level: 60 });
  assert.deepEqual(levelOf("↑ 2,150.5"), { down: false, level: 2150.5 });
  assert.equal(levelOf("Yes"), null);
  assert.equal(levelOf("↓ 0"), null);
});

test("the liquidation price sits a little inside the margin, and borrow fees pull it toward the entry", () => {
  const close = (a, b) => assert.ok(Math.abs(a - b) < 0.01, `${a} is not ${b}`);
  close(liquidationAt({ price: PRICE, leverage: 10, long: true }), 55_425.78);
  close(liquidationAt({ price: PRICE, leverage: 10, long: false }), 67_374.22);
  // 0.0014% an hour for the 144 hours left of a week is 0.2% of the position.
  close(liquidationAt({ price: PRICE, leverage: 10, long: true, borrowPerHour: 0.000014, hours: 144 }), 55_549.56);
  close(liquidationAt({ price: PRICE, leverage: 10, long: false, borrowPerHour: 0.000014, hours: 144 }), 67_250.44);
});

test("the level bought is the one the coin reaches just before the liquidation price", () => {
  const pick = (long, leverage) => pickLevel({ markets: week.markets, long, price: PRICE, liquidation: liquidationAt({ price: PRICE, leverage, long }) });
  assert.equal(pick(true, 5).level, 50_000, "liquidated near 49,286");
  assert.equal(pick(true, 10).level, 56_000, "liquidated near 55,426");
  assert.equal(pick(false, 10).level, 66_000, "liquidated near 67,374");
  // 2x is liquidated near 30,865, far past every level: the furthest one that can be bought.
  assert.equal(pick(true, 2).level, 48_000);
  // 76,000 and 74,000 are at 2c or less, which the bets route won't sell.
  assert.equal(pick(false, 4).level, 72_000);
  // 50x is liquidated near 60,338, with no level between it and the price.
  assert.equal(pick(true, 50), null);
});

test("a level is skipped when it is closed, already behind the price, or too near the liquidation to trust two price sources", () => {
  const liquidation = liquidationAt({ price: PRICE, leverage: 10, long: true });
  const shut = week.markets.map((m) => (m.title === "↓ 56,000" ? { ...m, status: "closed" } : m));
  assert.equal(pickLevel({ markets: shut, long: true, price: PRICE, liquidation }).level, 58_000);
  assert.equal(pickLevel({ markets: week.markets, long: true, price: 55_900, liquidation: 50_000 }).level, 52_000, "56,000 is no longer ahead of the price");
  // 56,000 is only 0.2% inside 55,900: Binance could miss it while Jupiter liquidates.
  assert.equal(pickLevel({ markets: week.markets, long: true, price: PRICE, liquidation: 55_900 }).level, 58_000);
  assert.equal(pickLevel({ markets: null, long: true, price: PRICE, liquidation }), null);
});

test("spans are the day, week and month with time left, soonest first", async () => {
  const { fetchImpl } = jupiter();
  const at = later();
  assert.deepEqual((await listedSpans({ fetchImpl, symbol: "BTC", now: at })).map((s) => [s.span, s.id]), [["day", "1446095"], ["week", "1446094"], ["month", "1292829"]]);
  assert.deepEqual(await listedSpans({ fetchImpl, symbol: "DOGE", now: at }), []);
  // Three hours before the day closes it is no longer offered.
  const late = Date.parse("2026-11-24T02:00:00Z");
  assert.deepEqual((await listedSpans({ fetchImpl, symbol: "BTC", now: late })).map((s) => s.span), ["week", "month"]);
});

test("cover names the level, what a dollar pays with fees in, and offers the week first", async () => {
  const { fetchImpl } = jupiter({ events: { 1446095: priced([["↓ 56,000", 3], ["↓ 58,000", 9]]), 1292829: priced([["↓ 55,000", 25], ["↓ 56,000", 30]]) } });
  const now = later();
  const out = await cover({ fetchImpl, symbol: "BTC", long: true, leverage: 10, price: PRICE, borrowPerHour: 0.000014, now });
  assert.equal(out.status, 200);
  const body = out.body;
  assert.deepEqual([body.kind, body.span, body.event, body.side, body.label, body.level], ["cover", "week", "1446094", 0, "↓ 56,000", 56_000]);
  assert.equal(body.market, week.markets.find((m) => m.title === "↓ 56,000").marketId.slice(5));
  assert.equal(body.price, 0.22);
  assert.equal(body.pays, Math.floor(sharesFor(1, 0.22, polymarketRate(now)) * 10_000) / 10_000);
  assert.equal(body.end, Date.parse("2026-11-30T05:00:00Z") / 1000);
  assert.equal(body.liquidation, 55_425.78, "the price shown is today's, before any borrow fees");
  assert.equal(body.worth, true);
  assert.deepEqual(body.spans.map((s) => [s.span, s.level]), [["day", 56_000], ["week", 56_000], ["month", 56_000]]);
});

test("the month's level allows for a month of borrow fees", async () => {
  const { fetchImpl } = jupiter({ events: { 1292829: priced([["↓ 55,500", 20], ["↓ 56,000", 30]]) } });
  // 0.01% an hour for 188 hours moves the liquidation price from 55,426 to 56,580.
  const out = await cover({ fetchImpl, symbol: "BTC", long: true, leverage: 10, price: PRICE, borrowPerHour: 0.0001, now: later() });
  assert.equal(out.body.spans.find((s) => s.span === "month"), undefined, "neither level is inside it any more");
});

test("cover that costs more than half of what it pays is shown, but not offered first", async () => {
  const { fetchImpl } = jupiter({ events: { 1446095: priced([["↓ 59,000", 22]]) } });
  const out = await cover({ fetchImpl, symbol: "BTC", long: true, leverage: 20, price: PRICE, now: later() });
  // 20x is liquidated near 58,496; the week's 60,000 costs 70c.
  assert.equal(out.body.spans.find((s) => s.span === "week").worth, false);
  assert.deepEqual([out.body.span, out.body.level, out.body.worth], ["day", 59_000, true]);
});

test("cover is refused when no level fits the leverage, and when nothing is listed", async () => {
  const high = await cover({ ...jupiter(), symbol: "BTC", long: true, leverage: 50, price: PRICE, now: later() });
  assert.deepEqual([high.status, high.body.reason], [404, "leverage"]);
  assert.match(high.body.error, /50x/);
  const none = await cover({ ...jupiter({ search: [] }), symbol: "ETH", long: true, leverage: 5, price: 2_000, now: later() });
  assert.deepEqual([none.status, none.body.reason], [404, "unlisted"]);
  assert.equal((await cover({ ...jupiter(), symbol: "BTC", long: true, leverage: 1, price: PRICE })).body.reason, "invalid");
});
