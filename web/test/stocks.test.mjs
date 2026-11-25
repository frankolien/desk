import assert from "node:assert/strict";
import test from "node:test";

import { companyName, solanaStocks, stockList } from "../api/_stocks.mjs";

const NVDA = "Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh";
const SPY = "XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W";
const THIN = "XsGYpMvKbVt6ViHqRd7cF3s746dAMFBQWcC49hB9VVP";
const node = (symbol, name, mint, extra = {}) => ({ symbol, name, logo: `https://xstocks-metadata.backed.fi/logos/tokens/${symbol}.png`, isTradingHalted: false,
  deployments: [{ network: "Ethereum", address: "0xabc" }, ...(mint ? [{ network: "Solana", address: `svm:${mint}` }] : [])], ...extra });
const BACKED_LIST = { nodes: [
  node("NVDAx", "NVIDIA xStock", NVDA), node("SPYx", "SP500 xStock", SPY), node("NKEx", "Nike xStock", THIN),
  node("AAPLx", "Apple xStock", null), node("TSLAx", "Tesla xStock", "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB", { isTradingHalted: true }),
] };
const jup = (id, price, liquidity, change = -1.5) => ({ id, symbol: "x", name: "x", icon: "https://static.example/i.png", decimals: 8, usdPrice: price, liquidity, stats24h: { priceChange: change }, isVerified: true });

test("a stock's name is the company's, with the index names spelled out", () => {
  assert.equal(companyName("NVIDIA xStock", "NVDAx"), "NVIDIA");
  assert.equal(companyName("SP500 xStock", "SPYx"), "S&P 500");
  assert.equal(companyName("Nasdaq xStock", "QQQx"), "Nasdaq 100");
  assert.equal(companyName("", "KOx"), "KO");
});

test("only Backed's xStocks with a Solana mint count, and halted ones are left out", () => {
  const listed = solanaStocks(BACKED_LIST);
  assert.deepEqual([...listed.keys()], ["NVDAx", "SPYx", "NKEx"]);
  assert.equal(listed.get("NVDAx").mint, NVDA);
});

test("the list is popular first, priced by Jupiter, without stocks too thin to trade", async () => {
  const fetchImpl = async (url) => {
    if (String(url).startsWith("https://api.backed.fi")) return { ok: true, status: 200, json: async () => BACKED_LIST };
    return { ok: true, status: 200, json: async () => [jup(NVDA, 151.2, 2_600_000, -8.4), jup(SPY, 715.18, 2_400_000), jup(THIN, 80, 500)] };
  };
  const rows = await stockList({ fetchImpl });
  assert.deepEqual(rows.map((r) => [r.symbol, r.name, r.ticker, r.contract, r.chainIndex, r.price, r.kind]),
    [["SPY", "S&P 500", "SPYx", SPY, "501", 715.18, "stock"], ["NVDA", "NVIDIA", "NVDAx", NVDA, "501", 151.2, "stock"]]);
  assert.equal(rows[1].change, -8.4);
  assert.match(rows[0].logoURL, /xstocks-metadata\.backed\.fi/);
  assert.equal(rows[0].marketCap, null, "the tokenized supply is not the company's market cap");
});

test("no list from Backed is an error, never an empty market", async () => {
  await assert.rejects(stockList({ fetchImpl: async () => ({ ok: false, status: 503, json: async () => ({}) }) }));
});
