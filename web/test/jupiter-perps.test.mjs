import assert from "node:assert/strict";
import { test } from "node:test";

import { MARKETS, checkTrade, close, jupiterCycles, leaders, marketDetail, marketHolders, topHolders, decodePosition, CUSTODIES, open, poolSide, protection, record, send, summarizePosition, traderProfile, tradeRow } from "../api/_jupiter-perps.mjs";

const OWNER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re";
const OTHER = "AhHdYm4exzexzUdndkUoj9SQUGq3PA1ruFhTQD5LEKQ7";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
// A real 2x SOL short Jupiter built for OWNER (compute budget + Jupiter Perps, OWNER signs).
const BUILT = "AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQALENIKBvKXCWENrtr/hdTyVy9/+EmscRzA/kWzlkiy7/G1EObdGI1aPhfg4iDOdxAxpmuFY2ZvJWEXSDumEoJ/W8s/klVAAmvb7D6GuofDVMxWDNoPxZRRE3w6d+1GbhkdMIzeprp3YxDIBuAXonJs9nxTEfblaw1r25agKGtZSa16CRHykSOGqF/iU8fjPVnHuRuo1ntj2rjuhiputabxPhUDBkZv5SEXMv/srbpyw5vnvIzlu8X3EmssQ5s6QAAAAAWx88rxlGLvh2Dwq951zT2e4xs6MsYg6JQSLpybgUX67pe3ADAYP6MCDA0GvM9Gou7rsZ+9TRixzD8VPX6q5B4+HiRzxzQGVOuHKQA1FRxAK9DjyXy0JEiG5yA0swtN/GdZXdhGwAfyaJbyrtMbp7Vf0SzMFY4LAHqdj+hGtp/p3ugLNBOi0xCAYmuSbDivNL7Rhts2jpd/Or9L1UVEmm3G+nrzvtutOj1l82qryXQxsbvkwtL24OR8pgIDRS9dYQbd9uHXZaGT2cvhRs7reawctIXtX1s3kTqM9YV+/wCpjJclj04kifG7PRApFI4NgwtaE5na/xCEBI572Nvp+FkAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB9ua/SEN0feI5fKcEvmVJKTlIbnB3TjYvB8R9PbOdKRLcPbXuTVug6srx+6RVydSD8W41I8p9LhtUD2zKy6B6EDBQAFAsBcFQAFAAkDKhwAAAAAAAAGEAABBwgCAwQJCgsGDA0ODwYquFXHGGmrnDj0rzABAAAAAICWmAAAAAAAAjuWQQQAAAAAAHQg2jMAAAAAAA==";

const reply = (json, status = 200) => new Response(JSON.stringify(json), { status });

test("a built trade passes only when the owner alone signs and only Jupiter Perps runs", () => {
  assert.equal(checkTrade(BUILT, OWNER), true);
  assert.equal(checkTrade(BUILT, OTHER), false);
  assert.equal(checkTrade("not a transaction", OWNER), false);
});

test("opening: a long is held in the coin, a short in USDC, and the limits hold", async () => {
  const asked = [];
  const fetchImpl = async (url, init) => { asked.push({ url, body: JSON.parse(init.body) }); return reply({ serializedTxBase64: BUILT, positionPubkey: OTHER, quote: { entryPriceUsd: "72.78", liquidationPriceUsd: "108.6", positionSizeUsd: "19.96", positionCollateralSizeUsd: "9.98", leverage: "2.0", openFeeUsd: "0.012", priceImpactFeeUsd: "0.002" } }); };
  const short = await open({ fetchImpl, owner: OWNER, market: "sol", side: "short", usd: 10, leverage: 2 });
  assert.equal(short.status, 200);
  assert.equal(short.body.action, "increase-position");
  assert.equal(short.body.quote.entry, 72.78);
  assert.ok(Math.abs(short.body.quote.fee - 0.014) < 1e-9);
  assert.equal(asked[0].body.collateralMint, USDC);
  assert.equal(asked[0].body.inputMint, USDC);
  assert.equal(asked[0].body.collateralTokenDelta, "10000000");
  assert.equal(asked[0].body.walletAddress, OWNER);
  await open({ fetchImpl, owner: OWNER, market: "BTC", side: "long", usd: 12.5, leverage: 3.04 });
  assert.equal(asked[1].body.collateralMint, MARKETS.BTC.mint, "a long's collateral is the coin");
  assert.equal(asked[1].body.leverage, "3.0");

  assert.equal((await open({ fetchImpl, owner: OWNER, market: "SOL", side: "short", usd: 9, leverage: 2 })).body.reason, "small");
  assert.equal((await open({ fetchImpl, owner: OWNER, market: "SOL", side: "short", usd: 10, leverage: 51 })).body.reason, "leverage");
  assert.equal((await open({ fetchImpl, owner: OWNER, market: "DOGE", side: "long", usd: 10, leverage: 2 })).body.reason, "invalid");
  assert.equal(asked.length, 2, "refusals never reach Jupiter");
});

