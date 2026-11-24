import assert from "node:assert/strict";
import test from "node:test";

// A page's sockets and requests, stood in for: every socket made is kept to be driven by hand.
class FakeSocket {
  static all = [];
  static OPEN = 1;
  constructor(url) { this.url = url; this.readyState = 1; this.sent = []; this.handlers = {}; FakeSocket.all.push(this); }
  addEventListener(type, run) { (this.handlers[type] ??= []).push(run); }
  send(text) { this.sent.push(text); }
  emit(type, event = {}) { for (const run of this.handlers[type] ?? []) run(event); }
  say(frame) { this.emit("message", { data: JSON.stringify(frame) }); }
  close() { if (this.readyState === 3) return; this.readyState = 3; this.emit("close"); }
}
globalThis.WebSocket = FakeSocket;
const asked = [];
let candles = [];
globalThis.fetch = async (url, init) => { asked.push(JSON.parse(init.body)); return { ok: true, json: async () => candles }; };

const { alignSpot, spotApproximate, spotPoints, spotPrice, spotTick, spotTooClose, watchSpot } = await import("../public/app/spot.js");

const chainlink = () => FakeSocket.all.filter((s) => s.url.includes("polymarket")).at(-1);
const hyperliquid = () => FakeSocket.all.filter((s) => s.url.includes("hyperliquid")).at(-1);
const tick = (socket, seconds, value) => socket.say({ topic: "crypto_prices_chainlink", payload: { symbol: "btc/usd", timestamp: seconds * 1000, value } });
const quote = (socket, seconds, bid, ask) => socket.say({ channel: "bbo", data: { coin: "BTC", time: seconds * 1000, bbo: [{ px: String(bid) }, { px: String(ask) }] } });
const settle = () => new Promise((done) => setTimeout(done, 5));

const NOW = Math.floor(Date.now() / 1000);
const START = NOW - 120, BEAT = 60_000;

test("the price is Chainlink's while it speaks, and the fallback's, lined up, when it goes quiet", async (t) => {
  let heard = 0;
  const stop = watchSpot("BTC", () => { heard += 1; });
  t.after(stop);

  // Chainlink speaks: its price is the price, exactly.
  chainlink().emit("open");
  assert.match(chainlink().sent[0], /crypto_prices_chainlink.*btc\/usd/);
  tick(chainlink(), NOW - 2, 60_010);
  assert.deepEqual([spotPrice("BTC"), spotApproximate("BTC"), heard], [60_010, false, 1]);
  spotTick(performance.now() + 19_000);
  assert.equal(spotApproximate("BTC"), false, "nineteen quiet seconds is still a pause");
  assert.equal(hyperliquid(), undefined);

  // Twenty quiet seconds: Hyperliquid's quotes stand in, and nothing is shown until the gap
  // between the two prices has been measured.
  candles = [{ t: (NOW - 600) * 1000, o: "60050", c: "60052" }];
  spotTick(performance.now() + 21_000);
  assert.equal(spotApproximate("BTC"), true);
  hyperliquid().emit("open");
  assert.deepEqual(JSON.parse(hyperliquid().sent[0]), { method: "subscribe", subscription: { type: "bbo", coin: "BTC" } });
  assert.deepEqual(spotPoints("BTC"), [], "Chainlink's own points are not mixed with what stands in for them");
  quote(hyperliquid(), NOW, 60_059, 60_061);
  assert.equal(spotPrice("BTC"), null);

  // The round's price to beat is Chainlink's average over the minute before it started, so
  // Hyperliquid's average over that minute, less it, is the gap: 60,048 - 60,000.
  candles = [{ t: (START - 60) * 1000, o: "60046", c: "60050" }];
  await alignSpot("BTC", BEAT, START);
  assert.equal(asked.at(-1).req.startTime, (START - 60) * 1000);
  assert.equal(spotPrice("BTC"), 60_060 - 48);
  quote(hyperliquid(), NOW + 1, 60_069, 60_071);
  quote(hyperliquid(), NOW + 1.4, 60_071, 60_073);
  assert.equal(spotPrice("BTC"), 60_072 - 48, "one point a second, the latest quote in it");
  assert.equal(spotPoints("BTC").at(-1).t, NOW + 1.4);

  // Within three basis points of the line ($18 here) the approximate price doesn't say which
  // side it is on.
  assert.equal(spotTooClose("BTC", 12, BEAT), true);
  assert.equal(spotTooClose("BTC", -24, BEAT), false);

  // Asked again for the same round, the gap isn't measured twice.
  const before = asked.length;
  await alignSpot("BTC", BEAT, START);
  assert.equal(asked.length, before);

  // Chainlink speaks again: the price is exact again and the fallback is let go.
  const standIn = hyperliquid();
  tick(chainlink(), NOW + 3, 60_031);
  assert.deepEqual([spotPrice("BTC"), spotApproximate("BTC"), standIn.readyState], [60_031, false, 3]);
  assert.equal(spotTooClose("BTC", 1, BEAT), false, "the exact price calls every round");
  await settle();
});

test("a stream that never speaks falls back after eight seconds, and is tried again each minute", async (t) => {
  const stop = watchSpot("ETH", () => {});
  t.after(stop);
  const first = chainlink();
  spotTick(performance.now() + 7_000);
  assert.equal(spotApproximate("ETH"), false);
  spotTick(performance.now() + 9_000);
  assert.equal(spotApproximate("ETH"), true);
  // The quiet socket closes; a minute later a new one is opened to try Chainlink again.
  first.close();
  spotTick(performance.now() + 30_000);
  assert.equal(chainlink(), first, "not before a minute has passed");
  spotTick(performance.now() + 75_000);
  assert.notEqual(chainlink(), first);
  await settle();
});

test("asking for the approximate price shows it at once", async (t) => {
  const stop = watchSpot("SOL", () => {}, { approximate: true });
  t.after(stop);
  assert.equal(spotApproximate("SOL"), true);
  assert.match(hyperliquid().url, /hyperliquid/);
  await settle();
});
