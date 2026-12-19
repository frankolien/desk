import assert from "node:assert/strict";
import { test } from "node:test";

import { displayPrice, eventOf, handlePredictions, history, listEvents, outcomeOf, settledSide, soonest, upDown } from "../api/_predictions.mjs";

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

test("live and soon: games being played first, then what ends soonest, no price windows or far-off events", async () => {
  const now = Date.parse("2026-11-18T20:00:00Z");
  const rows = [
    event({ id: "far", endDate: "2027-05-30T00:00:00Z" }),
    event({ id: "tonight", endDate: "2026-11-19T01:00:00Z" }),
    event({ id: "window", slug: "btc-updown-5m-1795032600", endDate: "2026-11-18T20:05:00Z" }),
    event({ id: "quiet-live", live: true, volume24hr: 50_000, endDate: "2026-11-18T19:00:00Z" }),
    event({ id: "busy-live", live: true, volume24hr: 900_000, endDate: "2026-11-18T19:30:00Z" }),
    event({ id: "over", live: true, ended: true, endDate: "2026-11-18T17:00:00Z" }),
    event({ id: "next", endDate: "2026-11-18T21:00:00Z" }),
    event({ id: "past", endDate: "2026-11-01T00:00:00Z" }),
  ];
  assert.deepEqual(soonest(rows, now).map((e) => e.id), ["busy-live", "quiet-live", "next", "tonight"]);
  assert.equal(soonest(rows, now)[0].live, true);

  const asked = [];
  const fetchImpl = async (url, init) => { asked.push({ url: new URL(url), init }); return new Response(JSON.stringify(rows)); };
  const out = await listEvents({ fetchImpl, category: "soon", limit: 3, now });
  assert.equal(out.category, "soon");
  assert.equal(asked[0].url.searchParams.get("order"), "volume24hr");
  assert.equal(asked[0].url.searchParams.get("tag_slug"), null);
  assert.equal(asked[0].init.headers["accept-encoding"], "gzip", "Gamma serves big pages gzipped only");
  assert.deepEqual(out.events.map((e) => e.id), ["busy-live", "quiet-live", "next"]);
});

test("history takes four tokens at most and only numbers, and keeps points inside the range", async () => {
  const now = 1_800_000_000_000;
  const asked = [];
  const fetchImpl = async (url) => { asked.push(url); return new Response(JSON.stringify({ data: [{ timestamp: now / 1000 - 90_000, price: 0.2 }, { timestamp: now / 1000 - 60, price: 0.25 }] })); };
  const out = await history({ fetchImpl, tokens: "1,2,3,4,5,abc,1", range: "1D", now });
  assert.equal(asked.length, 4);
  assert.match(String(asked[0]), /^https:\/\/data-api\.polymarket\.com\/v2\/prices-history\?tokenId=1&interval=1d&bucketSeconds=900$/);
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

test("an up/down window reads its market, the price to beat and how earlier windows settled", async () => {
  const now = Date.UTC(2026, 10, 15, 15, 2, 10);
  const start = Date.UTC(2026, 10, 15, 15, 0, 0) / 1000;
  const updown = (s, over = {}) => ({
    id: String(s), slug: `btc-updown-5m-${s}`, title: "Bitcoin Up or Down", description: "Resolves Up if…",
    markets: [market({ outcomes: '["Up", "Down"]', outcomePrices: '["0.5", "0.5"]', bestBid: 0.37, bestAsk: 0.38, ...over })],
  });
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.includes("crypto-price")) return { ok: true, json: async () => ({ openPrice: 64728.15 }) };
    if (url.includes("/book?token_id=111")) return { ok: true, json: async () => ({ asks: [{ price: "0.99" }, { price: "0.97" }], bids: [{ price: "0.91" }] }) };
    if (url.includes("/book?token_id=222")) return { ok: true, json: async () => ({ asks: [{ price: "0.99" }], bids: [{ price: "0.02" }] }) };
    if (url.includes("/last-trade-price?token_id=222")) return { ok: true, json: async () => ({ price: "0.06" }) };
    if (url.includes("/last-trade-price")) return { ok: false, status: 404, json: async () => ({}) };
    return { ok: true, json: async () => [
      updown(start),
      updown(start - 300, { closed: true, outcomePrices: '["1", "0"]' }),
      updown(start - 600, { closed: true, outcomePrices: '["0", "1"]' }),
      updown(start - 900, { closed: false }),
    ] };
  };
  const round = await upDown({ fetchImpl, coin: "btc", window: "5m", now });
  assert.equal(round.start, start);
  assert.equal(round.end, start + 300);
  assert.equal(round.priceToBeat, 64728.15);
  assert.equal(typeof round.market, "string", "the market a bet names");
  assert.deepEqual([round.up.label, round.up.price, round.down.label, round.down.price], ["Up", 0.94, "Down", 0.06], "the book's middle; the last trade when the spread is wide");
  assert.deepEqual(round.past, ["down", "up"], "oldest first; one still settling is left out");
  assert.ok(seen[0].includes(`slug=btc-updown-5m-${start}`) && seen[0].includes(`slug=btc-updown-5m-${start - 1800}`));
  assert.ok(seen[1].includes("variant=fiveminute") && seen[1].includes("eventStartTime=2026-11-15T15%3A00%3A00Z"));
  assert.equal(await upDown({ fetchImpl, coin: "doge", window: "5m", now }), null);
  assert.equal(await upDown({ fetchImpl, coin: "btc", window: "1h", now }), null);
});