test("a trade built for someone else is refused before anyone signs", async () => {
  const fetchImpl = async () => reply({ serializedTxBase64: BUILT, quote: {} });
  const out = await open({ fetchImpl, owner: OTHER, market: "SOL", side: "short", usd: 10, leverage: 2 });
  assert.equal(out.body.reason, "mismatch");
});

test("closing only an open position of the owner's, paid out in USDC", async () => {
  const asked = [];
  const fetchImpl = async (url, init) => {
    asked.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).includes("/positions?")) return reply({ dataList: [{ positionPubkey: OTHER, marketMint: MARKETS.SOL.mint, side: "short", size: "19.96", collateral: "9.98", leverage: "2", entryPrice: "72.78", markPrice: "70", liquidationPrice: "108.6", pnlAfterFeesUsd: "0.71", pnlChangePctAfterFees: "7.1", value: "10.69", totalFeesUsd: "0.03", createdTime: 1795030000 }] });
    return reply({ serializedTxBase64: BUILT, quote: { transferAmountUsd: "10.69", pnlAfterFeesUsd: "0.71", feeUsd: "0.03" } });
  };
  const out = await close({ fetchImpl, owner: OWNER, position: OTHER });
  assert.equal(out.status, 200);
  assert.equal(out.body.quote.receive, 10.69);
  assert.equal(asked[1].body.desiredMint, USDC);
  assert.equal(asked[1].body.entirePosition, true);
  assert.equal((await close({ fetchImpl, owner: OWNER, position: OWNER })).body.reason, "missing");
});

test("a position reads in dollars and its market's symbol", () => {
  const p = summarizePosition({ positionPubkey: "x", marketMint: MARKETS.ETH.mint, side: "long", size: "50", collateral: "10", leverage: "5", entryPrice: "1749.1", markPrice: "1760", liquidationPrice: "1420", pnlAfterFeesUsd: "0.25", pnlChangePctAfterFees: "2.5", value: "10.25" });
  assert.equal(p.market, "ETH");
  assert.equal(p.side, "long");
  assert.equal(p.pnl, 0.25);
  assert.equal(summarizePosition({ positionPubkey: "y", marketMint: "nope" }).market, null);
});

test("sending needs a signed trade and a known action", async () => {
  const fetchImpl = async () => reply({ action: "increase-position", txid: "sig123" });
  assert.equal((await send({ fetchImpl, transaction: BUILT, action: "increase-position" })).body.signature, "sig123");
  assert.equal((await send({ fetchImpl, transaction: BUILT, action: "jlp-mint" })).status, 400);
  assert.equal((await send({ fetchImpl: async () => reply({ message: "blockhash expired" }, 400), transaction: BUILT, action: "decrease-position" })).body.reason, "rejected");
});

