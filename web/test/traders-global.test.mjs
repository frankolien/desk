import assert from "node:assert/strict";
import test from "node:test";

import { chainIndex, chainName, closedJupiter, closedSpot, globalLeaders, hyperliquidCycles, marksOf, mergeLeaders, openSpot, rankHyperliquid, spotFill, statsOf, traderPosition, traderRecord, windowFor } from "../api/_traders-global.mjs";

const DAY = 86_400_000;
const NOW = Date.parse("2026-11-30T12:00:00Z");
const EVM = (n) => `0x${String(n).padStart(40, "0")}`;
const board = (address, week, volume, value, name = null) => ({ ethAddress: address, accountValue: String(value), displayName: name, windowPerformances: [["day", { pnl: "1", vlm: "1" }], ["week", { pnl: String(week), vlm: String(volume) }]] });

test("Hyperliquid's board keeps people who traded, and leaves out vaults and market makers", () => {
  const ranked = rankHyperliquid([
    board(EVM(1), 28_000_000, 0, 13_000_000_000),            // a vault: profit, no trading
    board(EVM(2), 2_100_000, 11_000_000_000, 61_000_000),    // a market maker: 180 times its money
    board(EVM(3), 4_900_000, 712_000_000, 32_000_000, "BobbyBigSize"),
    board(EVM(4), 4_950_000, 33_000_000, 42_000_000),
    board(EVM(5), -80_000, 5_000_000, 1_000_000),
    board("not-an-address", 9_000_000, 5_000_000, 1_000_000),
  ]);
  assert.deepEqual(ranked.map((t) => [t.address, t.name, t.pnl]), [[EVM(4), null, 4_950_000], [EVM(3), "BobbyBigSize", 4_900_000]]);
  assert.deepEqual([ranked[1].source, ranked[1].from, ranked[1].note], ["hyperliquid", "Perps on Hyperliquid", "$712.0M traded"]);
});

test("a wallet on two boards is one trader, and the row says both places", () => {
  const sol = "5PWMTAimR3Gp8jf6zhVaXugA5YrWfZfsCTPqr539uVec";
  const merged = mergeLeaders([
    [{ address: sol, name: "Cupsey", avatar: "https://x/a.png", pnl: 900, source: "kol", from: "Tokens on Solana", note: "@cupsey" }],
    [{ address: sol, name: null, avatar: null, pnl: 250.5, source: "jupiter-perps", from: "Perps on Jupiter", note: "SOL" }, { address: EVM(7).toUpperCase().replace("0X", "0x"), name: null, avatar: null, pnl: 1000, source: "hyperliquid", from: "Perps on Hyperliquid", note: "$1M traded" }],
  ]);
  assert.deepEqual(merged.map((t) => [t.address, t.pnl]), [[sol, 1150.5], [EVM(7), 1000]]);
  assert.deepEqual([merged[0].name, merged[0].from, merged[0].note, merged[0].sources], ["Cupsey", "Tokens on Solana and perps on Jupiter", null, ["kol", "jupiter-perps"]]);
});

test("a board that can't be read leaves the others standing, and says which", async () => {
  const fetchImpl = async (url) => {
    const reply = (json) => ({ ok: true, status: 200, json: async () => json });
    if (String(url).includes("stats-data.hyperliquid")) return reply({ leaderboardRows: [board(EVM(3), 5_000, 400_000, 90_000)] });
    return { ok: false, status: 503, json: async () => ({}) };
  };
  const out = await globalLeaders({ fetchImpl, store: null, now: NOW });
  assert.deepEqual(out.traders.map((t) => [t.address, t.pnl]), [[EVM(3), 5_000]]);
  assert.deepEqual(out.sources.filter((s) => s.ok).map((s) => s.id), ["hyperliquid"]);
  assert.equal(out.period, "7d");
});

