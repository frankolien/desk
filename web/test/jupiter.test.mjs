import assert from "node:assert/strict";
import { test } from "node:test";

import { buildClaim, buildOrder, jupiterEvent, orderState, positions, resolveSide, sidesOf } from "../api/_jupiter.mjs";

const OWNER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re";
const binary = { marketId: "POLY-7043499", title: "↑ 67,500", status: "open", pricing: { buyYesPriceUsd: 650000, sellYesPriceUsd: 640000, buyNoPriceUsd: 360000, sellNoPriceUsd: 350000 } };
const up = { marketId: "POLY-7087575-0", title: "Up", status: "open", pricing: { buyYesPriceUsd: 300000, sellYesPriceUsd: 290000, buyNoPriceUsd: 0, sellNoPriceUsd: 0 } };
const down = { marketId: "POLY-7087575-1", title: "Down", status: "open", pricing: { buyYesPriceUsd: 710000, sellYesPriceUsd: 700000 } };
const answering = (status, json) => async () => ({ ok: status < 400, status, json: async () => json });

test("a Yes/No market is one Jupiter market with two sides; named sides are a market each", () => {
  assert.deepEqual(sidesOf(binary).map((s) => [s.marketId, s.isYes, s.label, s.buy, s.sell]), [["POLY-7043499", true, "Yes", 0.65, 0.64], ["POLY-7043499", false, "No", 0.36, 0.35]]);
  assert.deepEqual(sidesOf(up).map((s) => [s.marketId, s.isYes, s.label, s.buy]), [["POLY-7087575-0", true, "Up", 0.3]]);
});

test("Desk's market id and side index find the Jupiter side to buy", () => {
  const event = { markets: [binary, up, down] };
  assert.deepEqual([resolveSide(event, "7087575", 1).marketId, resolveSide(event, "7087575", 1).isYes, resolveSide(event, "7087575", 1).buy], ["POLY-7087575-1", true, 0.71]);
  assert.deepEqual([resolveSide(event, 7043499, 1).marketId, resolveSide(event, 7043499, 1).isYes], ["POLY-7043499", false]);
  assert.equal(resolveSide(event, "999", 0), null);
});

test("an event is read under Polymarket's id", async () => {
  const seen = [];
  const fetchImpl = async (url, init) => { seen.push([url, init.headers["x-api-key"]]); return { ok: true, status: 200, json: async () => ({ eventId: "POLY-1399890", markets: [up, down] }) }; };
  const event = await jupiterEvent({ fetchImpl, polymarketEventId: "1399890", apiKey: "k" });
  assert.equal(event.markets.length, 2);
  assert.deepEqual(seen, [["https://api.jup.ag/prediction/v1/events/POLY-1399890?includeMarkets=true", "k"]]);
  assert.equal(await jupiterEvent({ fetchImpl, polymarketEventId: "abc" }), null);
});

test("an order is built in micro-dollars of USDC and comes back as a transaction to sign", async () => {
  let sent;
  const fetchImpl = async (url, init) => { sent = [url, init.method, JSON.parse(init.body)]; return { ok: true, status: 200, json: async () => ({ transaction: "AQAB", txMeta: { blockhash: "h", lastValidBlockHeight: 42 }, order: { orderPubkey: "ord", positionPubkey: "pos", contracts: "16", orderCostUsd: "4800000", estimatedTotalFeeUsd: "70000" } }) }; };
  const out = await buildOrder({ fetchImpl, owner: OWNER, marketId: "POLY-7087575-0", usd: 5 });
  assert.equal(out.status, 200);
  assert.deepEqual(sent, ["https://api.jup.ag/prediction/v1/orders", "POST", { ownerPubkey: OWNER, marketId: "POLY-7087575-0", isYes: true, isBuy: true, depositAmount: "5000000", depositMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }]);
  assert.deepEqual(out.body, { transaction: "AQAB", lastValidBlockHeight: 42, order: { id: "ord", position: "pos", shares: 16, cost: 4.8, fee: 0.07 } });
});

test("an order is refused before Jupiter is asked when it can't be valid", async () => {
  const never = async () => { throw new Error("should not be called"); };
  assert.equal((await buildOrder({ fetchImpl: never, owner: "0xabc", marketId: "POLY-1-0", usd: 5 })).body.reason, "invalid");
  assert.equal((await buildOrder({ fetchImpl: never, owner: OWNER, marketId: "KALSHI-1", usd: 5 })).body.reason, "invalid");
  assert.equal((await buildOrder({ fetchImpl: never, owner: OWNER, marketId: "POLY-1-0", usd: 4.99 })).body.reason, "minimum");
});