test("protection buys the window's other side: Down for a long, Up for a short, the next window near the end", async () => {
  const asked = [];
  const market = (side, title, buy) => ({ marketId: `POLY-77-${side}`, title, status: "open", pricing: { buyYesPriceUsd: String(buy * 1e6) } });
  const fetchImpl = async (url) => {
    asked.push(String(url));
    if (url.includes("gamma-api")) return reply([{ id: 55, markets: [{ id: 77 }] }]);
    if (url.includes("crypto-price")) return reply({ openPrice: 62_500 });
    if (url.includes("/events/POLY-55")) return reply({ eventId: "POLY-55", markets: [market(0, "Up", 0.52), market(1, "Down", 0.49)] });
    return reply({}, 404);
  };
  const start = 1_795_043_700;
  const long = await protection({ fetchImpl, market: "btc", side: "long", now: (start + 60) * 1000 });
  assert.equal(long.status, 200);
  assert.equal(long.body.label, "Down");
  assert.equal(long.body.side, 1);
  assert.equal(long.body.start, start);
  assert.equal(long.body.priceToBeat, 62_500);
  // $1 at 49c with Jupiter's 2% and Polymarket's 0.05-0.07 x p(1-p) a share.
  assert.ok(long.body.pays > 1.9 && long.body.pays < 1.95, String(long.body.pays));
  assert.equal(long.body.worth, true);
  assert.ok(asked.some((u) => u.includes(`btc-updown-15m-${start}`)));

  const late = await protection({ fetchImpl, market: "SOL", side: "short", now: (start + 700) * 1000 });
  assert.equal(late.body.label, "Up");
  assert.equal(late.body.start, start + 900, "under five minutes left: the next window");
  assert.equal(late.body.priceToBeat, null, "a window not yet open has no price to beat");

  assert.equal((await protection({ fetchImpl, market: "DOGE", side: "long" })).body.reason, "invalid");
  assert.equal((await protection({ fetchImpl, market: "BTC", side: "up" })).body.reason, "invalid");
});

test("protection that pays back too little says so", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("gamma-api")) return reply([{ id: 55, markets: [{ id: 77 }] }]);
    if (url.includes("crypto-price")) return reply({ openPrice: 62_500 });
    return reply({ eventId: "POLY-55", markets: [{ marketId: "POLY-77-1", title: "Down", status: "open", pricing: { buyYesPriceUsd: "900000" } }] });
  };
  const dear = await protection({ fetchImpl, market: "BTC", side: "long", now: Date.parse("2026-11-19T12:01:00Z") });
  assert.equal(dear.status, 200);
  assert.equal(dear.body.worth, false);
});

test("the pool side: longs are the coin locked at today's price, shorts their total size", () => {
  const custody = { aumTokenAmount: "4599690893977717", aumTokenAmountFormatted: "4599690.89", locked: "435947915147476", globalShortSizes: "8423177567126", aumUsdFormatted: "335319878.16", utilizationPct: "9.47" };
  const side = poolSide(custody, { longBorrowRatePercent: "0.0015", shortBorrowRatePercent: "0.0007", openFeePercent: "0.06", maxPriceImpactFeePercent: "0.44", maxRequestExecutionSec: "45" }, 74.7);
  assert.ok(Math.abs(side.long - 32_565_309) < 50, String(side.long));
  assert.equal(side.short, 8_423_178);
  assert.equal(side.utilization, 9.47);
  assert.equal(side.fillSeconds, 45);
  assert.equal(poolSide(null, null, 74.7).long, null);
});

test("a market's detail: pool and this week's top traders, in dollars", async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    if (url.includes("/pool-info")) return reply({ openFeePercent: "0.06" });
    if (url.includes("/jlp-info")) return reply({ custodies: [{ mint: MARKETS.SOL.mint, aumTokenAmount: "1000000000", aumTokenAmountFormatted: "1", locked: "500000000", globalShortSizes: "2000000" }] });
    if (url.includes("/market-stats")) return reply({ price: "80" });
    if (url.includes("/top-traders")) return reply({ topTradersByPnl: [{ owner: OWNER, totalPnlUsd: "41102251896", totalVolumeUsd: "162446983613" }, { owner: "bad", totalPnlUsd: "1" }] });
    return reply({}, 404);
  };
  const out = await marketDetail({ fetchImpl, market: "sol", now: Date.parse("2026-11-19T00:00:00Z") });
  assert.equal(out.status, 200);
  assert.equal(out.body.pool.long, 40);
  assert.equal(out.body.pool.short, 2);
  assert.deepEqual(out.body.traders, [{ owner: OWNER, pnl: 41102.251896, volume: 162446.983613 }]);
  assert.ok(asked.some((u) => u.includes("year=2026&week=current")));
  assert.equal((await marketDetail({ fetchImpl, market: "DOGE" })).status, 400);
});

