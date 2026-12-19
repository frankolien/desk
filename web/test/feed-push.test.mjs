import assert from "node:assert/strict";
import { test } from "node:test";

import { memoryStore } from "../api/_store.mjs";
import { KEYS } from "../api/_follows.mjs";
import {
  BIG_TRADE_USD, FEED_DAILY_CAP, FEED_EVERY_MS, FEED_GAP_MS, feedDeliveries, feedPayload, isQuiet, localClock, pickPost, validTimeZone,
} from "../api/_feed-push.mjs";
import { parseSubscription } from "../api/alerts.mjs";

const ME = "0x95d2602d30da1179fd13274839e60345857ca648";
const FRIEND = "0x03508bb71268bba25ecacc8f620e01866650532c";
const MY_SOL = "5Lz6uQmkd9fz1dFzQqzpGKfqRkJpwoPVgQZT2Hn3888Q";
const WHALE = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
// 09:00 in London on 2 December (GMT).
const MORNING = Date.UTC(2026, 11, 2, 9);
const HOUR = 3_600_000;
const s = (ms) => Math.floor(ms / 1000);

const buy = (owner, amount, at, extra = {}) => ({ id: `token:${owner}:${amount}:${at}`, kind: "buy", owner, at: s(at), amount, symbol: "SOL", chainIndex: "501", token: "So1", ...extra });

const record = (overrides = {}) => ({ token: "cd".repeat(32), feed: true, tz: "Europe/London", traders: [], copying: [], wallets: [], account: ME, solana: MY_SOL, ...overrides });

test("time zones are checked, and quiet hours run from 23:00 to 08:00 local time", () => {
  assert.equal(validTimeZone("Africa/Lagos"), "Africa/Lagos");
  assert.equal(validTimeZone("Not/AZone"), null);
  assert.equal(validTimeZone(42), null);
  assert.equal(parseSubscription({ install: "ab".repeat(32), token: "cd".repeat(32), traders: [], tz: "Asia/Tokyo", feedAlerts: true }).record.tz, "Asia/Tokyo");
  assert.deepEqual(localClock("Africa/Lagos", MORNING), { hour: 10, day: "2026-12-02" });
  assert.deepEqual(localClock("America/New_York", MORNING), { hour: 4, day: "2026-12-02" });
  assert.deepEqual([22, 23, 0, 7, 8].map(isQuiet), [false, true, true, true, false]);
});

test("someone followed comes first, else the biggest fresh trade; small strangers never", () => {
  const sent = new Set();
  const self = new Set([ME, MY_SOL]);
  const posts = [buy(WHALE, 25_000, MORNING - 10 * 60_000), buy(FRIEND, 40, MORNING - 30 * 60_000), buy(WHALE, 900, MORNING)];
  assert.equal(pickPost(posts, { self, following: new Set([FRIEND]), sent, now: MORNING }).post.owner, FRIEND);
  const big = pickPost(posts, { self, following: new Set(), sent, now: MORNING });
  assert.deepEqual([big.post.amount, big.followed], [25_000, false]);
  assert.equal(pickPost([buy(WHALE, BIG_TRADE_USD - 1, MORNING)], { self, following: new Set(), sent, now: MORNING }), null);
  assert.equal(pickPost([buy(FRIEND, 40, MORNING - 4 * HOUR)], { self, following: new Set([FRIEND]), sent, now: MORNING }), null, "older than three hours");
  assert.equal(pickPost([{ id: "news:x", kind: "news", at: s(MORNING), title: "BTC" }], { self, following: new Set(), sent, now: MORNING }), null);
  assert.equal(pickPost([], { self, following: new Set(), sent, now: MORNING }), null, "nothing on the feed, nothing invented");
});

test("the person's own trades are skipped, by their Desk wallet or their Solana address", () => {
  const following = new Set([ME.toUpperCase(), MY_SOL]);
  const own = [buy(ME, 5_000, MORNING), buy(MY_SOL, 50_000, MORNING), { ...buy(ME.toUpperCase().replace("0X", "0x"), 9_000, MORNING), shared: true }];
  assert.equal(pickPost(own, { self: new Set([ME, MY_SOL]), following, sent: new Set(), now: MORNING }), null);
});

