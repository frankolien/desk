import assert from "node:assert/strict";
import { test } from "node:test";

import { parseSubscription } from "../api/alerts.mjs";
import { PUBLIC_RPC, SPARE_RPC, indexSolanaWallet, isSolanaAddress, solanaMetaReader, solanaMovement, solanaRpc } from "../api/_solana.mjs";
import { memoryStore } from "../api/_store.mjs";
import { walletPayload } from "../api/_watch.mjs";

const WALLET = "Fwin1gWxbFAyb1MNPqwETyb4g8oaA2Hdg1ypyxSUsyjE";
const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const OTHER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

function transaction({ slot = 383_000_000, blockTime = 1_789_990_473, fee = 5005, lamports = [1_000_000_000n, 1_000_000_000n - 5005n], pre = [], post = [], signer = true, err = null } = {}) {
  const balance = (mint, amount, decimals, owner = WALLET) => ({ mint, owner, uiTokenAmount: { amount: String(amount), decimals } });
  return {
    slot, blockTime,
    transaction: { message: { accountKeys: [{ pubkey: WALLET, signer, writable: true }, { pubkey: OTHER, signer: false, writable: true }] } },
    meta: {
      err, fee, preBalances: lamports.map(String).map(Number).slice(0, 1).concat([1]), postBalances: [Number(lamports[1]), 1],
      preTokenBalances: pre.map((row) => balance(...row)), postTokenBalances: post.map((row) => balance(...row)),
    },
  };
}

test("a base58 address of the right length is Solana's, an EVM one is not", () => {
  assert.equal(isSolanaAddress(WALLET), true);
  assert.equal(isSolanaAddress("0x52ac212e7187a799a7382c7a768cb35b72a3e20a"), false);
  assert.equal(isSolanaAddress("0OIl" + WALLET.slice(4)), false);
});

test("a token out for USDC in is a sell, and stablecoin legs are not positions", () => {
  const tx = transaction({ pre: [[USDC, 181_946, 6], [BONK, 190_444_222_564, 5]], post: [[USDC, 183_614, 6], [BONK, 190_394_222_564, 5]] });
  const movement = solanaMovement(WALLET, "sig1", tx);
  assert.equal(movement.kind, "sell");
  assert.ok(Math.abs(movement.quoteUsd - 0.001668) < 1e-9);
  assert.deepEqual(movement.in, []);
  assert.deepEqual(movement.out, [{ token: BONK, raw: 50_000_000n, after: 190_394_222_564n, decimals: 5 }]);
  assert.equal(movement.time, 1_789_990_473_000);
});

test("a stablecoin swap remains visible when the traded mint has no price candle", async () => {
  const store = memoryStore();
  const buy = transaction({
    pre: [[USDC, 25_000_000, 6]],
    post: [[USDC, 15_000_000, 6], [BONK, 2_000_000, 5]],
  });
  const rpc = async (method) => method === "getSignaturesForAddress"
    ? [{ signature: "stable-buy", err: null }] : buy;
  const meta = solanaMetaReader({ store, fetchImpl: async () => ({ ok: true, json: async () => ({ tokens: [
    { chainIndex: "501", contract: BONK, symbol: "BONK" },
  ] }) }), api: "" });
  const result = await indexSolanaWallet(WALLET, { store, rpc, price: async () => null, meta });
  assert.equal(result.ledger.trades.length, 1);
  assert.equal(result.ledger.trades[0].side, "buy");
  assert.equal(result.ledger.trades[0].value, 10);
});