test("a window counts as settled only once it's closed and paid out to one side", () => {
  assert.equal(settledSide({ closed: true, outcomePrices: '["1", "0"]' }), "up");
  assert.equal(settledSide({ closed: true, outcomePrices: '["0", "1"]' }), "down");
  assert.equal(settledSide({ closed: false, outcomePrices: '["1", "0"]' }), null);
  assert.equal(settledSide({ closed: true, outcomePrices: '["0.5", "0.5"]' }), null);
});

test("without a price to beat the window is still served", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("crypto-price")) return { ok: false, status: 403, json: async () => ({}) };
    const s = Math.floor(Date.now() / 1000 / 900) * 900;
    return { ok: true, json: async () => [{ id: "9", slug: `eth-updown-15m-${s}`, title: "Ethereum Up or Down", markets: [market({ outcomes: '["Up", "Down"]' })] }] };
  };
  const round = await upDown({ fetchImpl, coin: "eth", window: "15m" });
  assert.equal(round.priceToBeat, null);
  assert.equal(round.symbol, "ETH");
});

test("a side's price is the book's middle while the spread is tight, else the last trade", () => {
  const book = (bids, asks) => ({ bids: bids.map((price) => ({ price: String(price) })), asks: asks.map((price) => ({ price: String(price) })) });
  assert.equal(displayPrice(book([0.48, 0.47], [0.5, 0.52]), 0.4), 0.49);
  assert.equal(displayPrice(book([0.01], [0.99]), 0.03), 0.03, "a thin book near the end");
  assert.equal(displayPrice(book([], [0.99]), null), null);
  assert.equal(displayPrice(null, 0.7), 0.7);
});

test("past odds: sides priced like this one, by time left, and nothing where history is thin", async () => {
  const { pastOdds } = await import("../api/_predictions.mjs");
  const even = pastOdds("15m", 0.52, 800);
  assert.ok(even.of > 1000 && even.rate > 0.45 && even.rate < 0.6, JSON.stringify(even));
  const late = pastOdds("5m", 0.96, 30);
  assert.ok(late.rate > 0.9, JSON.stringify(late));
  assert.equal(pastOdds("5m", 0.5, 400), null, "outside the window");
  assert.equal(pastOdds("1h", 0.5, 100), null);
  assert.equal(pastOdds("5m", 1, 100), null);
});