test("a trader's row and page give one figure for the week", async () => {
  // The board says 5.4M for an account whose own last seven days made 1.8M.
  const portfolio = (week) => [["perpWeek", { pnlHistory: [[NOW - 7 * DAY, "0"], [NOW, String(week)]], vlm: "0" }]];
  const own = { [EVM(4)]: 1_785_727.96, [EVM(3)]: 4_900_000 };
  const fetchImpl = async (url, init = {}) => {
    if (url.includes("stats-data.hyperliquid")) return { ok: true, json: async () => ({ leaderboardRows: [board(EVM(4), 5_418_321, 33_000_000, 42_000_000), board(EVM(3), 4_900_000, 712_000_000, 32_000_000, "BobbyBigSize"), board(EVM(5), 300_000, 9_000_000, 2_000_000)] }) };
    if (url.includes("api.hyperliquid")) {
      const asked = JSON.parse(init.body);
      if (asked.type === "portfolio" && asked.user in own) return { ok: true, json: async () => portfolio(own[asked.user]) };
      if (asked.type === "portfolio") throw new Error("down");
      if (asked.type === "userFills") return { ok: true, json: async () => [] };
      if (asked.type === "clearinghouseState") return { ok: true, json: async () => ({ marginSummary: { accountValue: "1" }, assetPositions: [] }) };
    }
    if (url.includes("mobula")) return { ok: true, json: async () => ({ data: [] }) };
    throw new Error(`unexpected ${url}`);
  };
  const kv = new Map();
  const store = {
    get: async (key) => kv.get(key) ?? null, set: async (key, value) => { kv.set(key, value); return true; }, del: async () => 1,
    hmget: async () => [null], pipeline: async () => [],
  };
  const out = await globalLeaders({ fetchImpl, store, now: NOW, background: () => {} });
  const rows = out.traders.filter((t) => t.source === "hyperliquid").map((t) => [t.address, t.pnl]);
  // Ranked by each account's own week; one that couldn't be asked keeps the board's.
  assert.deepEqual(rows, [[EVM(3), 4_900_000], [EVM(4), 1_785_727.96], [EVM(5), 300_000]]);
  const record = await traderRecord({ fetchImpl, store, address: EVM(4), now: NOW });
  assert.equal(record.stats.pnl7d, 1_785_727.96);
  // A wallet on no board is worked out from its own trades, as before.
  assert.equal((await traderRecord({ fetchImpl, store, address: EVM(8), now: NOW })).stats.pnl7d, 0);
});

test("chains are named as people know them, with Desk's own index", () => {
  assert.deepEqual([chainName("evm:1"), chainName("evm:56"), chainName("solana:solana"), chainName("evm:999", "HyperEVM"), chainName("evm:999")], ["Ethereum", "BNB Chain", "Solana", "HyperEVM", "evm:999"]);
  assert.deepEqual([chainIndex("evm:8453"), chainIndex("solana:solana"), chainIndex("hyperliquid")], ["8453", "501", null]);
});

const token = (symbol = "STONK", chainId = "solana:solana") => ({ address: "6GmAFSYs4gk3FDao5FzzySQpPZaWsa4rUJHacpMpUNgx", chainId, symbol, name: symbol, logo: "https://metadata.mobula.io/a.png", blockchain: "Solana" });
const cycle = (pnl, bought, entry, exit, swaps = 4) => ({ token: token(), cycle: { isOpen: false, entryDate: new Date(entry).toISOString(), exitDate: new Date(exit).toISOString(), volumeBuyUSD: bought, volumeSellUSD: bought + pnl, realizedPnlUSD: pnl, swapCount: swaps } });

test("a closed cycle is a row with what it made, in dollars and against what was paid", () => {
  const row = closedSpot(cycle(56_037.0728, 189_340.2169, NOW - 9 * DAY, NOW - 2 * DAY, 133));
  assert.deepEqual([row.kind, row.venue, row.chainIndex, row.symbol, row.pnl, row.pct, row.bought, row.sold, row.fills], ["spot", "Solana", "501", "STONK", 56_037.07, 29.6, 189_340.22, 245_377.29, 133]);
  assert.deepEqual([row.openedAt, row.closedAt], [NOW - 9 * DAY, NOW - 2 * DAY]);
  assert.equal(closedSpot({ token: token(), cycle: { entryDate: "nonsense" } }), null);
});

test("a holding that was only ever received has a value and no profit", () => {
  const bought = openSpot({ token: token("NVDAX"), amountUSD: 19_069.76, unrealizedPnlUSD: -411.6, buys: 3, sells: 0, volumeBuy: 19_481.36, firstDate: "2026-11-20T00:00:00Z" });
  assert.deepEqual([bought.value, bought.pnl, bought.pct, bought.closedAt], [19_069.76, -411.6, -2.11, null]);
  const sent = openSpot({ token: token("USDC"), amountUSD: 500, unrealizedPnlUSD: 500, buys: 0, sells: 1 });
  assert.deepEqual([sent.value, sent.pnl, sent.pct], [500, null, null]);
  assert.equal(openSpot({ token: token(), amountUSD: 0 }), null);
});