test("a stablecoin sale remains visible when the traded mint has no price candle", async () => {
  const store = memoryStore();
  const sell = transaction({
    pre: [[USDC, 15_000_000, 6], [BONK, 2_000_000, 5]],
    post: [[USDC, 25_000_000, 6], [BONK, 0, 5]],
  });
  const rpc = async (method) => method === "getSignaturesForAddress"
    ? [{ signature: "stable-sell", err: null }] : sell;
  const meta = solanaMetaReader({ store, fetchImpl: async () => ({ ok: true, json: async () => ({ tokens: [
    { chainIndex: "501", contract: BONK, symbol: "BONK" },
  ] }) }), api: "" });
  const result = await indexSolanaWallet(WALLET, { store, rpc, price: async () => null, meta });
  assert.equal(result.ledger.trades.length, 1);
  assert.equal(result.ledger.trades[0].side, "sell");
  assert.equal(result.ledger.trades[0].value, 10);
});

test("SOL paid beyond fees and rent makes a buy; a bare transfer in is only received", () => {
  const bought = solanaMovement(WALLET, "sig2", transaction({
    lamports: [2_000_000_000n, 1_500_000_000n], pre: [], post: [[BONK, 1_000_000_00n, 5]],
  }));
  assert.equal(bought.kind, "buy");
  assert.equal(bought.paidNative, 500_000_000n - 5005n);
  const airdrop = solanaMovement(WALLET, "sig3", transaction({
    signer: false, lamports: [2_000_000_000n, 2_000_000_000n], pre: [], post: [[BONK, 1_000_000_00n, 5]],
  }));
  assert.equal(airdrop.kind, "received");
  assert.equal(solanaMovement(WALLET, "sig4", transaction({ err: { InstructionError: [0, "Custom"] } })), null);
  assert.equal(solanaMovement(WALLET, "sig5", transaction({ pre: [[BONK, 5, 5, OTHER]], post: [[BONK, 6, 5, OTHER]] })), null);
});

test("the indexer takes the newest page first, then only what is new, and prices the asset leg", async () => {
  const store = memoryStore();
  const sell = transaction({ pre: [[USDC, 181_946, 6], [BONK, 190_444_222_564, 5]], post: [[USDC, 183_614, 6], [BONK, 190_394_222_564, 5]] });
  const buy = transaction({ blockTime: 1_789_990_600, lamports: [2_000_000_000n, 1_500_000_000n], pre: [[BONK, 190_394_222_564, 5]], post: [[BONK, 190_494_222_564, 5]] });
  let chain = [{ signature: "old", err: null }];
  const txs = { old: sell, fresh: buy };
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    if (method === "getSignaturesForAddress") {
      const { until } = params[1];
      const index = until ? chain.findIndex((entry) => entry.signature === until) : chain.length;
      return chain.slice(0, index === -1 ? chain.length : index);
    }
    return txs[params[0]] ?? null;
  };
  const price = async (token) => (token === "So11111111111111111111111111111111111111112" ? 200 : 0.0000032);
  const meta = solanaMetaReader({ store, fetchImpl: async () => ({ ok: true, json: async () => ({ tokens: [{ chainIndex: "501", contract: BONK, symbol: "Bonk" }] }) }), api: "" });

  const first = await indexSolanaWallet(WALLET, { store, rpc, price, meta, now: () => 10 });
  assert.equal(first.complete, true);
  assert.equal(first.ledger.cursor, "old");
  assert.equal(first.ledger.address, WALLET);
  assert.equal(first.ledger.trades.length, 1, "a sell of tokens bought before we looked is still a sale");
  assert.equal(first.ledger.trades[0].gain, null);
  assert.equal(first.ledger.positions[BONK].symbol, "Bonk");
  assert.ok(Math.abs(first.ledger.positions[BONK].unpriced - 1_903_942.22564) < 1e-6, "what the chain says is held, without a basis");

  chain = [{ signature: "fresh", err: null }, { signature: "old", err: null }];
  const second = await indexSolanaWallet(WALLET, { store, rpc, price, meta, now: () => 20 });
  assert.equal(second.ledger.cursor, "fresh");
  assert.equal(second.ledger.trades.length, 2);
  const trade = second.ledger.trades[1];
  assert.equal(trade.side, "buy");
  assert.equal(trade.symbol, "Bonk");
  assert.equal(trade.amount, 1000);
  assert.ok(Math.abs(trade.value - 0.0032) < 1e-12);
  assert.equal(JSON.parse(await store.get(`wl:${WALLET}`)).cursor, "fresh");
  assert.ok(calls.every(([method, params]) => method !== "getSignaturesForAddress" || params[0] === WALLET));
});