test("the push reads like the feed: who, what and how much", () => {
  const bought = feedPayload(buy(FRIEND, 40, MORNING), "dapper", { followed: true });
  assert.equal(bought.aps.alert.title, "dapper bought $40 of SOL");
  assert.equal(bought.aps.alert.body, "Tap to see the trade.");
  assert.deepEqual([bought.desk.type, bought.desk.owner, bought.desk.kind], ["feed", FRIEND, "buy"]);
  const opened = feedPayload({ id: "perp:x", kind: "open", owner: WHALE, at: s(MORNING), market: "SOL", side: "short", size: 24_000, record: "+$12,300 this week" }, "A top trader", { followed: false });
  assert.equal(opened.aps.alert.title, "A top trader opened a $24,000 SOL short");
  assert.equal(opened.aps.alert.body, "+$12,300 this week\nTap to see the trade.");
  const bet = feedPayload({ id: "bet:x", kind: "bet", owner: WHALE, at: s(MORNING), amount: 2_500_000, side: "Yes", subject: "Will BTC close above $100k?" }, "kingpin", { followed: false });
  assert.equal(bet.aps.alert.title, "kingpin bet $2.5M on “Yes”");
  assert.equal(bet.aps.alert.body, "Will BTC close above $100k?\nTap to see the trade.");
});

test("two a day at most, four hours apart, none at night, the feed looked at every ten minutes", async () => {
  const store = memoryStore();
  const subscribers = [{ id: "phone", record: record() }];
  const fresh = (now) => [buy(WHALE, 30_000 + now % 1000, now - 60_000)];
  const run = (now) => feedDeliveries({ store, subscribers, posts: async () => fresh(now), now });

  assert.equal((await run(MORNING)).deliveries.length, 1);
  assert.equal((await run(MORNING + 5 * 60_000)).deliveries.length, 0, "the feed was looked at five minutes ago");
  assert.equal((await run(MORNING + FEED_EVERY_MS + 1)).deliveries.length, 0, "four hours between pushes");
  assert.equal((await run(MORNING + FEED_GAP_MS + 1)).deliveries.length, 1);
  assert.equal((await run(MORNING + 2 * FEED_GAP_MS + 2)).deliveries.length, 0, `capped at ${FEED_DAILY_CAP} a day`);
  assert.equal((await run(Date.UTC(2026, 11, 2, 23, 30))).deliveries.length, 0, "23:30 in London is quiet");
  assert.equal((await run(Date.UTC(2026, 11, 3, 7, 50))).deliveries.length, 0, "07:50 still quiet");
  assert.equal((await run(Date.UTC(2026, 11, 3, 8, 5))).deliveries.length, 1, "a new local day, out of quiet hours");
});

test("only phones that asked, with a time zone, and never the same post twice", async () => {
  const store = memoryStore();
  const post = buy(WHALE, 30_000, MORNING - 60_000);
  const subscribers = [
    { id: "on", record: record() }, { id: "off", record: record({ feed: false }) }, { id: "no-zone", record: record({ tz: null }) },
  ];
  const first = await feedDeliveries({ store, subscribers, posts: async () => [post], now: MORNING });
  assert.deepEqual(first.deliveries.map((d) => d.id), ["on"]);
  const later = MORNING + FEED_GAP_MS + 1;
  assert.equal((await feedDeliveries({ store, subscribers, posts: async () => [post], now: later })).deliveries.length, 0);
});

test("follows come from the social graph and tracked wallets; names never fall back to an address", async () => {
  const store = memoryStore();
  await store.zadd(KEYS.following(ME), 1, FRIEND);
  await store.set(`id2:${WHALE}`, JSON.stringify({ address: WHALE, name: "kingpin.sol" }));
  const posts = [buy(WHALE, 50_000, MORNING - 60_000), buy(FRIEND, 40, MORNING - 120_000, { id: "desk:x", shared: true, name: "dapper" })];
  const friend = await feedDeliveries({ store, subscribers: [{ id: "a", record: record() }], posts: async () => posts, now: MORNING });
  assert.equal(friend.deliveries[0].payload.aps.alert.title, "dapper bought $40 of SOL");

  const tracked = record({ account: null, wallets: [{ address: WHALE, name: null, minUsd: 0 }] });
  const named = await feedDeliveries({ store, subscribers: [{ id: "b", record: tracked }], posts: async () => posts, now: MORNING + FEED_EVERY_MS });
  assert.equal(named.deliveries[0].payload.aps.alert.title, "kingpin.sol bought $50,000 of SOL");

  const stranger = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const anon = await feedDeliveries({ store, subscribers: [{ id: "c", record: record() }], posts: async () => [buy(stranger, 9_000, MORNING)], now: MORNING + 2 * FEED_EVERY_MS });
  assert.equal(anon.deliveries[0].payload.aps.alert.title, "A top trader bought $9,000 of SOL");
});
