import assert from "node:assert/strict";
import { test } from "node:test";

import { FUEL_USD, MIN_SOL, balanceOf, fuel, handleBets, mintFor, order, overview } from "../api/_bets.mjs";
import { JUPUSD, USDC } from "../api/_jupiter.mjs";
import { fromBase58 } from "../api/_solana-tx.mjs";

const OWNER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re";
const MAKER = "Grr9WnZdcetQywtFXog81UhqmnJyvFhb4AT3ipw44mZP";

/// The least a transaction can be and still name its signers, fee payer first.
function transaction(...signers) {
  const slots = Buffer.concat([Buffer.from([signers.length]), Buffer.alloc(64 * signers.length)]);
  const message = Buffer.concat([Buffer.from([signers.length, 0, 0, signers.length]), ...signers.map(fromBase58), Buffer.alloc(40)]);
  return Buffer.concat([slots, message]).toString("base64");
}

const up = { marketId: "POLY-7092085-0", title: "Up", status: "open", pricing: { buyYesPriceUsd: 190000, sellYesPriceUsd: 180000 } };
const down = { marketId: "POLY-7092085-1", title: "Down", status: "open", pricing: { buyYesPriceUsd: 830000, sellYesPriceUsd: 820000 } };

/// Jupiter as these routes see it. `asked` records every call so a test can say what wasn't made.
function jupiter({ sol = 0.03, usdc = 0, jupusd = 0, markets = [up, down], built = transaction(OWNER), quote = { transaction: transaction(MAKER, OWNER), requestId: "01a1e980-6bac-7758-ace3-6c7f72c88057", outAmount: "20458419", gasless: true } } = {}) {
  const asked = [];
  const fetchImpl = async (url, init = {}) => {
    const path = String(url).replace("https://api.jup.ag", "");
    asked.push({ path, body: init.body ? JSON.parse(init.body) : null });
    const answer = (json, status = 200) => ({ ok: status < 400, status, json: async () => json });
    if (path.startsWith("/ultra/v1/holdings/")) {
      return answer({ uiAmount: sol, tokens: { [USDC]: usdc ? [{ uiAmount: usdc }] : [], [JUPUSD]: jupusd ? [{ uiAmount: jupusd }] : [] } });
    }
    if (path.startsWith("/prediction/v1/positions?")) return answer({ data: [] });
    if (path.startsWith("/prediction/v1/events/")) return answer({ eventId: "POLY-1401805", markets });
    if (path === "/prediction/v1/orders") return answer({ transaction: built, txMeta: { lastValidBlockHeight: 42 }, order: { orderPubkey: "ord", positionPubkey: "pos", contracts: "24", orderCostUsd: "4890000", estimatedTotalFeeUsd: "107000" } });
    if (path.startsWith("/ultra/v1/order?")) return answer(quote);
    return answer({}, 404);
  };
  return { fetchImpl, asked, paths: () => asked.map((a) => a.path.split("?")[0]) };
}
const bet = { owner: OWNER, event: "1401805", market: "7092085", side: 0, usd: 5 };

test("the balance is one dollar figure, rounded down, and says whether it can bet yet", () => {
  assert.deepEqual(balanceOf({ sol: 0.0394059941, usdc: 3.80437, jupusd: 5.045375 }), { dollars: 8.84, sol: 0.039406, fuelled: true, canFuel: true });
  assert.deepEqual(balanceOf({ sol: 0, usdc: 1.2, jupusd: 0 }), { dollars: 1.2, sol: 0, fuelled: false, canFuel: false });
  assert.equal(balanceOf({ sol: MIN_SOL, usdc: 0, jupusd: 0 }).fuelled, true);
});

test("a bet spends winnings first and never splits across the two dollars", () => {
  assert.equal(mintFor({ usdc: 20, jupusd: 5 }, 5), JUPUSD);
  assert.equal(mintFor({ usdc: 20, jupusd: 4.99 }, 5), USDC);
  assert.equal(mintFor({ usdc: 3, jupusd: 3 }, 5), null);
});

test("the overview is the balance and the open bets", async () => {
  const out = await overview({ fetchImpl: jupiter({ usdc: 10 }).fetchImpl, owner: OWNER });
  assert.equal(out.status, 200);
  assert.deepEqual([out.body.balance.dollars, out.body.minimum, out.body.fuel, out.body.bets], [10, 5, FUEL_USD, []]);
  assert.equal((await overview({ fetchImpl: jupiter().fetchImpl, owner: "0xabc" })).status, 502);
});

