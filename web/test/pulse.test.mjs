import assert from "node:assert/strict";
import test from "node:test";

import { betPosts, compose, kolPosts, newsPost, perpPosts, tokenPost } from "../api/_pulse.mjs";

const fill = (at, cost, side = "Under", buy = true, extra = {}) => ({
  eventType: "order_filled", isBuy: buy, timestamp: at, eventId: "POLY-77", totalCostUsd: String(cost * 1e6), avgFillPriceUsd: "540000",
  eventMetadata: { title: "Tarleton State Texans vs. USC Trojans", imageUrl: "https://img.example/a b.png" }, marketMetadata: { title: side }, ...extra,
});

test("a bettor's fills on one side within two hours are one bet, and payouts on one event one win", () => {
  const posts = betPosts("Owner1", [
    fill(10_000, 1917.76), fill(10_060, 489.29), fill(10_120, 39.4), fill(10_200, 100, "Over"),
    { eventType: "payout_claimed", timestamp: 20_000, eventId: "POLY-77", payoutAmountUsd: "5588970000", realizedPnl: "2509261351", eventMetadata: { title: "Tarleton State Texans vs. USC Trojans" }, marketMetadata: { title: "Under" } },
    { eventType: "payout_claimed", timestamp: 20_060, eventId: "POLY-77", payoutAmountUsd: "1593360000", realizedPnl: "806843785", eventMetadata: { title: "Tarleton State Texans vs. USC Trojans" }, marketMetadata: { title: "Under" } },
    { eventType: "order_created", timestamp: 9_000, eventId: "POLY-77", eventMetadata: { title: "x" } },
  ], { record: "47/74 won" });
  const bet = posts.find((p) => p.kind === "bet" && p.side === "Under");
  assert.deepEqual([bet.amount, bet.price, bet.event, bet.record, bet.image], [2446.45, 0.54, "77", "47/74 won", "https://img.example/a%20b.png"]);
  assert.deepEqual([bet.marketId, bet.yes], [null, true], "the fixture rows carry no market id");
  const [named] = betPosts("Owner1", [fill(10_000, 50, "Over", true, { marketId: "POLY-555-1", isYes: true })]);
  assert.deepEqual([named.marketId, named.yes], ["POLY-555-1", true]);
  assert.equal(posts.filter((p) => p.kind === "bet").length, 2, "Over is its own bet");
  const win = posts.find((p) => p.kind === "win");
  assert.deepEqual([win.amount, win.pnl], [7182.33, 3316.1]);
  assert.equal(posts.length, 3, "an order that was only created is not a post");
});

test("a sale is a cash-out with its profit", () => {
  const [post] = betPosts("Owner1", [fill(5_000, 1093.11, "Tomas Machac", false, { realizedPnl: "231590000" })]);
  assert.deepEqual([post.kind, post.amount, post.pnl, post.price], ["cashout", 1093.11, 231.59, null]);
});

test("a perp trader's trades are openings and closes, with a close's profit added up", () => {
  const posts = perpPosts("Trader1", [
    { market: "BTC", side: "short", action: "Decrease", size: 4_000_000, price: 59_818, pnl: 90_000, at: 30_000 },
    { market: "BTC", side: "short", action: "Decrease", size: 518_758.83, price: 59_818, pnl: 6_802.33, at: 30_005 },
    { market: "BTC", side: "short", action: "Increase", size: 4_518_758.83, price: 61_128, pnl: 0, at: 1_000 },
    { market: "", side: "long", action: "Increase", size: 10, at: 5 },
  ], { record: "+$129,287 this week" });
  assert.deepEqual(posts.map((p) => [p.kind, p.size, p.pnl]), [["close", 4_518_759, 96_802.33], ["open", 4_518_759, null]]);
  assert.equal(posts[0].record, "+$129,287 this week");
});

test("a token buy and a headline become posts, and broken ones don't", () => {
  const buy = tokenPost({ id: "1", wallet: "0x8e0f", symbol: "AISPARK", name: "AISPARK", usd: 2318.6, time: 1_795_447_271_657, chainIndex: "56", chainName: "BNB Chain", token: "0xe8ed", winRate: 37.75, side: "buy" });
  assert.deepEqual([buy.kind, buy.amount, buy.at, buy.record], ["buy", 2319, 1_795_447_271, "38% win"]);
  assert.equal(tokenPost({ wallet: "0x1", symbol: "X", usd: 0 }), null);
  assert.equal(newsPost({ title: "BTC slides", url: "https://n.example/1", publishedAt: 1_000_000, source: "Decrypt" }).at, 1_000);
  assert.equal(newsPost({ title: "No link" }), null);
});

test("the feed is the last three days, newest first, at most four posts a wallet", () => {
  const now = 10 * 86_400 * 1000;
  const at = (hoursAgo) => now / 1000 - hoursAgo * 3_600;
  const bets = Array.from({ length: 6 }, (_, i) => ({ id: `b${i}`, kind: "bet", owner: "busy", at: at(i + 1) }));
  const old = { id: "old", kind: "bet", owner: "x", at: at(80) };
  const news = { id: "n", kind: "news", at: at(0.5) };
  const posts = compose({ bets: [...bets, old], news: [news], now });
  assert.deepEqual(posts.map((p) => p.id), ["n", "b0", "b1", "b2", "b3"]);
});

test("a known trader's memecoin fills are one post, named by the token they bought or sold", () => {
  const token = { address: "Mint111111111111111111111111111111111111111", symbol: "BONKX", name: "Bonk X", image: "https://img.example/b.png" };
  const sol = { address: "So11111111111111111111111111111111111111112", symbol: "SOL" };
  const fill = (tx, type, volume, time) => ({ tx, type, volume, time, wallet: "KolWallet1", meta: type === "buy" ? { from: sol, to: token } : { from: token, to: sol }, identity: { name: "Nach", twitter: "@NachSOL" } });
  const posts = kolPosts([fill("a", "buy", 1000, 1_000_000), fill("b", "buy", 517.8, 1_060_000), fill("c", "sell", 2000, 2_000_000), { tx: "d", type: "buy", volume: 5, time: 1, wallet: "x", meta: { from: token, to: sol } }]);
  assert.deepEqual(posts.map((p) => [p.kind, p.amount, p.symbol, p.chainIndex, p.record]), [["buy", 1518, "BONKX", "501", "@NachSOL"], ["sell", 2000, "BONKX", "501", "@NachSOL"]]);
});