test("a close on Jupiter Perps is a row; an add to a position is not", () => {
  const row = closedJupiter({ market: "BTC", side: "short", action: "Decrease", size: 147_000, pnl: -1_100, at: 1_796_000_000 });
  assert.deepEqual([row.kind, row.venue, row.symbol, row.side, row.pnl, row.pct, row.value, row.closedAt, row.openedAt], ["perp", "Jupiter", "BTC", "short", -1_100, -0.75, 147_000, 1_796_000_000_000, null]);
  assert.equal(closedJupiter({ market: "BTC", side: "long", action: "Increase", size: 10, pnl: 0, at: 1 }), null);
  assert.equal(closedJupiter({ market: "BTC", side: "long", action: "Decrease", size: 10, pnl: null, at: 1 }), null);
});

const fill = (coin, time, side, sz, px, start, pnl = 0, dir = "Open Long", fee = 0) => ({ coin, time, side, sz: String(sz), px: String(px), startPosition: String(start), closedPnl: String(pnl), fee: String(fee), dir, hash: `0x${"ab".repeat(32)}` });

test("Hyperliquid fills become positions: opened from flat, closed back to flat", () => {
  const { closed, open } = hyperliquidCycles([
    fill("BTC", 3_000, "A", 1, 62_000, 2, 2_000, "Close Long", 10),
    fill("BTC", 1_000, "B", 1, 60_000, 0, 0, "Open Long", 10),
    fill("BTC", 2_000, "B", 1, 60_000, 1, 0, "Open Long", 10),
    fill("BTC", 4_000, "A", 1, 63_000, 1, 3_000, "Close Long", 10),
    fill("ETH", 5_000, "A", 10, 1_650, 0, 0, "Open Short", 5),
    fill("@107", 6_000, "B", 5, 30, 0, 0, "Buy"),
  ]);
  assert.equal(closed.length, 1);
  assert.deepEqual([closed[0].coin, closed[0].side, closed[0].openedAt, closed[0].closedAt, closed[0].pnl, closed[0].peak], ["BTC", "long", 1_000, 4_000, 4_960, 124_000]);
  assert.deepEqual(closed[0].fills.map((f) => f.label), ["Opened", "Added", "Reduced", "Closed"]);
  assert.deepEqual([...open.keys()], ["ETH"], "a spot fill is not a perp position");
  assert.deepEqual([open.get("ETH").side, open.get("ETH").openedAt], ["short", 5_000]);
});

test("a position already open before the oldest fill has no opening time, and a flip closes one and opens the next", () => {
  const { closed, open } = hyperliquidCycles([
    fill("SOL", 1_000, "A", 5, 70, 5, 50, "Close Long"),
    fill("HYPE", 2_000, "B", 10, 60, 0),
    fill("HYPE", 3_000, "A", 25, 66, 10, 60, "Long > Short"),
  ]);
  assert.deepEqual(closed.map((c) => [c.coin, c.openedAt, c.closedAt]), [["SOL", null, 1_000], ["HYPE", 2_000, 3_000]]);
  assert.deepEqual([open.get("HYPE").side, open.get("HYPE").openedAt, open.get("HYPE").fills[0].amount], ["short", 3_000, 15]);
});

test("stats count the month's trades, and fall back to the latest fifty when the month is empty", () => {
  const row = (pnl, closedAgo, held = DAY, kind = "spot") => ({ kind, pnl, closedAt: NOW - closedAgo, openedAt: NOW - closedAgo - held });
  const month = statsOf([row(100, DAY), row(-40, 3 * DAY), row(60, 10 * DAY, 3 * DAY), row(500, 80 * DAY)], NOW);
  assert.deepEqual(month, { pnl7d: 60, closed7d: 2, winRate: 66.7, avgHoldMs: Math.round((5 * DAY) / 3), trades: 3, window: "30d" });
  const old = statsOf([row(500, 80 * DAY), row(-1, 90 * DAY)], NOW);
  assert.deepEqual([old.pnl7d, old.winRate, old.trades, old.window], [0, 50, 2, "recent"]);
  assert.deepEqual(statsOf([], NOW), { pnl7d: 0, closed7d: 0, winRate: null, avgHoldMs: null, trades: 0, window: "recent" });
});

