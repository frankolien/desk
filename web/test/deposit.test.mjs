import assert from "node:assert/strict";
import { test } from "node:test";

import { AUSD, MONAD, SOLANA, SOLANA_USDC, depositActivity, depositAddress, quoteBody, summarizeDeposit } from "../api/_deposit.mjs";
import { createHandler } from "../api/relay-quote.mjs";
import { memoryStore } from "../api/_store.mjs";

const WALLET = "0xAbCdEf0123456789aBCdef0123456789AbCdEf01";
const EVM_DEPOSIT = "0xc91317d1939d696f68773fb1267020da8110b9b8";
const SOL_DEPOSIT = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

const relayQuote = (address, { chainId = MONAD, currency = AUSD, recipient = WALLET } = {}) => async (url, init) => {
  relayQuote.calls.push({ url, body: JSON.parse(init.body) });
  return new Response(JSON.stringify({
    steps: [{ id: "deposit", depositAddress: address, requestId: "0x" + "1".repeat(64) }],
    details: { recipient, currencyOut: { currency: { chainId, address: currency } } },
  }));
};
relayQuote.calls = [];

test("the quote asks for a reusable address that lands AUSD and a little MON in the wallet", () => {
  const evm = quoteBody("evm", WALLET);
  assert.equal(evm.useDepositAddress, true);
  assert.equal(evm.strict, undefined, "an open address takes every later deposit");
  assert.equal(evm.destinationChainId, MONAD);
  assert.equal(evm.destinationCurrency, AUSD);
  assert.equal(evm.recipient, WALLET);
  assert.equal(evm.refundTo, WALLET, "EVM refunds go to the wallet's own address on the origin chain");
  assert.equal(evm.topupGas, true);
  assert.equal(evm.topupGasAmount, "100000");
  const sol = quoteBody("solana", WALLET);
  assert.equal(sol.refundTo, "11111111111111111111111111111111", "Solana refunds go back to the sender");
  assert.equal(sol.recipient, WALLET);
});

test("an address is made once per wallet and family, then kept", async () => {
  const store = memoryStore();
  relayQuote.calls = [];
  const first = await depositAddress({ store, wallet: WALLET, family: "evm", fetchImpl: relayQuote(EVM_DEPOSIT) });
  assert.equal(first.status, 200);
  assert.equal(first.body.address, EVM_DEPOSIT);
  const again = await depositAddress({ store, wallet: WALLET, family: "evm", fetchImpl: async () => { throw new Error("not asked twice"); } });
  assert.equal(again.body.address, EVM_DEPOSIT);
  const sol = await depositAddress({ store, wallet: WALLET, family: "solana", fetchImpl: relayQuote(SOL_DEPOSIT) });
  assert.equal(sol.body.address, SOL_DEPOSIT);
  assert.equal(relayQuote.calls.length, 2);
});

test("an address that would deliver anywhere else is refused, not kept", async () => {
  const store = memoryStore();
  const elsewhere = [
    relayQuote(EVM_DEPOSIT, { chainId: 8453 }),
    relayQuote(EVM_DEPOSIT, { currency: "0x" + "9".repeat(40) }),
    relayQuote(EVM_DEPOSIT, { recipient: "0x" + "2".repeat(40) }),
    relayQuote("not-an-address"),
  ];
  for (const fetchImpl of elsewhere) {
    const out = await depositAddress({ store, wallet: WALLET, family: "evm", fetchImpl });
    assert.equal(out.status, 502);
  }
  assert.equal(await store.get(`deposit1:evm:${WALLET.toLowerCase()}`), null);
  assert.equal((await depositAddress({ store, wallet: "nope", family: "evm" })).status, 400);
  assert.equal((await depositAddress({ store, wallet: WALLET, family: "bitcoin" })).status, 400);
});

const OWNER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re";