test("a trader's record: profit, win rate and volume from closes inside the window", () => {
  const now = Date.parse("2026-11-19T00:00:00Z");
  const at = (daysAgo) => now / 1000 - daysAgo * 86_400;
  const trades = [
    { action: "Decrease", pnl: 100, size: 1000, at: at(1) },
    { action: "Decrease", pnl: -40, size: 500, at: at(3) },
    { action: "Increase", pnl: 0, size: 2000, at: at(3) },
    { action: "Decrease", pnl: 60, size: 800, at: at(20) },
    { action: "Decrease", pnl: 999, size: 9999, at: at(40) },
  ];
  assert.deepEqual(record(trades, now, 7), { pnl: 60, closes: 2, winRate: 0.5, volume: 3500 });
  assert.deepEqual(record(trades, now, 30), { pnl: 120, closes: 3, winRate: 0.667, volume: 4300 });
  assert.deepEqual(record([], now, 7), { pnl: 0, closes: 0, winRate: null, volume: 0 });
});

test("a trader's profile pages back through history until it passes 30 days", async () => {
  const now = Date.parse("2026-11-19T00:00:00Z");
  const asked = [];
  const page = (start) => Array.from({ length: 100 }, (_, i) => ({ mint: MARKETS.SOL.mint, side: "long", action: "Decrease", size: "10", pnl: "1", createdTime: now / 1000 - (start + i) * 3_600 * 4, txHash: "x" }));
  const fetchImpl = async (url) => {
    asked.push(String(url));
    if (url.includes("/trades?")) return reply({ dataList: page(Number(/start=(\d+)/.exec(url)[1])) });
    if (url.includes("/positions?")) return reply({ dataList: [] });
    return reply({}, 404);
  };
  const out = await traderProfile({ fetchImpl, owner: OWNER, now });
  assert.equal(out.status, 200);
  assert.equal(asked.filter((u) => u.includes("/trades?")).length, 2, "the second page reaches past 30 days");
  assert.equal(out.body.trades.length, 25);
  assert.equal(out.body.trades[0].market, "SOL");
  assert.equal(out.body.week.closes, 43, "every 4 hours for 7 days, both ends counted");
  assert.equal((await traderProfile({ fetchImpl, owner: "nope" })).status, 400);
});

test("one board: a trader's markets added together, counted once per market, best first", async () => {
  const A = OWNER, B = OTHER;
  const fetchImpl = async (url) => {
    const sol = url.includes(MARKETS.SOL.mint), btc = url.includes(MARKETS.BTC.mint);
    if (sol) return reply({ startTimestamp: 1794787200, topTradersByPnl: [{ owner: A, totalPnlUsd: "5000000", totalVolumeUsd: "90000000" }], topTradersByVolume: [{ owner: A, totalPnlUsd: "5000000", totalVolumeUsd: "90000000" }] });
    if (btc) return reply({ topTradersByPnl: [{ owner: A, totalPnlUsd: "1000000", totalVolumeUsd: "10000000" }, { owner: B, totalPnlUsd: "9000000", totalVolumeUsd: "1000000" }] });
    return reply({}, 500);
  };
  const out = await leaders({ fetchImpl });
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.traders.map((t) => [t.owner, t.pnl, t.volume]), [[B, 9, 1], [A, 6, 100]]);
  assert.deepEqual(out.body.traders[1].markets, ["BTC", "SOL"]);
});