test("perps count for the week as the venue counts them, not twice", () => {
  const closed = [{ kind: "perp", pnl: 700, closedAt: NOW - DAY, openedAt: null }, { kind: "spot", pnl: 50, closedAt: NOW - DAY, openedAt: NOW - 2 * DAY }];
  assert.equal(statsOf(closed, NOW).pnl7d, 750);
  assert.equal(statsOf(closed, NOW, { perpWeek: 5_000 }).pnl7d, 5_050);
  assert.equal(statsOf(closed, NOW, { perpWeek: 5_000 }).avgHoldMs, DAY, "a position opened before the record began isn't timed");
  const never = statsOf([], NOW, { perpWeek: 9_000, closes: [40, -10, 25, 5] });
  assert.deepEqual([never.pnl7d, never.winRate, never.trades, never.window, never.avgHoldMs], [9_000, 75, 4, "fills", null], "an account that never goes flat is judged by its closing fills");
  assert.equal(statsOf(closed, NOW, { closes: [-1, -1, -1] }).winRate, 100, "closed positions come first when there are any");
});

test("the chart frames the trade with room either side, at about two hundred points", () => {
  const trade = windowFor("trade", { openedAt: NOW - 8 * DAY, closedAt: NOW - DAY, now: NOW });
  assert.deepEqual([trade.from, trade.to, trade.period], [NOW - 8 * DAY - 2.45 * DAY, NOW, "4h"]);
  assert.equal(windowFor("trade", { openedAt: NOW - 3_600_000, closedAt: null, now: NOW }).period, "1m");
  assert.deepEqual([windowFor("1W", { now: NOW }).period, windowFor("1Y", { now: NOW }).period, windowFor("1D", { now: NOW }).from], ["1h", "1w", NOW - DAY]);
});

test("fills in the same candle are one dot a side", () => {
  const marks = marksOf([{ at: 3_700_000, side: "buy", usd: 100, label: "Bought" }, { at: 3_900_000, side: "buy", usd: 50.5, label: "Bought" }, { at: 3_950_000, side: "sell", usd: 20, label: "Sold" }, { at: 7_300_000, side: "sell", usd: 9, label: "Sold" }], 3_600_000);
  assert.deepEqual(marks, [{ at: 3_600_000, side: "buy", usd: 150.5, count: 2, label: "Bought" }, { at: 3_600_000, side: "sell", usd: 20, count: 1, label: "Sold" }, { at: 7_200_000, side: "sell", usd: 9, count: 1, label: "Sold" }]);
});

test("a swap is read from the side of the token asked about", () => {
  const asset = token().address, other = { address: "So11111111111111111111111111111111111111112", symbol: "SOL" };
  const bought = spotFill({ type: "buy", baseToken: token(), quoteToken: other, baseTokenAmount: 3_172.5, baseTokenAmountUSD: 255.83, quoteTokenAmount: 2.6, quoteTokenAmountUSD: 255.83, date: 1_000, transactionHash: "abc" }, asset);
  assert.deepEqual([bought.label, bought.side, bought.usd, bought.amount, bought.tx], ["Bought", "buy", 255.83, 3_172.5, "abc"]);
  // Paying with the token to buy another is a sale of it, and Mobula's count of it can't be trusted.
  const paid = spotFill({ type: "buy", baseToken: { address: "3ZLekZYq2qkZiSpnSvabjit34tUkjSwD1JFuW9as9wBG" }, quoteToken: token(), baseTokenAmount: 47_460, baseTokenAmountUSD: 18_701.89, quoteTokenAmount: 158.36, quoteTokenAmountUSD: 18_701.89, date: 2_000 }, asset);
  assert.deepEqual([paid.label, paid.usd, paid.amount, paid.price], ["Sold", 18_701.89, null, null]);
  assert.equal(spotFill({ type: "sell", baseToken: other, quoteToken: token(), quoteTokenAmountUSD: 10, date: 3_000 }, asset).label, "Bought");
  assert.equal(spotFill({ type: "buy", baseToken: other, quoteToken: other, date: 1 }, asset), null);
});