test("an empty wallet is told so, and other refusals pass Jupiter's words on", async () => {
  const broke = await buildOrder({ fetchImpl: answering(400, { code: "INSUFFICIENT_FUNDS", message: "Insufficient funds" }), owner: OWNER, marketId: "POLY-1-0", usd: 5 });
  assert.deepEqual([broke.status, broke.body.reason], [402, "funds"]);
  const closed = await buildOrder({ fetchImpl: answering(400, { code: "MARKET_CLOSED", message: "Market is closed" }), owner: OWNER, marketId: "POLY-1-0", usd: 5 });
  assert.deepEqual([closed.status, closed.body.error], [502, "Market is closed"]);
  const down_ = await buildOrder({ fetchImpl: async () => { throw new Error("net"); }, owner: OWNER, marketId: "POLY-1-0", usd: 5 });
  assert.equal(down_.body.reason, "unreachable");
});

test("positions come back in dollars", async () => {
  const row = { pubkey: "pos", marketId: "POLY-7087575-0", isYes: true, contracts: "16", totalCostUsd: "4800000", valueUsd: "5600000", pnlUsd: "800000", payoutUsd: "16000000", claimable: false, claimed: false, eventId: "POLY-1408030", eventMetadata: { title: "Bitcoin Up or Down", imageUrl: "https://img/btc.png" }, marketMetadata: { title: "Up", closeTime: 1795209600 } };
  const out = await positions({ fetchImpl: answering(200, { data: [row] }), owner: OWNER });
  assert.deepEqual(out.body.positions, [{ id: "pos", marketId: "POLY-7087575-0", isYes: true, title: "Bitcoin Up or Down", side: "Up", outcome: "", event: "1408030", image: "https://img/btc.png", shares: 16, cost: 4.8, value: 5.6, pnl: 0.8, payout: 16, claimable: false, claimed: false, closes: 1795209600 }]);
  assert.equal((await positions({ fetchImpl: answering(200, {}), owner: "nope" })).status, 400);
  const filled = await positions({ fetchImpl: answering(200, { data: [{ ...row, contracts: "5", contractsDecimal: "5.03" }] }), owner: OWNER });
  assert.equal(filled.body.positions[0].shares, 5.03);
});

test("a Yes/No position names its answer and its side", async () => {
  const row = { pubkey: "pos", marketId: "POLY-559661", isYes: false, contracts: "10", eventMetadata: { eventId: "POLY-30829", title: "Democratic Presidential Nominee 2028" }, marketMetadata: { title: "Jon Ossoff" } };
  const [bet] = (await positions({ fetchImpl: answering(200, { data: [row] }), owner: OWNER })).body.positions;
  assert.deepEqual([bet.side, bet.outcome, bet.event, bet.image], ["No", "Jon Ossoff", "30829", null]);
  const lone = (await positions({ fetchImpl: answering(200, { data: [{ ...row, isYes: true, marketMetadata: { title: "Democratic Presidential Nominee 2028" } }] }), owner: OWNER })).body.positions[0];
  assert.deepEqual([lone.side, lone.outcome], ["Yes", ""]);
});

test("a settled position's payout comes back as a transaction to sign", async () => {
  const POSITION = "9vTuDjSCKnb3DJHZzVELaaYQsQNJYrUiPZbhmiJzC8qf";
  let asked;
  const fetchImpl = async (url, init) => { asked = { url, init }; return { ok: true, status: 200, json: async () => ({ transaction: "AQAB", txMeta: { lastValidBlockHeight: 42 }, position: { payoutAmountUsd: "5030000" } }) }; };
  const out = await buildClaim({ fetchImpl, owner: OWNER, positionId: POSITION });
  assert.equal(asked.url, `https://api.jup.ag/prediction/v1/positions/${POSITION}/claim`);
  assert.deepEqual([asked.init.method, JSON.parse(asked.init.body)], ["POST", { ownerPubkey: OWNER }]);
  assert.deepEqual(out.body, { transaction: "AQAB", lastValidBlockHeight: 42, payout: 5.03 });
  const early = await buildClaim({ fetchImpl: answering(400, { message: "Position is not claimable" }), owner: OWNER, positionId: POSITION });
  assert.deepEqual([early.status, early.body.error], [502, "Position is not claimable"]);
  assert.equal((await buildClaim({ fetchImpl, owner: OWNER, positionId: "nope" })).status, 400);
});

test("an order is done once it is filled, failed or closed, however much of it filled", () => {
  assert.equal(orderState({ status: "created", latestEventType: "order_created" }), "pending");
  assert.equal(orderState({ status: "partially_filled", latestEventType: "order_filled" }), "pending");
  assert.equal(orderState({ status: "partially_filled", latestEventType: "order_closed" }), "filled", "the keeper closed it: the rest came back");
  assert.equal(orderState({ status: "filled", latestEventType: "order_closed" }), "filled");
  assert.equal(orderState({ status: "created", latestEventType: "order_closed" }), "failed", "closed with nothing filled");
  assert.equal(orderState({ status: "failed" }), "failed");
  assert.equal(orderState(null), "pending");
});
