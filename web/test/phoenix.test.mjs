import assert from "node:assert/strict";
import { test } from "node:test";

import { BUILDER, EMBER, EMBER_AUTHORITY, FLIGHT, PHOENIX, close, handlePhoenix, kindOf, open, phoenixRefusal, quote, summarizeMarket } from "../api/_phoenix.mjs";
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