function venues({ history = [], held = [], fills = [], swaps = [], state = { assetPositions: [], marginSummary: { accountValue: "0" } }, week = 0, cycles = [], trades = [], candles = [] } = {}) {
  const asked = [];
  const fetchImpl = async (url, init = {}) => {
    const reply = (json, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => json });
    const text = String(url);
    asked.push(text + (init.body ? ` ${init.body}` : ""));
    if (text.includes("api.hyperliquid.xyz")) {
      const body = JSON.parse(init.body);
      if (body.type === "userFills") return fills == null ? reply({}, false) : reply(fills);
      if (body.type === "clearinghouseState") return reply(state);
      if (body.type === "portfolio") return reply([["perpWeek", { pnlHistory: [[1, "0"], [2, String(week)]] }]]);
      if (body.type === "candleSnapshot") return reply(candles.map(([t, c]) => ({ t, c: String(c) })));
    }
    if (text.includes("/wallet/positions-history")) return history == null ? reply({}, false) : reply({ data: history });
    if (text.includes("/wallet/position-history")) return reply({ token: token(), cycles });
    if (text.includes("/wallet/positions")) return held == null ? reply({}, false) : reply({ data: held });
    if (text.includes("/wallet/trades")) return reply({ data: text.includes("tokenAddress=") ? trades : swaps });
    if (text.includes("/token/ohlcv-history")) return reply({ data: candles.map(([t, c]) => ({ t, c })) });
    return reply({}, false);
  };
  return { fetchImpl, asked };
}

process.env.MOBULA_API_KEY ??= "test-key";

test("a Solana trader's record is its closed cycles, newest first, with stats from them", async () => {
  const { fetchImpl, asked } = venues({ history: [cycle(100, 1_000, NOW - 3 * DAY, NOW - 2 * DAY), cycle(-40, 400, NOW - 9 * DAY, NOW - 8 * DAY), cycle(0.001, 5, NOW - 20 * DAY, NOW - 19 * DAY)], held: [{ token: token("NVDAX"), amountUSD: 300, unrealizedPnlUSD: 30, buys: 1, volumeBuy: 270 }], swaps: [{ type: "sell", baseToken: token(), baseTokenAmountUSD: 90, date: NOW - 5_000 }, { type: "buy", baseToken: null, date: 1 }] });
  const record = await traderRecord({ fetchImpl, address: "5PWMTAimR3Gp8jf6zhVaXugA5YrWfZfsCTPqr539uVec", now: NOW });
  assert.deepEqual(record.closed.map((p) => p.pnl), [100, -40], "one cycle listed once, and a cycle that made nothing is left out");
  assert.deepEqual([record.stats.pnl7d, record.stats.winRate, record.stats.window], [100, 50, "recent"]);
  assert.deepEqual(record.open.map((p) => [p.symbol, p.value, p.pnl]), [["NVDAX", 300, 30]]);
  assert.deepEqual(record.covers, { tokens: true, holdings: true, perps: false }, "Jupiter's perps couldn't be read here, and the record says so");
  assert.deepEqual(record.activity.map((a) => [a.label, a.symbol, a.usd, a.venue]), [["Sold", "STONK", 90, "Solana"]]);
  assert.ok(asked.every((url) => !url.includes("hyperliquid")), "a Solana wallet is never asked of Hyperliquid");
  assert.match(record.closed[0].id, /^spot:solana:solana:6GmAF/);
});