test("given the account's Solana address, money lands there as USDC", async () => {
  const evm = quoteBody("evm", WALLET, OWNER);
  assert.deepEqual([evm.destinationChainId, evm.destinationCurrency, evm.recipient, evm.refundTo], [SOLANA, SOLANA_USDC, OWNER, WALLET]);
  assert.equal(evm.topupGas, undefined, "no MON top-up when nothing lands on Monad");
  const sol = quoteBody("solana", WALLET, OWNER);
  assert.equal(sol.originCurrency, "11111111111111111111111111111111", "SOL is what the Solana address converts");
  assert.equal(sol.recipient, OWNER);

  const store = memoryStore();
  const out = await depositAddress({ store, wallet: WALLET, family: "evm", to: OWNER,
    fetchImpl: relayQuote(EVM_DEPOSIT, { chainId: SOLANA, currency: SOLANA_USDC, recipient: OWNER }) });
  assert.equal(out.status, 200);
  assert.deepEqual([out.body.address, out.body.to, out.body.lands], [EVM_DEPOSIT, OWNER, "solana"]);
  const again = await depositAddress({ store, wallet: WALLET, family: "evm", to: OWNER, fetchImpl: async () => { throw new Error("kept"); } });
  assert.equal(again.body.address, EVM_DEPOSIT);

  // One that would pay someone else's Solana address, or land as AUSD, is refused.
  const wrong = await depositAddress({ store: memoryStore(), wallet: WALLET, family: "evm", to: OWNER,
    fetchImpl: relayQuote(EVM_DEPOSIT, { chainId: SOLANA, currency: SOLANA_USDC, recipient: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU" }) });
  assert.notEqual(wrong.body.to, OWNER);
  assert.equal((await depositAddress({ store, wallet: WALLET, family: "evm", to: "0xnot-solana" })).status, 400);
});

test("when Relay won't land it on Solana, the Monad address is used instead", async () => {
  const store = memoryStore();
  let asked = 0;
  const fetchImpl = async (url, init) => {
    asked++;
    const body = JSON.parse(init.body);
    if (body.destinationChainId === SOLANA) return new Response(JSON.stringify({ message: "This request is missing an api key" }), { status: 401 });
    return relayQuote(SOL_DEPOSIT)(url, init);
  };
  const out = await depositAddress({ store, wallet: WALLET, family: "solana", to: OWNER, fetchImpl });
  assert.deepEqual([out.status, out.body.address, out.body.lands], [200, SOL_DEPOSIT, "monad"]);
  assert.equal(asked, 2);
});

test("activity covers both the Solana-landing address and the older Monad one", async () => {
  const store = memoryStore();
  await depositAddress({ store, wallet: WALLET, family: "evm", fetchImpl: relayQuote(EVM_DEPOSIT) });
  const NEW = "0xa7a5850534b841bd9a6a78fccefd31bf14d0aca8";
  await depositAddress({ store, wallet: WALLET, family: "evm", to: OWNER, fetchImpl: relayQuote(NEW, { chainId: SOLANA, currency: SOLANA_USDC, recipient: OWNER }) });
  const seen = [];
  const fetchImpl = async (url) => {
    const address = new URL(url).searchParams.get("depositAddress");
    seen.push(address);
    const at = address === NEW ? "2026-12-01T10:00:00.000Z" : "2026-11-15T10:00:00.000Z";
    return new Response(JSON.stringify({ requests: [{ ...REQUEST, id: address, createdAt: at }] }));
  };
  const out = await depositActivity({ store, fetchImpl, wallet: WALLET, family: "evm", to: OWNER, apiKey: "k" });
  assert.deepEqual(seen.sort(), [EVM_DEPOSIT, NEW].sort());
  assert.deepEqual(out.body.deposits.map((d) => d.id), [NEW, EVM_DEPOSIT], "newest first");
});

const REQUEST = {
  id: "0xabc", status: "success", createdAt: "2026-11-15T10:00:00.000Z", supersededByRequestId: null,
  depositAddress: { address: EVM_DEPOSIT, depositTxHash: "0xin" },
  data: {
    outTxs: [{ txHash: "0xout" }],
    route: { actual: {
      origin: { inputCurrency: { currency: { chainId: 8453, symbol: "USDC" }, amountFormatted: "15.0", amountUsd: "14.99" } },
      destination: { outputCurrency: { currency: { chainId: MONAD, symbol: "AUSD" }, amountFormatted: "14.869188" } },
    } },
  },
};

test("a deposit reads as what was sent, from where, and what arrived", () => {
  assert.deepEqual(summarizeDeposit(REQUEST), {
    id: "0xabc", phase: "arrived",
    sent: { symbol: "USDC", chainId: 8453, amount: "15.0", usd: "14.99" },
    arrived: { symbol: "AUSD", amount: "14.869188" },
    depositTx: "0xin", fillTx: "0xout", createdAt: Date.parse("2026-11-15T10:00:00.000Z"),
  });
  assert.equal(summarizeDeposit({ ...REQUEST, status: "pending" }).phase, "pending");
  assert.equal(summarizeDeposit({ ...REQUEST, status: "pending" }).arrived, null);
  assert.equal(summarizeDeposit({ ...REQUEST, status: "refund" }).phase, "refunded");
});

test("activity reads the wallet's own address, pending included, and drops superseded fills", async () => {
  const store = memoryStore();
  await depositAddress({ store, wallet: WALLET, family: "evm", fetchImpl: relayQuote(EVM_DEPOSIT) });
  let asked;
  const fetchImpl = async (url) => { asked = new URL(url); return new Response(JSON.stringify({ requests: [REQUEST, { ...REQUEST, id: "0xold", supersededByRequestId: "0xabc" }] })); };
  const out = await depositActivity({ store, fetchImpl, wallet: WALLET, family: "evm", apiKey: "k" });
  assert.equal(asked.searchParams.get("depositAddress"), EVM_DEPOSIT);
  assert.equal(asked.searchParams.get("includePendingRequests"), "true");
  assert.deepEqual(out.body.deposits.map((d) => d.id), ["0xabc"]);
  const none = await depositActivity({ store, fetchImpl, wallet: "0x" + "3".repeat(40), family: "evm", apiKey: "k" });
  assert.deepEqual(none.body, { deposits: [] });
});

test("the Relay function serves both views", async () => {
  const store = memoryStore();
  const handler = createHandler(relayQuote(EVM_DEPOSIT), store);
  let status, body;
  const res = { setHeader() {}, status(code) { status = code; return this; }, json(value) { body = value; return this; } };
  await handler({ method: "GET", query: { view: "deposit", wallet: WALLET, family: "evm" } }, res);
  assert.equal(status, 200);
  assert.equal(body.address, EVM_DEPOSIT);
  await handler({ method: "POST", query: { view: "deposit", wallet: WALLET } }, res);
  assert.equal(status, 405);
});