test("a bet is built from the side Desk shows, paid from the dollar that covers it", async () => {
  const winnings = jupiter({ usdc: 20, jupusd: 6 });
  const out = await order({ fetchImpl: winnings.fetchImpl, ...bet });
  assert.equal(out.status, 200);
  assert.deepEqual([out.body.side, out.body.price, out.body.order.shares, out.body.order.cost, out.body.order.fee], ["Up", 0.19, 24, 4.89, 0.107]);
  const posted = winnings.asked.find((a) => a.path === "/prediction/v1/orders").body;
  assert.deepEqual(posted, { ownerPubkey: OWNER, marketId: "POLY-7092085-0", isYes: true, isBuy: true, depositAmount: "5000000", depositMint: JUPUSD });

  const deposited = jupiter({ usdc: 20, jupusd: 1 });
  await order({ fetchImpl: deposited.fetchImpl, ...bet, side: 1 });
  const second = deposited.asked.find((a) => a.path === "/prediction/v1/orders").body;
  assert.deepEqual([second.marketId, second.depositMint], ["POLY-7092085-1", USDC]);
});

test("a bet is refused before Jupiter builds anything when it can't go through", async () => {
  const refused = async (world, over = {}) => {
    const out = await order({ fetchImpl: world.fetchImpl, ...bet, ...over });
    assert.ok(!world.paths().includes("/prediction/v1/orders"), "no order was built");
    return [out.status, out.body.reason];
  };
  assert.deepEqual(await refused(jupiter({ usdc: 20 }), { side: 2 }), [400, "invalid"]);
  assert.deepEqual(await refused(jupiter({ usdc: 20 }), { usd: 4.99 }), [400, "minimum"]);
  assert.deepEqual(await refused(jupiter({ usdc: 20, sol: 0.011 })), [409, "fuel"]);
  assert.deepEqual(await refused(jupiter({ usdc: 3, jupusd: 3 })), [402, "funds"]);
  assert.deepEqual(await refused(jupiter({ usdc: 20, markets: [] })), [404, "unlisted"]);
  assert.deepEqual(await refused(jupiter({ usdc: 20, markets: [{ ...up, status: "closed" }, down] })), [409, "closed"]);
});

test("a built bet that doesn't ask for the owner's signature is never handed to the phone", async () => {
  const out = await order({ fetchImpl: jupiter({ usdc: 20, built: transaction(MAKER) }).fetchImpl, ...bet });
  assert.deepEqual([out.status, out.body.reason, out.body.transaction], [502, "unavailable", undefined]);
});

test("fuelling swaps a fixed amount into SOL, and only when someone else pays the fee", async () => {
  const empty = jupiter({ sol: 0, usdc: 20 });
  const out = await fuel({ fetchImpl: empty.fetchImpl, owner: OWNER });
  assert.equal(out.status, 200);
  assert.deepEqual([out.body.request, out.body.usd, out.body.sol], ["01a1e980-6bac-7758-ace3-6c7f72c88057", 1.5, 0.020458419]);
  const asked = new URLSearchParams(empty.asked.find((a) => a.path.startsWith("/ultra/v1/order?")).path.split("?")[1]);
  assert.deepEqual([asked.get("inputMint"), asked.get("amount"), asked.get("taker")], [USDC, "1500000", OWNER]);

  const reason = async (world) => (await fuel({ fetchImpl: world.fetchImpl, owner: OWNER })).body.reason;
  assert.equal(await reason(jupiter({ sol: 0.02, usdc: 20 })), "fuelled");
  assert.equal(await reason(jupiter({ sol: 0, usdc: 1 })), "funds");
  const quoted = { requestId: "01a1e980-6bac-7758-ace3-6c7f72c88057", outAmount: "20458419" };
  assert.equal(await reason(jupiter({ sol: 0, usdc: 20, quote: { ...quoted, transaction: transaction(MAKER, OWNER), gasless: false } })), "unavailable");
  assert.equal(await reason(jupiter({ sol: 0, usdc: 20, quote: { ...quoted, transaction: transaction(OWNER, MAKER), gasless: true } })), "unavailable");
  assert.equal(await reason(jupiter({ sol: 0, usdc: 20, quote: { ...quoted, transaction: transaction(MAKER), gasless: true } })), "unavailable");
});

test("the routes take the right method and are never cached", async () => {
  const respond = async (method, query, body) => {
    const res = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, status(code) { this.code = code; return this; }, json(value) { this.body = value; return this; } };
    await handleBets({ method, query, body }, res, { fetchImpl: jupiter({ usdc: 20 }).fetchImpl });
    return res;
  };
  assert.equal((await respond("POST", { view: "bets", owner: OWNER })).code, 405);
  assert.equal((await respond("GET", { view: "bet-order" })).code, 405);
  const seen = await respond("GET", { view: "bets", owner: OWNER });
  assert.deepEqual([seen.code, seen.headers["Cache-Control"], seen.body.balance.dollars], [200, "no-store", 20]);
  const built = await respond("POST", { view: "bet-order" }, bet);
  assert.deepEqual([built.code, built.body.side], [200, "Up"]);
  assert.equal((await respond("POST", { view: "bet-send" }, { transaction: "nope" })).code, 400);
  assert.equal((await respond("GET", { view: "bet-nothing" })).code, 404);
});