test("an EVM trader's record adds its Hyperliquid positions, open ones first by size", async () => {
  const fills = [fill("BTC", NOW - 5 * DAY, "A", 1, 60_000, 0, 0, "Open Short"), fill("BTC", NOW - 4 * DAY, "B", 1, 58_000, -1, 2_000, "Close Short"), fill("ZEC", NOW - DAY, "A", 10, 720, 0, 0, "Open Short")];
  const state = { marginSummary: { accountValue: "50000" }, assetPositions: [{ position: { coin: "ZEC", szi: "-10", entryPx: "720", positionValue: "7400", unrealizedPnl: "-200", returnOnEquity: "-0.135", leverage: { value: 5 }, liquidationPx: "1600" } }] };
  const { fetchImpl } = venues({ fills, state, week: 1_800, held: [] });
  const record = await traderRecord({ fetchImpl, address: EVM(9).toUpperCase().replace("0X", "0x"), now: NOW });
  assert.equal(record.address, EVM(9));
  assert.deepEqual(record.closed.map((p) => [p.kind, p.symbol, p.side, p.pnl, p.pct]), [["perp", "BTC", "short", 2_000, 3.33]]);
  assert.deepEqual(record.open.map((p) => [p.symbol, p.side, p.leverage, p.value, p.pnl, p.pct, p.openedAt]), [["ZEC", "short", 5, 7_400, -200, -13.5, NOW - DAY]]);
  assert.deepEqual([record.stats.pnl7d, record.perpAccount, record.covers.perps], [1_800, 50_000, true]);
  assert.deepEqual(record.activity.map((a) => [a.label, a.symbol, a.usd]), [["Opened short", "ZEC", 7_200], ["Closed short", "BTC", 58_000], ["Opened short", "BTC", 60_000]]);
});

test("a record that could not be read at all is an error, not an empty trader", async () => {
  const { fetchImpl } = venues({ history: null, held: null, fills: null });
  await assert.rejects(traderRecord({ fetchImpl, address: EVM(9), now: NOW }), /trader record/);
  await assert.rejects(traderRecord({ fetchImpl, address: "5PWMTAimR3Gp8jf6zhVaXugA5YrWfZfsCTPqr539uVec", now: NOW }), /trader record/, "a Solana wallet has no Hyperliquid to fall back on");
  assert.equal(await traderRecord({ fetchImpl, address: "not a wallet" }), null);
});

test("a token position is the cycle asked for, its swaps newest first, and the price around it", async () => {
  const entry = NOW - 8 * DAY, exit = NOW - 6 * DAY;
  const cycles = [{ isOpen: false, entryDate: new Date(entry).toISOString(), exitDate: new Date(exit).toISOString(), volumeBuyUSD: 1_000, volumeSellUSD: 1_500, realizedPnlUSD: 500, swapCount: 2 }, { isOpen: true, entryDate: new Date(NOW - DAY).toISOString(), volumeBuyUSD: 200, realizedPnlUSD: 0, unrealizedPnlUSD: 25, remainingBalance: 100, currentPriceUSD: 2.25, swapCount: 1 }];
  const swap = (type, usd, date) => ({ type, baseToken: token(), quoteToken: { address: "So11111111111111111111111111111111111111112" }, baseTokenAmount: usd, baseTokenAmountUSD: usd, date, transactionHash: `tx${date}` });
  const { fetchImpl, asked } = venues({ cycles, trades: [swap("buy", 1_000, entry), swap("sell", 1_500, exit)], candles: [[entry, 1], [exit, 1.5]] });
  const address = "5PWMTAimR3Gp8jf6zhVaXugA5YrWfZfsCTPqr539uVec", asset = token().address;
  const closed = await traderPosition({ fetchImpl, address, kind: "spot", chain: "solana:solana", asset, at: entry, now: NOW });
  assert.deepEqual([closed.position.pnl, closed.position.pct, closed.position.closedAt, closed.position.value], [500, 50, exit, null]);
  assert.deepEqual(closed.fills.map((f) => [f.label, f.usd]), [["Sold", 1_500], ["Bought", 1_000]]);
  assert.deepEqual(closed.marks.map((m) => m.side), ["buy", "sell"]);
  assert.deepEqual([closed.line.length, closed.period], [2, "1h"]);
  assert.ok(asked.some((url) => url.includes(`from=${entry - 1_000}&to=${exit + 1_000}`)), "only the cycle's own swaps are read");
  const open = await traderPosition({ fetchImpl, address, kind: "spot", chain: "solana:solana", asset, now: NOW });
  assert.deepEqual([open.position.pnl, open.position.value, open.position.closedAt], [25, 225, null]);
  assert.equal(await traderPosition({ fetchImpl, address, kind: "spot", chain: "nonsense", asset, now: NOW }), null);
});