test("a history Jupiter wouldn't hand over is an error, not a trader with no trades", async () => {
  let calls = 0;
  const flaky = async (url) => { if (url.includes("/trades?")) { calls += 1; return reply({ code: 429 }, 429); } return reply({ dataList: [] }); };
  const out = await traderProfile({ fetchImpl: flaky, owner: OWNER, retryMs: 0 });
  assert.equal(out.status, 502);
  assert.equal(calls, 2, "tried twice");
  let first = true;
  const once = async (url) => {
    if (url.includes("/trades?") && first) { first = false; return reply({}, 429); }
    return reply({ dataList: url.includes("/trades?") ? [{ mint: MARKETS.SOL.mint, side: "long", action: "Decrease", size: "5", pnl: "2", createdTime: Date.now() / 1000 }] : [] });
  };
  const retried = await traderProfile({ fetchImpl: once, owner: OWNER, retryMs: 0 });
  assert.equal(retried.status, 200);
  assert.equal(retried.body.week.closes, 1);
});

test("trades become positions read back from what is open now: opened, added, reduced, closed", () => {
  const t = (action, size, at, pnl = null, position = "P1", side = "long") => ({ market: "SOL", side, action, size, price: 50, pnl, at, tx: `tx${at}`, position });
  // Newest first, as Jupiter lists them: a long open now at $300, and an earlier one closed.
  const trades = [t("Increase", 100, 900), t("Increase", 200, 800), t("Decrease", 150, 500, 30), t("Decrease", 50, 400, -10), t("Increase", 200, 300)];
  const cycles = jupiterCycles(trades, [{ id: "P1", market: "SOL", side: "long", size: 300 }]);
  const open = cycles.find((c) => c.closedAt == null), closed = cycles.find((c) => c.closedAt != null);
  assert.deepEqual(open.fills.map((f) => f.label), ["Added", "Opened"]);
  assert.equal(open.openedAt, 800_000);
  assert.deepEqual(closed.fills.map((f) => [f.label, f.side]), [["Closed", "sell"], ["Reduced", "sell"], ["Opened", "buy"]]);
  assert.deepEqual([closed.openedAt, closed.closedAt, closed.pnl, closed.peak], [300_000, 500_000, 20, 200]);
  // A short adds with sells; one whose history starts part-way has no opening time.
  const short = jupiterCycles([t("Decrease", 80, 700, 5, "P2", "short"), t("Increase", 30, 600, null, "P2", "short")], []);
  assert.deepEqual(short[0].fills.map((f) => [f.label, f.side]), [["Closed", "buy"], ["Added", "sell"]]);
  assert.equal(short[0].openedAt, null);
});

test("a market's holders are its top traders' open positions there, largest first, with when each opened", async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    if (url.includes("/top-traders")) return reply({ topTradersByPnl: [{ owner: OWNER }, { owner: "bad" }], topTradersByVolume: [{ owner: OTHER }, { owner: OWNER }] });
    if (url.includes(`walletAddress=${OWNER}`)) return reply({ dataList: [{ positionPubkey: "A", marketMint: MARKETS.SOL.mint, side: "short", size: "1000", entryPrice: "50", collateral: "100", leverage: "10", pnlAfterFeesUsd: "12", createdTime: 1796000000 }, { positionPubkey: "B", marketMint: MARKETS.BTC.mint, side: "long", size: "9000" }] });
    if (url.includes(`walletAddress=${OTHER}`)) return reply({ dataList: [{ positionPubkey: "C", marketMint: MARKETS.SOL.mint, side: "long", size: "5000", entryPrice: "40" }] });
    return reply({}, 404);
  };
  const out = await topHolders({ fetchImpl, market: "sol", now: Date.parse("2026-12-05T00:00:00Z") });
  assert.equal(out.status, 200);
  assert.equal(asked.filter((u) => u.includes("/positions?")).length, 2, "each trader once");
  assert.deepEqual(out.body.holders.map((h) => [h.address, h.side, h.size, h.units]), [[OTHER, "long", 5000, 125], [OWNER, "short", 1000, 20]]);
  assert.equal(out.body.holders[1].openedAt, 1796000000000);
  assert.equal((await marketHolders({ fetchImpl, market: "DOGE", store: null })).status, 400);
  assert.equal((await topHolders({ fetchImpl: async () => reply({}, 500), market: "SOL" })).status, 502);
});

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const fromBase58 = (text) => { let n = 0n; for (const c of text) n = n * 58n + BigInt(B58.indexOf(c)); const out = []; while (n > 0n) { out.unshift(Number(n & 255n)); n >>= 8n; } return Buffer.from(out.length < 32 ? [...Array(32 - out.length).fill(0), ...out] : out); };
function positionBytes({ owner, side, entry, size, collateral, opened }) {
  const b = Buffer.alloc(216);
  fromBase58(owner).copy(b, 8);
  fromBase58(CUSTODIES.SOL).copy(b, 72);
  b.writeBigInt64LE(BigInt(opened), 136);
  b[152] = side === "short" ? 2 : 1;
  b.writeBigUInt64LE(BigInt(Math.round(entry * 1e6)), 153);
  b.writeBigUInt64LE(BigInt(Math.round(size * 1e6)), 161);
  b.writeBigUInt64LE(BigInt(Math.round(collateral * 1e6)), 169);
  return b;
}