test("Solana and EVM wallets are both followed; a Solana address keeps its case", () => {
  const base = { install: "ab".repeat(32), token: "cd".repeat(32), traders: [] };
  const parsed = parseSubscription({ ...base, wallets: [{ address: WALLET, name: "sol whale" }, { address: "0x52AC212e7187a799a7382C7A768cb35B72A3E20A", name: "evm whale" }] });
  assert.equal(parsed.error, undefined);
  assert.equal(parsed.record.wallets.length, 2);
  assert.equal(parsed.record.wallets[0].address, WALLET, "base58 is case-sensitive");
  assert.equal(parsed.record.wallets[1].address, "0x52ac212e7187a799a7382c7a768cb35b72a3e20a");
  assert.equal(parseSubscription({ ...base, wallets: [{ address: "not-an-address" }] }).error != null, true);
  const solana = walletPayload(parsed.record, parsed.record.wallets[0], { kind: "first", token: BONK, symbol: "Bonk", amount: 1_000_000, value: 3.2, count: 1 });
  assert.equal(solana.desk.chainIndex, "501");
  assert.equal(solana.aps.alert.title, "sol whale");
  const evm = walletPayload(parsed.record, parsed.record.wallets[1], { kind: "first", token: "0x" + "ab".repeat(20), symbol: "Bonk", amount: 1_000_000, value: 3.2, count: 1 });
  assert.equal(evm.desk.chainIndex, "143");
});

test("a transaction the RPC no longer has is skipped and the cursor still moves on", async () => {
  const store = memoryStore();
  const buy = transaction({ lamports: [2_000_000_000n, 1_500_000_000n], pre: [], post: [[BONK, 100_000_000n, 5]] });
  const rpc = async (method, params) => {
    if (method === "getSignaturesForAddress") return [{ signature: "kept", err: null }, { signature: "pruned", err: null }];
    if (params[0] === "pruned") throw new Error("solana -32020: Transaction not found");
    return buy;
  };
  const meta = solanaMetaReader({ store, fetchImpl: async () => ({ ok: false }), api: "" });
  const result = await indexSolanaWallet(WALLET, { store, rpc, price: async () => 0.0000032, meta, now: () => 10 });
  assert.equal(result.complete, true);
  assert.equal(result.ledger.cursor, "kept");
  assert.equal(result.ledger.trades.length, 1);
});

test("history goes to an endpoint that keeps it; the spare only answers what needs none", async () => {
  const asked = [];
  const answer = (status, result) => ({ status, json: async () => ({ result }) });
  let mainBusy = true;
  const fetchImpl = async (url, init) => {
    const { method } = JSON.parse(init.body);
    asked.push([url, method]);
    if (url === PUBLIC_RPC) return mainBusy ? answer(429) : answer(200, `${method} from main`);
    return answer(200, `${method} from spare`);
  };
  const rpc = solanaRpc(null, fetchImpl);
  assert.equal(await rpc("getLatestBlockhash", []), "getLatestBlockhash from spare");
  await assert.rejects(rpc("getSignaturesForAddress", [WALLET]), /solana 429/, "a busy main endpoint is not swapped for one with no history");
  assert.ok(!asked.some(([url, method]) => url === SPARE_RPC && method === "getSignaturesForAddress"));
  mainBusy = false;
  assert.equal(await rpc("getSignaturesForAddress", [WALLET]), "getSignaturesForAddress from main");
  // A paid endpoint, when set, is the only one asked.
  const paid = solanaRpc("https://paid.example", async (url) => { asked.push([url]); return answer(429); });
  await assert.rejects(paid("getLatestBlockhash", []), /solana 429/);
  assert.equal(asked.at(-1)[0], "https://paid.example");
});
