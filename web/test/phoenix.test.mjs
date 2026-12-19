import assert from "node:assert/strict";
import { test } from "node:test";

import { BUILDER, EMBER, EMBER_AUTHORITY, FLIGHT, PHOENIX, aboutMarket, close, handlePhoenix, kindOf, marketTraders, open, phoenixCycles, phoenixRefusal, poolOf, quote, summarizeMarket, weekByMarket } from "../api/_phoenix.mjs";
import { compileTransaction } from "../api/_solana-tx.mjs";

const OWNER = "9VvSdwH2HaHgjMfwkXRU8AvY1Ax9FzHShtRfbrP3zx8K";
const OTHER = "G1ETRKzCnWB5Moa78Vph6pu5SZynbJQNW3a1y2xLegR";
const ONBOARDER = "EzkM8YbCkBLaCqX2cdxtMyxfTLpKui3mWQWnhe5w2P4Z";
const BLOCKHASH = "4NCYB3kRT8sCNodPNuCZo8VUh4xqpBQxsxed2wd9xaD4";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SYSTEM = "11111111111111111111111111111111";
const ix = (programId, keys, data = [0]) => ({ programId, keys: keys.map(([pubkey, isSigner = false, isWritable = false]) => ({ pubkey, isSigner, isWritable })), data: Uint8Array.from(data) });
const tx = (instructions, payer = OWNER) => compileTransaction({ payer, blockhash: BLOCKHASH, instructions }).toString("base64");

// SOL as Phoenix listed it on 1 Dec 2026: 25x top tier, maintenance 50% of initial margin.
const SOL = summarizeMarket(
  { symbol: "SOL", marketStatus: "active", metadata: { name: "Solana", assetClass: "crypto", classifications: ["solana", "l1"] }, leverageTiers: [{ maxLeverage: 25 }], riskFactors: { maintenanceBps: 5000 }, baseLotsDecimals: 2, takerFee: 0.00035 },
  { mark_price: 73.7, prev_day_mark_price: 70.89, day_volume_usd: 3_029_294, open_interest: 28_944, eight_hour_funding_rate: 0.01 },
);

test("markets are named by kind, with leverage capped at Desk's 50x", () => {
  assert.deepEqual([SOL.kind, SOL.maxLeverage, SOL.maintenance, SOL.change, SOL.builderFee], ["crypto", 25, 0.02, 3.96, 0.0006]);
  assert.equal(kindOf({ metadata: { assetClass: "equities" } }), "stock");
  assert.equal(kindOf({ metadata: { assetClass: "commodities" } }), "commodity");
  assert.equal(kindOf({ metadata: { assetClass: null, classifications: ["fx"] } }), "fx");
  const fx = summarizeMarket({ symbol: "EURUSD", marketStatus: "active", metadata: {}, leverageTiers: [{ maxLeverage: 100 }], riskFactors: { maintenanceBps: 5000 }, baseLotsDecimals: 1 }, { mark_price: 1.05 });
  assert.equal(fx.maxLeverage, 50);
});

test("the liquidation price matches Phoenix's own estimate for the same trade", () => {
  // Phoenix answered 66.5 (long) and 80.6078 (short) for 1 SOL on $10 at a 73.70 mark.
  const long = quote(SOL, { side: "long", usd: 10, leverage: 7.37 });
  const short = quote(SOL, { side: "short", usd: 10, leverage: 7.37 });
  assert.equal(long.quantity, 1);
  assert.ok(Math.abs(long.liquidation - 66.5) < 0.01, `long ${long.liquidation}`);
  assert.ok(Math.abs(short.liquidation - 80.6078) < 0.01, `short ${short.liquidation}`);
  assert.ok(Math.abs(long.fees.desk - 73.7 * 0.0006) < 1e-9);
  // Sizes are whole lots, never more than was asked.
  assert.equal(quote(SOL, { side: "long", usd: 10, leverage: 3.7 }).quantity, 0.5);
});

