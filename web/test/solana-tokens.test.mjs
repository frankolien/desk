import assert from "node:assert/strict";
import { test } from "node:test";

import { checkSwap, order, readable, tokenList, tokenRow } from "../api/_solana-tokens.mjs";
import { compileTransaction } from "../api/_solana-tx.mjs";

const OWNER = "F8uV78sNWXBSWxJwcbp68nscHZfAP3mBN3HzMLXJk7Re";
const MINT = "2FfD5tTCEUzn4z9vBGGF5x2tUrCgZBVSAvLLcfx9pump";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const JUP = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
const BLOCKHASH = "GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi";
const reply = (json, status = 200) => new Response(JSON.stringify(json), { status });
const tx = (program, payer = OWNER) => compileTransaction({ payer, blockhash: BLOCKHASH, instructions: [{ programId: program, data: Buffer.from([1]), keys: [{ pubkey: payer, isSigner: true, isWritable: true }] }] }).toString("base64");

test("a symbol of invisible characters isn't a symbol", () => {
  assert.equal(readable("CIGR"), true);
  assert.equal(readable("ㅤㅤㅤ"), false);
  assert.equal(readable("​ "), false);
});

test("a Jupiter token reads as a token row, safety flags with it", () => {
  const row = tokenRow({ id: MINT, symbol: "vrl", name: "VRL", icon: "https://static.datapi.jup.ag/x.webp", decimals: 6, usdPrice: 0.002, mcap: 2_000_000, liquidity: 50_000, holderCount: 900, launchpad: "pump.fun",
    stats24h: { priceChange: 12.5, buyVolume: 100, sellVolume: 50 }, audit: { mintAuthorityDisabled: true, freezeAuthorityDisabled: true, topHoldersPercentage: 21 } });
  assert.equal(row.id, `501:${MINT}`);
  assert.equal(row.symbol, "VRL");
  assert.equal(row.change, 12.5);
  assert.equal(row.volume24H, 150);
  assert.equal(row.launchpad, "pump.fun");
  assert.deepEqual(row.safety, { mintRenounced: true, freezeRenounced: true, topHolders: 21, organic: null });
});

test("lists: pump.fun only for pump, thin pools and disguised symbols left out", async () => {
  const board = [
    { id: MINT, symbol: "GOOD", usdPrice: 0.01, liquidity: 50_000, mcap: 1_000_000, launchpad: "pump.fun" },
    { id: "So11111111111111111111111111111111111111112", symbol: "SOL", usdPrice: 70, liquidity: 9e9, mcap: 9e10 },
    { id: "A7bdiYdS5GjqGFtxf17ppRHtDKPkkRqbKtR27dxvQXaS", symbol: "ZEC", usdPrice: 900, liquidity: 5e6, mcap: 1e8 },
    { id: "CQa8mZkgkeB2YgCcgbXTXqzGjXTnsVcEvdDKGjzhJyep", symbol: "ㅤㅤ", usdPrice: 1, liquidity: 1e6, mcap: 1e7, launchpad: "pump.fun" },
    { id: "AwvmKM8zsMSRNmvJC4HQ4cQguRMDe9jZYeoYuAE43T1e", symbol: "THIN", usdPrice: 1, liquidity: 2_000, mcap: 1e6, launchpad: "pump.fun" },
  ];
  const fetchImpl = async () => reply(board);
  assert.deepEqual((await tokenList({ fetchImpl, kind: "pump" })).map((t) => t.symbol), ["GOOD"]);
  assert.deepEqual((await tokenList({ fetchImpl, kind: "solana" })).map((t) => t.symbol), ["GOOD", "ZEC"]);
});

test("a swap passes only when the owner signs and only swap programs run", () => {
  assert.equal(checkSwap(tx(JUP), OWNER), true);
  assert.equal(checkSwap(tx("PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu"), OWNER), false);
  assert.equal(checkSwap(tx(JUP, "AhHdYm4exzexzUdndkUoj9SQUGq3PA1ruFhTQD5LEKQ7"), OWNER), false);
  assert.equal(checkSwap("junk", OWNER), false);
});

test("orders: a buy spends USDC, a sell a share of what's held, exactly", async () => {
  const asked = [];
  const fetchImpl = async (url) => {
    asked.push(String(url));
    if (url.includes("/holdings/")) return reply({ tokens: { [MINT]: [{ amount: "9007199254740993", uiAmount: 9007199254.740993, decimals: 6 }] } });
    if (url.includes("/order?")) return reply({ transaction: tx(JUP), requestId: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", outAmount: "123", outUsdValue: 4.2, router: "metis" });
    return reply({}, 404);
  };
  const buy = await order({ fetchImpl, owner: OWNER, mint: MINT, side: "buy", usd: 5 });
  assert.equal(buy.status, 200);
  assert.ok(asked.at(-1).includes(`inputMint=${USDC}`) && asked.at(-1).includes("amount=5000000"));
  const sell = await order({ fetchImpl, owner: OWNER, mint: MINT, side: "sell", fraction: 1 });
  assert.equal(sell.status, 200);
  assert.ok(asked.at(-1).includes("amount=9007199254740993"), "a whole holding, past a double's exact range");
  await order({ fetchImpl, owner: OWNER, mint: MINT, side: "sell", fraction: 0.5 });
  assert.ok(asked.at(-1).includes("amount=4503599627370496"));
  assert.equal((await order({ fetchImpl, owner: OWNER, mint: MINT, side: "buy", usd: 0.5 })).body.reason, "small");
  assert.equal((await order({ fetchImpl, owner: OWNER, mint: USDC, side: "buy", usd: 5 })).body.reason, "invalid");
});

test("a route that runs other programs is refused before anyone signs", async () => {
  const fetchImpl = async (url) => reply(url.includes("/order?") ? { transaction: tx("PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu"), requestId: "0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b" } : {});
  assert.equal((await order({ fetchImpl, owner: OWNER, mint: MINT, side: "buy", usd: 5 })).body.reason, "mismatch");
});