test("a perp position is read from Hyperliquid's fills and candles", async () => {
  const fills = [fill("ZEC", NOW - 2 * DAY, "A", 10, 720, 0, 0, "Open Short"), fill("ZEC", NOW - DAY, "A", 5, 740, -10, 0, "Open Short")];
  const state = { assetPositions: [{ position: { coin: "ZEC", szi: "-15", entryPx: "726.6", positionValue: "11250", unrealizedPnl: "-350", returnOnEquity: "-0.16", leverage: { value: 5 } } }] };
  const { fetchImpl } = venues({ fills, state, candles: [[NOW - 2 * DAY, 720], [NOW, 750]] });
  const out = await traderPosition({ fetchImpl, address: EVM(9), kind: "perp", chain: "hyperliquid", asset: "ZEC", now: NOW });
  assert.deepEqual([out.position.side, out.position.leverage, out.position.value, out.position.pnl, out.position.openedAt, out.price], ["short", 5, 11_250, -350, NOW - 2 * DAY, 750]);
  assert.deepEqual(out.fills.map((f) => [f.label, f.usd]), [["Added", 3_700], ["Opened", 7_200]]);
  assert.equal(await traderPosition({ fetchImpl, address: "5PWMTAimR3Gp8jf6zhVaXugA5YrWfZfsCTPqr539uVec", kind: "perp", asset: "ZEC" }), null, "Hyperliquid accounts are EVM addresses");
});

test("a master's profile holds its builder-dex positions and its sub-accounts', and its week is theirs together", async () => {
  const master = EVM(21), sub = EVM(22);
  const position = (coin, szi, value) => ({ type: "oneWay", position: { coin, szi: String(szi), entryPx: "1", positionValue: String(value), unrealizedPnl: "10", returnOnEquity: "0.1", leverage: { value: 5 }, liquidationPx: null } });
  const fetchImpl = async (url, init = {}) => {
    const reply = (json, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => json });
    if (!String(url).includes("api.hyperliquid.xyz")) return String(url).includes("mobula") ? reply({ data: [] }) : reply({}, false);
    const body = JSON.parse(init.body);
    if (body.type === "perpDexs") return reply([null, { name: "xyz" }]);
    if (body.type === "clearinghouseState") return reply(body.dex === "xyz"
      ? { marginSummary: { accountValue: "3000" }, assetPositions: [position("xyz:TSLA", 10, 3_800)] }
      : { marginSummary: { accountValue: "1000" }, assetPositions: [position("BTC", -0.1, 6_000)] });
    if (body.type === "subAccounts") return reply(body.user === master ? [
      { name: "F1", subAccountUser: sub, master, clearinghouseState: { marginSummary: { accountValue: "50000" }, assetPositions: [position("ETH", 2, 6_400)] } },
      { name: "empty", subAccountUser: EVM(23), master, clearinghouseState: { marginSummary: { accountValue: "0" }, assetPositions: [] } },
    ] : null);
    if (body.type === "portfolio") return reply([["perpWeek", { pnlHistory: [[1, "0"], [2, body.user === master ? "0" : "900"]] }]]);
    if (body.type === "userFills") return reply(body.user === sub
      ? [{ coin: "ETH", time: NOW - 2 * DAY, side: "B", sz: "1", px: "3000", startPosition: "0", closedPnl: "0", fee: "1", dir: "Open Long" }, { coin: "ETH", time: NOW - DAY, side: "A", sz: "1", px: "3200", startPosition: "1", closedPnl: "200", fee: "1", dir: "Close Long" }]
      : []);
    return reply({}, false);
  };
  const record = await traderRecord({ fetchImpl, address: master, now: NOW });
  assert.deepEqual(record.open.filter((p) => p.kind === "perp").map((p) => [p.asset, p.symbol, p.venue]), [["ETH", "ETH", "Hyperliquid · F1"], ["BTC", "BTC", "Hyperliquid"], ["xyz:TSLA", "TSLA", "Hyperliquid · xyz"]]);
  assert.equal(record.perpAccount, 54_000, "every dex and every sub-account");
  assert.equal(record.stats.pnl7d, 900, "the master traded nothing itself; its sub-account did");
  assert.deepEqual(record.closed.map((p) => [p.symbol, p.pnl, p.venue]), [["ETH", 198, "Hyperliquid · F1"]]);
  assert.deepEqual(record.subAccounts, [{ address: sub, name: "F1", value: 50_000 }]);
  const page = await traderPosition({ fetchImpl, address: master, kind: "perp", chain: "hyperliquid", asset: "xyz:TSLA", now: NOW });
  assert.deepEqual([page.position.symbol, page.position.venue, page.position.value], ["TSLA", "Hyperliquid · xyz", 3_800]);
});

