import assert from "node:assert/strict";
import { test } from "node:test";

import { eventOf, handlePredictions, history, listEvents, outcomeOf } from "../api/_predictions.mjs";

const market = (over = {}) => ({
  id: "1", question: "Will Barcelona win?", groupItemTitle: "Barcelona", outcomes: '["Yes", "No"]', outcomePrices: '["0.235", "0.765"]',
  clobTokenIds: '["111", "222"]', bestBid: 0.23, bestAsk: 0.24, oneDayPriceChange: 0.01, volumeNum: 5_000, active: true, closed: false, ...over,
});
const event = (over = {}) => ({
  id: "77", title: "UEFA Champions League: 2027 Champion", image: "https://polymarket-upload.s3.us-east-2.amazonaws.com/ucl.png",
  volume: 74_500_000, volume24hr: 900_000, endDate: "2027-06-20T00:00:00Z", negRisk: true, tags: [{ slug: "soccer" }, { slug: "sports" }],
  markets: [market(), market({ id: "2", groupItemTitle: "PSG", outcomePrices: '["0.185", "0.815"]', bestBid: 0.18, bestAsk: 0.19, clobTokenIds: '["333", "444"]' })], ...over,
});

test("an answer costs the ask on each side, so Yes and No add past a dollar", () => {
  const out = outcomeOf(market());
  assert.equal(out.label, "Barcelona");
  assert.deepEqual(out.sides, [{ label: "Yes", price: 0.24, token: "111" }, { label: "No", price: 0.77, token: "222" }]);
  assert.equal(out.chance, 0.235);
  const quiet = outcomeOf(market({ bestBid: null, bestAsk: null }));
  assert.deepEqual(quiet.sides.map((s) => s.price), [0.235, 0.765], "no book: the last prices");
  assert.equal(outcomeOf(market({ clobTokenIds: "[]" })), null);
  assert.deepEqual(outcomeOf(market({ outcomes: '["Bilibili Gaming", "Gen.G"]' })).sides.map((s) => s.label), ["Bilibili Gaming", "Gen.G"]);
});

test("an event lists its open answers, likeliest first, under Desk's category", () => {
  const out = eventOf(event({ markets: [market({ id: "3", groupItemTitle: "Closed", closed: true }), ...event().markets.reverse()] }));
  assert.equal(out.category, "Sports");
  assert.equal(out.count, 2);
  assert.deepEqual(out.outcomes.map((o) => o.label), ["Barcelona", "PSG"]);
  assert.equal(out.endsAt, Date.parse("2027-06-20T00:00:00Z"));
  assert.equal(eventOf(event({ markets: [market({ closed: true })] })), null);
  assert.equal(eventOf(event({ image: "javascript:alert(1)", icon: null })).image, null);
  assert.equal(eventOf(event({ markets: [market()] })).outcomes[0].label, "", "a lone question needs no answer label");
});

test("a match's decided side bets go after the live ones", () => {
  const out = eventOf(event({ negRisk: false, markets: [
    market({ id: "a", groupItemTitle: "Game 1 Winner", outcomePrices: '["1", "0"]', bestBid: null, bestAsk: null, volumeNum: 9_000_000 }),
    market({ id: "b", groupItemTitle: "Match Winner", volumeNum: 4_000_000 }),
  ] }));
  assert.deepEqual(out.outcomes.map((o) => o.label), ["Match Winner", "Game 1 Winner"]);
});

test("a category reads its Polymarket tag, and an unknown one falls back to trending", async () => {
  const asked = [];
  const fetchImpl = async (url) => { asked.push(new URL(url)); return new Response(JSON.stringify([event()])); };
  const culture = await listEvents({ fetchImpl, category: "culture" });
  assert.equal(asked[0].searchParams.get("tag_slug"), "pop-culture");
  assert.equal(asked[0].searchParams.get("closed"), "false");
  assert.equal(culture.events.length, 1);
  assert.equal((await listEvents({ fetchImpl, category: "nonsense" })).category, "trending");
  assert.equal(asked[1].searchParams.get("tag_slug"), null);
});

test("history takes four tokens at most and only numbers, and keeps points inside the range", async () => {
  const now = 1_800_000_000_000;
  const asked = [];
  const fetchImpl = async (url) => { asked.push(url); return new Response(JSON.stringify({ history: [{ t: now / 1000 - 90_000, p: 0.2 }, { t: now / 1000 - 60, p: 0.25 }] })); };
  const out = await history({ fetchImpl, tokens: "1,2,3,4,5,abc,1", range: "1D", now });
  assert.equal(asked.length, 4);
  assert.deepEqual(out.series[0].points, [[now / 1000 - 60, 0.25]]);
  assert.equal((await history({ fetchImpl, tokens: "1", range: "bogus", now })).range, "ALL");
  const down = await history({ fetchImpl: async () => { throw new Error("down"); }, tokens: "1", now });
  assert.deepEqual(down.series, [{ token: "1", points: [] }]);
});

test("the handler serves the three views and says so when Polymarket is down", async () => {
  let status, body;
  const res = { setHeader() {}, status(code) { status = code; return this; }, json(value) { body = value; return this; } };
  const fetchImpl = async (url) => new Response(JSON.stringify(String(url).includes("/events/") ? { ...event(), description: "Resolves to the winner." } : [event()]));
  await handlePredictions({ query: { view: "predictions", category: "sports" } }, res, { fetchImpl });
  assert.equal(status, 200);
  assert.equal(body.events[0].title, "UEFA Champions League: 2027 Champion");
  await handlePredictions({ query: { view: "prediction", id: "77" } }, res, { fetchImpl });
  assert.equal(body.event.rules, "Resolves to the winner.");
  await handlePredictions({ query: { view: "prediction", id: "../x" } }, res, { fetchImpl });
  assert.equal(status, 404);
  await handlePredictions({ query: { view: "predictions" } }, res, { fetchImpl: async () => new Response("no", { status: 500 }) });
  assert.equal(status, 502);
});