test("a Phoenix step is signed only when every instruction stays with the owner", () => {
  const phoenix = ix(PHOENIX, [[OWNER, true, true]]);
  const ember = ix(EMBER, [[OWNER, true], [EMBER_AUTHORITY]]);
  const flight = ix(FLIGHT, [[BUILDER.authority], [OWNER, true]]);
  const ownAccount = ix(ATA, [[OWNER, true, true], ["rXeSZMhn2r3yW9StNXwzWfiZfWt1BHN5oJcZXdz8bYw", false, true], [OWNER]], [1]);
  const approve = ix(TOKEN, [["3BSjYH68XBTxWZ69NFQ2bz4ub51RKoot76iEc82aKzR7", false, true], [EMBER_AUTHORITY], [OWNER, true]], [4, 1, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(phoenixRefusal(tx([ownAccount, ember, phoenix]), OWNER), null, "deposit");
  assert.equal(phoenixRefusal(tx([ownAccount, approve, phoenix, ember]), OWNER), null, "withdraw");
  assert.equal(phoenixRefusal(tx([phoenix, flight]), OWNER), null, "order");

  assert.match(phoenixRefusal(tx([phoenix], OTHER), OWNER), /doesn't pay/);
  assert.match(phoenixRefusal(tx([ix(TOKEN, [["3BSjYH68XBTxWZ69NFQ2bz4ub51RKoot76iEc82aKzR7", false, true], [OTHER, false, true], [OWNER, true]], [3, 1, 0, 0, 0, 0, 0, 0, 0]), phoenix]), OWNER), /moves tokens/, "a transfer");
  assert.match(phoenixRefusal(tx([ix(TOKEN, [["3BSjYH68XBTxWZ69NFQ2bz4ub51RKoot76iEc82aKzR7", false, true], [OTHER], [OWNER, true]], [4, 1, 0, 0, 0, 0, 0, 0, 0]), phoenix]), OWNER), /moves tokens/, "an approval to anyone but Ember");
  assert.match(phoenixRefusal(tx([ix(SYSTEM, [[OWNER, true, true], [OTHER, false, true]], [2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]), phoenix]), OWNER), /calls 1111/);
  assert.match(phoenixRefusal(tx([ix(ATA, [[OWNER, true, true], ["rXeSZMhn2r3yW9StNXwzWfiZfWt1BHN5oJcZXdz8bYw", false, true], [OTHER]], [1]), phoenix]), OWNER), /isn't the owner's/);
  assert.match(phoenixRefusal(tx([ix(COMPUTE, [], [2])]), OWNER), /doesn't act/);

  // Registration is co-signed by Phoenix's onboarder, and by nobody else.
  const registering = tx([phoenix, ix(PHOENIX, [[ONBOARDER, true], [OWNER]])]);
  assert.match(phoenixRefusal(registering, OWNER), /someone else/);
  assert.equal(phoenixRefusal(registering, OWNER, { onboarder: ONBOARDER }), null);
  assert.match(phoenixRefusal(registering, OWNER, { onboarder: OTHER }), /someone else/);
});
const COMPUTE = "ComputeBudget111111111111111111111111111111";

/// A Phoenix that answers from memory, for the steps of opening and closing.
function phoenixApi({ registered = true, idle = 0, positions = [] } = {}) {
  const calls = [];
  const markets = [{ symbol: "SOL", marketStatus: "active", metadata: { name: "Solana", assetClass: "crypto" }, leverageTiers: [{ maxLeverage: 25 }], riskFactors: { maintenanceBps: 5000 }, baseLotsDecimals: 2, takerFee: 0.00035 }];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, body: init.body ? JSON.parse(init.body) : null });
    const reply = (json, status = 200) => ({ ok: status < 300, status, json: async () => json });
    if (url.endsWith("/v1/view/exchange/markets")) return reply(markets);
    if (url.endsWith("/v1/markets/stats/latest")) return reply({ markets: [{ symbol: "SOL", mark_price: 73.7, prev_day_mark_price: 70 }] });
    if (url.includes("/v1/trader/state/")) {
      return reply({ snapshot: {
        capabilities: { state: registered ? "cold" : "uninitialized" },
        subaccounts: registered ? [
          { subaccountIndex: 0, margin: { withdrawableQuoteCollateral: { ui: String(idle) } }, positions: [] },
          ...positions.map((p, i) => ({ subaccountIndex: i + 1, margin: { portfolioValue: { ui: "10.5" }, positions: { [p.symbol]: { liquidationPrice: { ui: "56" } } } }, positions: [{ symbol: p.symbol, basePositionLots: String(p.lots), entryPriceUsd: "73" }] })),
        ] : [],
      } });
    }
    if (url.endsWith("/v1/exchange/build-register-ixs")) return reply({ traderOnboarder: ONBOARDER, instructions: [{ programId: PHOENIX, keys: [{ pubkey: OWNER, isSigner: true, isWritable: true }], data: [1] }, { programId: PHOENIX, keys: [{ pubkey: ONBOARDER, isSigner: true, isWritable: false }, { pubkey: OWNER, isSigner: false, isWritable: false }], data: [2] }] });
    if (url.endsWith("/v1/ix/place-isolated-market-order-enhanced")) return reply({ estimatedLiquidationPriceUsd: 56.29, instructions: [{ programId: PHOENIX, keys: [{ pubkey: OWNER, isSigner: true, isWritable: true }], data: [3] }, { programId: FLIGHT, keys: [{ pubkey: BUILDER.authority, isSigner: false, isWritable: false }, { pubkey: OWNER, isSigner: true, isWritable: false }], data: [4] }] });
    throw new Error(`unexpected ${url}`);
  };
  const rpc = async (method) => (method === "getLatestBlockhash" ? { value: { blockhash: BLOCKHASH } } : null);
  return { calls, fetchImpl, rpc };
}

test("opening walks register, then the order, each step built only when the one before it has landed", async () => {
  let api = phoenixApi({ registered: false });
  let out = await open({ ...api, owner: OWNER, symbol: "SOL", side: "long", usd: 10, leverage: 3 });
  assert.deepEqual([out.status, out.body.step, out.body.onboarder], [200, "register", ONBOARDER]);

  api = phoenixApi({ idle: 25 });
  out = await open({ ...api, owner: OWNER, symbol: "SOL", side: "long", usd: 10, leverage: 3 });
  assert.equal(out.body.step, "order");
  assert.equal(out.body.quote.liquidation, 56.29, "Phoenix's own estimate wins once it has built the order");
  const order = api.calls.find((c) => c.url.endsWith("place-isolated-market-order-enhanced")).body;
  assert.deepEqual([order.side, order.quantity, order.transferAmount, order.flightBuilderAuthority, order.flightFeeCollectorTrader], ["bid", 0.4, 10_000_000, BUILDER.authority, BUILDER.trader]);

  const refusals = await Promise.all([
    open({ ...api, owner: OWNER, symbol: "SOL", side: "long", usd: 4, leverage: 3 }),
    open({ ...api, owner: OWNER, symbol: "SOL", side: "long", usd: 10, leverage: 26 }),
    open({ ...api, owner: OWNER, symbol: "DOGE", side: "long", usd: 10, leverage: 3 }),
    open({ ...api, owner: "nope", symbol: "SOL", side: "long", usd: 10, leverage: 3 }),
  ]);
  assert.deepEqual(refusals.map((r) => r.body.reason), ["small", "leverage", "missing", "invalid"]);
});

test("closing sells the isolated position, then sends what it freed back to the wallet", async () => {
  let api = phoenixApi({ positions: [{ symbol: "SOL", lots: 40 }] });
  let out = await close({ ...api, owner: OWNER, symbol: "SOL" });
  assert.equal(out.body.step, "close");
  const order = api.calls.find((c) => c.url.endsWith("place-isolated-market-order-enhanced")).body;
  assert.deepEqual([order.side, order.quantity, order.isReduceOnly], ["ask", 0.4, true]);

  api = phoenixApi({ idle: 0 });
  out = await close({ ...api, owner: OWNER, symbol: "SOL" });
  assert.equal(out.body.step, "done");
});

test("the route answers GETs and POSTs only where each belongs", async () => {
  const api = phoenixApi();
  const res = { code: 0, body: null, headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await handlePhoenix({ method: "GET", query: { view: "phx-open" }, body: {} }, res, { fetchImpl: api.fetchImpl });
  assert.equal(res.code, 405);
  await handlePhoenix({ method: "GET", query: { view: "phx-markets" } }, res, { fetchImpl: api.fetchImpl });
  assert.deepEqual([res.code, res.body.markets[0].symbol, res.body.minimum], [200, "SOL", 5]);
});

// TSLA as Phoenix listed it on 1 Dec 2026.
const TSLA = {
  symbol: "TSLA", marketStatus: "active", baseLotsDecimals: 3, takerFee: 0.00035, makerFee: 0.00005, fundingIntervalSeconds: 3600,
  openInterestCapBaseLots: "13602112", commodityMetadata: { isAfterHours: false },
  metadata: { name: "Tesla", assetClass: "equities", description: "TSLA-PERP tracks the value of 1 share of common stock in Tesla, Inc.", calendar: { nextMarketTransitionUtc: "2026-12-05T01:00:00Z" } },
  leverageTiers: [{ maxLeverage: 20, maxSizeBaseLots: 13602112 }, { maxLeverage: 1, maxSizeBaseLots: 13602113 }], riskFactors: { maintenanceBps: 5000 },
};

test("a market's page says what it is, how it is priced and what holding it costs", () => {
  const about = aboutMarket(TSLA, { mark_price: 423.16, oracle_price: 423.08, open_interest: 524.947, day_volume_usd: 152_745.7, current_funding_rate: 0.0007, eight_hour_funding_rate: 0.0056, annualized_funding_rate: 6.21 });
  assert.deepEqual([about.kind, about.name, about.maxLeverage, about.maintenance, about.makerFee, about.deskFee], ["stock", "Tesla", 20, 0.025, 0.00005, 0.0006]);
  assert.match(about.pricing, /24\/5/);
  assert.equal(about.openInterest, Math.round(524.947 * 423.16));
  assert.equal(about.openInterestCap, Math.round(13602.112 * 423.16));
  assert.equal(about.nextSession, Date.parse("2026-12-05T01:00:00Z"));
  assert.deepEqual(about.funding, { hourly: 0.0007, eightHours: 0.0056, yearly: 6.21 });
  // Phoenix allows 100x on EURUSD; Desk caps it at 50 and says what Phoenix allows.
  const fx = aboutMarket({ ...TSLA, symbol: "EURUSD", metadata: { classifications: ["fx"] }, leverageTiers: [{ maxLeverage: 100 }] }, { mark_price: 1.087 });
  assert.deepEqual([fx.kind, fx.maxLeverage, fx.phoenixMaxLeverage, fx.nextSession], ["fx", 50, 100, null]);
});

test("each market's week is ranked from the busiest traders' own fills", () => {
  const ui = (n) => ({ ui: String(n) });
  const entries = [
    { userPubkey: OWNER, pnl7d: ui(500), volume30d: ui(10) },
    { userPubkey: OTHER, pnl7d: ui(-5), volume30d: ui(9_000_000) },
    { userPubkey: "not-a-wallet", pnl7d: ui(9_999), volume30d: ui(9_999) },
  ];
  assert.deepEqual(poolOf(entries, { each: 1 }).sort(), [OTHER, OWNER].sort());

  const now = Date.parse("2026-12-01T22:00:00Z");
  const fill = (symbol, pnl, fees, quote, at = "2026-11-30T10:00:00Z") => ({ marketSymbol: symbol, realizedPnl: String(pnl), fees: String(fees), virtualQuoteLotsDelta: String(quote), timestamp: at });
  const markets = weekByMarket([
    [OWNER, [fill("SOL", 100, 2, -5000), fill("SOL", 0, 1, 2500), fill("TSLA", 40, 0.5, 900), fill("SOL", 999, 0, 1, "2026-11-20T10:00:00Z")]],
    [OTHER, [fill("SOL", 300, 3, 12_000)]],
  ], { now });
  assert.deepEqual(markets.SOL.map((t) => [t.owner, t.pnl, t.volume, t.fills]), [[OTHER, 297, 12_000, 1], [OWNER, 97, 7_500, 2]]);
  assert.deepEqual(markets.TSLA.map((t) => [t.owner, t.pnl]), [[OWNER, 39.5]]);
});

test("a market's traders are built once in the background, then read from what was kept", async () => {
  const kv = new Map();
  const store = { get: async (k) => kv.get(k) ?? null, set: async (k, v, o) => (o?.nx && kv.has(k) ? null : (kv.set(k, v), "OK")), del: async (k) => kv.delete(k) };
  const started = [];
  const first = await marketTraders({ store, symbol: "SOL", background: (work) => started.push(work), fetchImpl: async () => ({ ok: false, status: 500, json: async () => null }) });
  assert.deepEqual([first.building, started.length], [true, 1]);
  const again = await marketTraders({ store, symbol: "SOL", background: (work) => started.push(work) });
  assert.deepEqual([again.building, started.length], [true, 1], "one build at a time");
  await Promise.allSettled(started);
  kv.set("swr:phx-market-boards:1", JSON.stringify({ at: Date.now(), value: { at: 1, read: 70, markets: { SOL: [{ owner: OWNER, pnl: 5, volume: 10, fills: 1 }] } } }));
  const read = await marketTraders({ store, symbol: "SOL", background: () => {} });
  assert.deepEqual([read.building, read.traders.length, read.basis.traders], [false, 1, 70]);
  assert.deepEqual((await marketTraders({ store, symbol: "TSLA", background: () => {} })).traders, []);
});

test("Phoenix fills become positions per market and sub-account: from flat back to flat, a flip closing one and opening the next", () => {
  const f = (at, before, after, quote, pnl = "0", subaccountIndex = 0, marketSymbol = "SOL") => ({ marketSymbol, subaccountIndex, timestamp: new Date(at * 1000).toISOString(), baseLotsBefore: String(before), baseLotsAfter: String(after), virtualQuoteLotsDelta: String(quote), price: "100", realizedPnl: pnl, fees: "1", signature: `s${at}` });
  const { closed, open } = phoenixCycles([f(30, 15, -5, 2000, "40"), f(10, 0, 10, -1000), f(20, 10, 15, -500), f(15, 0, 3, -300, "0", 2)]);
  assert.deepEqual(closed.map((c) => [c.side, c.openedAt, c.closedAt, c.pnl]), [["long", 10_000, 30_000, 37]]);
  assert.deepEqual(closed[0].fills.map((x) => [x.label, x.side, x.usd]), [["Opened", "buy", 1000], ["Added", "buy", 500], ["Closed", "sell", 1500]]);
  assert.deepEqual(open.map((c) => [c.market, c.subaccount, c.side, c.fills[0].usd]).sort(), [["SOL", 0, "short", 500], ["SOL", 2, "long", 300]]);
});