test("a position account decodes to its owner, side, entry, size and collateral; a closed one to nothing", () => {
  const p = decodePosition(positionBytes({ owner: OWNER, side: "short", entry: 54.87, size: 540326.81, collateral: 21617.22, opened: 1797430484 }));
  assert.deepEqual(p, { owner: OWNER, custody: CUSTODIES.SOL, openedAt: 1797430484000, side: "short", entry: 54.87, size: 540326.81, collateral: 21617.22 });
  assert.equal(decodePosition(positionBytes({ owner: OWNER, side: "long", entry: 50, size: 0, collateral: 0, opened: 1 })), null);
});

test("holders are everyone open on the market, read from the chain after the answer and kept", async () => {
  const kept = new Map();
  const store = { get: async (k) => kept.get(k) ?? null, set: async (k, v, o) => { if (o?.nx && kept.has(k)) return null; kept.set(k, v); return "OK"; }, del: async (k) => kept.delete(k) };
  const accounts = { A: positionBytes({ owner: OWNER, side: "long", entry: 50, size: 1000, collateral: 100, opened: 1797000000 }), B: positionBytes({ owner: OTHER, side: "short", entry: 60, size: 3000, collateral: 300, opened: 1797000100 }), C: positionBytes({ owner: OTHER, side: "long", entry: 55, size: 0, collateral: 0, opened: 1 }) };
  const rpc = async (method, params) => {
    if (method === "getProgramAccounts") {
      assert.deepEqual(params[1].filters, [{ dataSize: 216 }, { memcmp: { offset: 72, bytes: CUSTODIES.SOL } }]);
      return Object.entries(accounts).map(([pubkey, b]) => ({ pubkey, account: { data: [b.subarray(161, 169).toString("base64"), "base64"] } }));
    }
    return { value: params[0].map((k) => ({ data: [accounts[k].subarray(0, 177).toString("base64"), "base64"] })) };
  };
  const jobs = [];
  const fetchImpl = async (url) => (String(url).includes("/market-stats") ? reply({ price: "55" }) : reply({ topTradersByPnl: [], topTradersByVolume: [] }));
  const first = await marketHolders({ fetchImpl, market: "SOL", store, rpc, background: (w) => jobs.push(w), now: 1797500000000 });
  assert.equal(first.status, 200);
  assert.notEqual(first.body.everyone, true, "nothing read yet: the top traders answer");
  await Promise.all(jobs);
  const next = await marketHolders({ fetchImpl, market: "SOL", store, rpc, background: (w) => jobs.push(w), now: Date.now() });
  assert.equal(next.body.everyone, true);
  assert.equal(next.body.count, 2);
  assert.deepEqual(next.body.holders.map((h) => [h.address, h.side, h.size, h.leverage]), [[OTHER, "short", 3000, 10], [OWNER, "long", 1000, 10]]);
  assert.equal(next.body.holders[1].pnl, 100, "1000 long from 50 at 55");
  assert.deepEqual(next.body.longs, { count: 1, size: 1000 });
});
