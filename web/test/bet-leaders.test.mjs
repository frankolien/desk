import assert from "node:assert/strict";
import test from "node:test";

import { MIN_BETS, kindOf, leaderOf, leaders, recentOf, trader } from "../api/_bet-leaders.mjs";

const OWNER = (n) => `${"Dd9BM9vicANDE1yWCWFGhPfr9zLBNJfrBdrv3Wc4a".slice(0, 41)}${String(n).padStart(3, "1")}`.replace(/0/g, "1");
const ranked = (n, pnl, bets, wins) => ({ ownerPubkey: OWNER(n), realizedPnlUsd: String(pnl * 1e6), totalVolumeUsd: String(pnl * 4e6), predictionsCount: bets, correctPredictions: wins, winRatePct: "0" });
const row = (event, title, tags, side, at, type = "order_filled") => ({ eventType: type, eventId: event, timestamp: at, isBuy: true, eventMetadata: { title, tags }, marketMetadata: { title: side } });
const HISTORY = [
  row("POLY-3", "Bitcoin Up or Down - November 16, 12:20AM-12:25AM ET", ["crypto", "5m"], "Down", 300),
  row("POLY-3", "Bitcoin Up or Down - November 16, 12:20AM-12:25AM ET", ["crypto", "5m"], "Down", 299, "order_created"),
  row("POLY-2", "Ethereum Up or Down - November 16, 12:15AM-12:20AM ET", ["crypto", "5m"], "Up", 200),
  row("POLY-1", "Spurs vs. Kings", ["sports", "nba"], "Spurs", 100),
];

const jupiter = ({ board = [], history = HISTORY, profile = null } = {}) => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    const reply = (json) => ({ ok: json != null, status: json != null ? 200 : 404, json: async () => json });
    if (String(url).includes("/leaderboards")) return reply(board && { data: board });
    if (String(url).includes("/history")) return reply(history && { data: history, pagination: { hasNext: false } });
    if (String(url).includes("/profiles/")) return reply(profile);
    return reply(null);
  };
  return { fetchImpl, asked };
};

test("a ranking row becomes dollars, bets and a win rate worked out from the counts", () => {
  assert.deepEqual(leaderOf({ ownerPubkey: "abc", realizedPnlUsd: "77609182079", totalVolumeUsd: "61201646610", predictionsCount: 414, correctPredictions: 282, winRatePct: "68.12" }),
    { owner: "abc", pnl: 77_609.18, volume: 61_201.65, bets: 414, wins: 282, winRate: 68.1 });
  assert.equal(leaderOf({ ownerPubkey: "abc", predictionsCount: "0" }).winRate, 0);
});

test("a bet's kind is Up or Down by its title, else its category tag", () => {
  assert.equal(kindOf({ title: "Bitcoin Up or Down - November 16, 12:20AM-12:25AM ET", tags: ["crypto", "5m"] }), "updown");
  assert.equal(kindOf({ title: "What price will Bitcoin hit on November 23?", tags: ["crypto"] }), "crypto");
  assert.equal(kindOf({ title: "Spurs vs. Kings", tags: ["NBA", "Sports"] }), "sports");
  assert.equal(kindOf({ title: "Who wins?", tags: ["mentions"] }), "other");
  assert.equal(kindOf(null), "other");
});

test("what a trader mostly bets on is counted by event, newest first", () => {
  const read = recentOf(HISTORY);
  assert.equal(read.focus, "updown");
  assert.equal(read.share, 0.67, "two of three events; the second row of one event is not a second bet");
  assert.deepEqual(read.recent.map((bet) => [bet.side, bet.kind]), [["Down", "updown"], ["Up", "updown"], ["Spurs", "sports"]]);
  assert.deepEqual(recentOf(null), { focus: null, share: 0, recent: [] });
});

test("leaders are the profitable ones with a real number of bets, in Jupiter's order", async () => {
  const board = [ranked(1, 44_325, 3, 3), ranked(2, 12_610, 70, 34), ranked(3, -50, 200, 90), ranked(4, 3_988, MIN_BETS, 2), ranked(5, 900, MIN_BETS - 1, 9)];
  const { fetchImpl, asked } = jupiter({ board });
  const out = await leaders({ fetchImpl });
  assert.deepEqual(out.traders.map((t) => [t.owner, t.pnl, t.bets]), [[OWNER(2), 12_610, 70], [OWNER(4), 3_988, MIN_BETS]], "three bets, a loss and nine bets are left out");
  assert.deepEqual([out.period, out.minimum], ["monthly", MIN_BETS]);
  assert.deepEqual([out.traders[0].focus, out.traders[0].last.side], ["updown", "Down"]);
  assert.match(asked[0], /period=monthly&metric=pnl&limit=100/);
  assert.equal(asked.filter((url) => url.includes("/history")).length, 2, "only the listed are read");
});

test("a trader whose history can't be read is still listed, and a failed ranking throws", async () => {
  const out = await leaders(jupiter({ board: [ranked(2, 500, 40, 20)], history: null }));
  assert.deepEqual([out.traders[0].pnl, out.traders[0].focus, out.traders[0].last], [500, null, null]);
  await assert.rejects(leaders(jupiter({ board: null })));
});

test("one trader is their all-time record with their latest bets", async () => {
  const profile = { ownerPubkey: OWNER(7), realizedPnlUsd: "30014020000", totalVolumeUsd: "53128160000", predictionsCount: "14", correctPredictions: "11" };
  const out = await trader({ ...jupiter({ profile }), owner: OWNER(7) });
  assert.deepEqual([out.pnl, out.bets, out.wins, out.winRate, out.focus, out.recent.length], [30_014.02, 14, 11, 78.6, "updown", 3]);
  assert.equal(await trader({ ...jupiter(), owner: OWNER(7) }), null);
});