const SOLANA = "5PWMTAimR3Gp8jf6zhVaXugA5YrWfZfsCTPqr539uVec";
const json = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body, headers: { get: () => null } });

test("a Jupiter position is read from the wallet's trades on the market, open or closed, with the coin's price", async () => {
  const s = (ms) => Math.floor(ms / 1000);
  const trade = (action, size, at, pnl = "0") => ({ mint: "So11111111111111111111111111111111111111112", positionName: "SOL-PERP", side: "long", action, size: String(size), price: "140", pnl, createdTime: s(at), txHash: `t${at}`, positionPubkey: "POS" });
  const trades = [trade("Increase", 500, NOW - DAY), trade("Decrease", 1_000, NOW - 3 * DAY, "80"), trade("Increase", 1_000, NOW - 4 * DAY)];
  const fetchImpl = async (url, init = {}) => {
    const text = String(url);
    if (text.includes("/trades?")) return json({ dataList: trades });
    if (text.includes("/positions?")) return json({ dataList: [{ positionPubkey: "POS", marketMint: "So11111111111111111111111111111111111111112", side: "long", size: "500", value: "60", entryPrice: "140", leverage: "8", pnlAfterFeesUsd: "-4", pnlChangePctAfterFees: "-6.5" }] });
    if (text.includes("api.hyperliquid.xyz") && JSON.parse(init.body).type === "candleSnapshot") return json([{ t: NOW - 2 * DAY, c: "141" }, { t: NOW, c: "139" }]);
    return json({}, false);
  };
  const open = await traderPosition({ fetchImpl, address: SOLANA, kind: "perp", chain: "jupiter", asset: "SOL", now: NOW });
  assert.deepEqual([open.position.venue, open.position.value, open.position.pnl, open.position.leverage, open.position.openedAt, open.price], ["Jupiter", 500, -4, 8, s(NOW - DAY) * 1000, 139]);
  assert.deepEqual(open.fills.map((f) => f.label), ["Opened"]);
  const closed = await traderPosition({ fetchImpl, address: SOLANA, kind: "perp", chain: "jupiter", asset: "SOL", closed: s(NOW - 3 * DAY) * 1000, now: NOW });
  assert.deepEqual([closed.position.pnl, closed.position.value, closed.position.closedAt != null], [80, 1_000, true]);
  assert.deepEqual(closed.fills.map((f) => [f.label, f.side]), [["Closed", "sell"], ["Opened", "buy"]]);
  assert.equal(await traderPosition({ fetchImpl, address: SOLANA, kind: "perp", chain: "jupiter", asset: "DOGE", now: NOW }), null);
});

test("a Phoenix position is read from the wallet's fills on the market, and Phoenix's candles", async () => {
  const fill = (at, before, after, quote) => ({ marketSymbol: "TSLA", subaccountIndex: 1, timestamp: new Date(at).toISOString(), baseLotsBefore: String(before), baseLotsAfter: String(after), virtualQuoteLotsDelta: String(quote), price: "400", realizedPnl: "0", fees: "0.5", signature: `s${at}` });
  const fetchImpl = async (url) => {
    const text = String(url);
    if (text.includes("/trades-history")) return json({ data: [fill(NOW - 2 * DAY, 0, -3, 1_200), fill(NOW - DAY, -3, -5, 800)] });
    if (text.includes("/candles_v2/TSLA")) return json({ bars: [{ time: NOW - 2 * DAY, close: 400 }, { time: NOW - 1_000, close: 390 }] });
    return json({}, false);
  };
  const out = await traderPosition({ fetchImpl, address: SOLANA, kind: "perp", chain: "phoenix", asset: "TSLA", now: NOW });
  assert.deepEqual([out.position.venue, out.position.side, out.position.openedAt, out.position.closedAt, out.price], ["Phoenix", "short", NOW - 2 * DAY, null, 390]);
  assert.deepEqual(out.fills.map((f) => [f.label, f.side, f.usd]), [["Added", "sell", 800], ["Opened", "sell", 1_200]]);
  assert.equal(out.marks.length, 2);
});
